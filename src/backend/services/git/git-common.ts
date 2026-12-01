import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { gitLockErrorMessage } from '../../../shared/gitErrors.js';
import { repositoryNotFoundMessage } from '../../../shared/repositoryErrors.js';
import { executeCommand } from '../../../electronUtils/executeCommand.js';
import { invalidateRepoSidebarStatus } from '../repoStatusCache.js';
import { invalidateUnpushedCommitSet } from './unpushedCommitCache.js';

/** Local git work is fast; a command still running after this is stuck rather than slow. */
const localGitTimeoutMs = 2 * 60_000;
/** Network operations may legitimately take minutes against a slow remote. */
const networkGitTimeoutMs = 10 * 60_000;
const networkGitSubcommands = new Set(['clone', 'fetch', 'ls-remote', 'pull', 'push']);

/**
 * `git` subcommands that can change working-tree, index or ref state. A cached sidebar
 * status for the repository they ran in is no longer trustworthy afterwards, and missing one
 * of them would only serve a stale status until the next poll.
 */
const statusInvalidatingSubcommands = new Set([
    'add',
    'am',
    'apply',
    'checkout',
    'cherry-pick',
    'clean',
    'commit',
    'fetch',
    'merge',
    'mv',
    'pull',
    'push',
    'rebase',
    'reset',
    'restore',
    'revert',
    'rm',
    'stash',
    'switch',
    'symbolic-ref',
    'tag',
    'update-ref',
]);

function gitSubcommand(args: string[]) {
    return args.find((arg) => !arg.startsWith('-'));
}

function gitTimeoutMsFor(args: string[]) {
    const subcommand = gitSubcommand(args);
    return subcommand && networkGitSubcommands.has(subcommand) ? networkGitTimeoutMs : localGitTimeoutMs;
}

function invalidateStatusForMutatingCommand(args: string[], cwd: string) {
    const subcommand = gitSubcommand(args);
    if (subcommand && statusInvalidatingSubcommands.has(subcommand)) {
        invalidateRepoSidebarStatus(cwd);
        invalidateUnpushedCommitSet(cwd);
    }
}

export type GitRemoteAuth = {
    kind: 'https-token';
    username: string;
    password: string;
    host: string | undefined;
};

/** Runs the tasks with at most `limit` in flight, keeping the result order. */
export async function runWithConcurrency<T>(tasks: Array<() => Promise<T>>, limit: number): Promise<T[]> {
    const results: T[] = Array.from({ length: tasks.length }, () => undefined as T);
    let nextIndex = 0;

    const workers = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
        while (nextIndex < tasks.length) {
            const index = nextIndex++;
            results[index] = await tasks[index]!();
        }
    });

    await Promise.all(workers);
    return results;
}

const askPassLauncherPath = join(tmpdir(), 'gitvan-git-askpass-v2.sh');
const missingGitMessage = 'Git could not be started. Install Git and make sure it is available on PATH.';
const defaultMacPath = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';

/**
 * Git runs a `!` credential helper through its own shell, which is the reliable way to hand a token
 * to it on Windows: CreateProcess cannot execute a .cmd/.bat, so GIT_ASKPASS is only a fallback.
 */
const windowsCredentialHelper = '!f() { test "$1" = get || return 0; printf \'username=%s\\npassword=%s\\n\' "$GITVAN_ASKPASS_USERNAME" "$GITVAN_ASKPASS_PASSWORD"; }; f';

export class GitCommandError extends Error {
    command: string[];
    stderr: string;
    stdout: string;

    constructor(message: string, command: string[], stderr: string, stdout = '') {
        super(message);
        this.name = 'GitCommandError';
        this.command = command;
        this.stderr = stderr;
        this.stdout = stdout;
    }
}

/**
 * A repository removed while a command was in flight cannot start that command at all, because its
 * working directory is gone and `spawn` fails with ENOENT. That is the same removed-repository
 * outcome as a missing row, so it is reported as one instead of as an internal fault.
 */
function toGitCommandError(error: unknown, args: string[], cwd: string) {
    if (error instanceof GitCommandError) {
        return error;
    }

    const spawnError = error as NodeJS.ErrnoException;
    if (spawnError?.code === 'ENOENT') {
        if (!existsSync(cwd)) {
            return new GitCommandError(repositoryNotFoundMessage, [resolveGitExecutable(), ...args], repositoryNotFoundMessage);
        }

        return new GitCommandError(missingGitMessage, [resolveGitExecutable(), ...args], missingGitMessage);
    }

    const message = error instanceof Error ? error.message : String(error);

    return new GitCommandError(message, [resolveGitExecutable(), ...args], message);
}

/**
 * Git writes the index and the refs through a `.lock` file and refuses to start while one exists,
 * naming the file and printing "Another git process seems to be running…". That reads like an
 * internal fault, but the person can act on it, so the banner says what to do instead of dumping
 * the git output.
 */
function friendlyGitErrorMessage(details: string) {
    if (/(unable to create [^\n]*\.lock[^\n]*file exists|could not lock [^\n]*file exists|another git process seems to be running)/i.test(details)) {
        return gitLockErrorMessage;
    }

    return details;
}

/** The one thrower every run variant hands to `executeCommand`, so message shaping lives in one place. */
function gitCommandErrorThrower(gitExecutable: string, args: string[]) {
    return (stdout: string, stderr: string) => new GitCommandError(friendlyGitErrorMessage(stderr || stdout || 'Git command failed.'), [gitExecutable, ...args], stderr, stdout);
}

export async function runGit(args: string[], cwd: string, allowedExitCodes: number[] = [0], trimOutput = true, env: NodeJS.ProcessEnv = {}) {
    try {
        const gitExecutable = resolveGitExecutable();
        invalidateStatusForMutatingCommand(args, cwd);
        const [, stdout] = await executeCommand({
            command: gitExecutable,
            args,
            cwd,
            env: createGitProcessEnv(env),
            timeoutMs: gitTimeoutMsFor(args),
            allowedExitCodes,
            getErrorToThrow: gitCommandErrorThrower(gitExecutable, args),
        });

        return trimOutput ? stdout.trim() : stdout;
    } catch (error) {
        throw toGitCommandError(error, args, cwd);
    }
}

export async function runGitWithInput(args: string[], cwd: string, input: string, allowedExitCodes: number[] = [0], trimOutput = true, env: NodeJS.ProcessEnv = {}) {
    try {
        const gitExecutable = resolveGitExecutable();
        invalidateStatusForMutatingCommand(args, cwd);
        const [, stdout] = await executeCommand({
            command: gitExecutable,
            args,
            cwd,
            env: createGitProcessEnv(env),
            timeoutMs: gitTimeoutMsFor(args),
            input,
            allowedExitCodes,
            getErrorToThrow: gitCommandErrorThrower(gitExecutable, args),
        });

        return trimOutput ? stdout.trim() : stdout;
    } catch (error) {
        throw toGitCommandError(error, args, cwd);
    }
}

export async function runGitBuffer(args: string[], cwd: string, allowedExitCodes: number[] = [0], env: NodeJS.ProcessEnv = {}) {
    try {
        const gitExecutable = resolveGitExecutable();
        invalidateStatusForMutatingCommand(args, cwd);
        const [stdout] = await executeCommand({
            command: gitExecutable,
            args,
            cwd,
            env: createGitProcessEnv(env),
            timeoutMs: gitTimeoutMsFor(args),
            bufferOnly: true,
            allowedExitCodes,
            getErrorToThrow: gitCommandErrorThrower(gitExecutable, args),
        });

        return stdout;
    } catch (error) {
        throw toGitCommandError(error, args, cwd);
    }
}

export async function runGitBufferWithInput(args: string[], cwd: string, input: string, allowedExitCodes: number[] = [0], env: NodeJS.ProcessEnv = {}) {
    try {
        const gitExecutable = resolveGitExecutable();
        invalidateStatusForMutatingCommand(args, cwd);
        const [stdout] = await executeCommand({
            command: gitExecutable,
            args,
            cwd,
            env: createGitProcessEnv(env),
            timeoutMs: gitTimeoutMsFor(args),
            input,
            bufferOnly: true,
            allowedExitCodes,
            getErrorToThrow: gitCommandErrorThrower(gitExecutable, args),
        });

        return stdout;
    } catch (error) {
        throw toGitCommandError(error, args, cwd);
    }
}

export function createRemoteGitEnvForUrl(remoteUrl: string, auth: GitRemoteAuth | undefined, platform: NodeJS.Platform = process.platform): Record<string, string> {
    if (!auth) {
        return {};
    }

    if (!remoteUrl.startsWith('https://') && !remoteUrl.startsWith('http://')) {
        throw new GitCommandError('The assigned HTTPS token account can only be used with HTTPS remotes.', ['git', 'remote', 'get-url', 'origin'], remoteUrl);
    }

    const remoteHost = parseRemoteHost(remoteUrl);
    // Hosts are case-insensitive, and the account's host is stored lowercased.
    const accountHost = auth.host?.toLowerCase();
    if (accountHost && remoteHost && accountHost !== remoteHost) {
        throw new GitCommandError(
            `The assigned account is configured for ${accountHost}, but the repository remote points to ${remoteHost}.`,
            ['git', 'remote', 'get-url', 'origin'],
            remoteUrl
        );
    }

    const baseEnv = {
        GIT_TERMINAL_PROMPT: '0',
        GIT_ASKPASS: ensureAskPassScript(),
        GITVAN_ASKPASS_USERNAME: auth.username,
        GITVAN_ASKPASS_PASSWORD: auth.password,
        GIT_CONFIG_COUNT: '1',
        // An empty helper stops git from asking a stored credential instead of the token.
        GIT_CONFIG_KEY_0: 'credential.helper',
        GIT_CONFIG_VALUE_0: '',
    };

    if (platform !== 'win32') {
        return baseEnv;
    }

    return {
        ...baseEnv,
        GIT_CONFIG_COUNT: '2',
        GIT_CONFIG_KEY_1: 'credential.helper',
        GIT_CONFIG_VALUE_1: windowsCredentialHelper,
    };
}

export async function createRemoteGitEnv(repoPath: string, auth: GitRemoteAuth | undefined): Promise<Record<string, string>> {
    if (!auth) {
        return {};
    }

    const remoteUrl = await runGit(['remote', 'get-url', 'origin'], repoPath, [0, 2]);
    if (!remoteUrl) {
        throw new GitCommandError('The repository does not have an origin remote configured.', ['git', 'remote', 'get-url', 'origin'], '');
    }

    return createRemoteGitEnvForUrl(remoteUrl, auth);
}

/** `origin` when it exists, otherwise the first configured remote. */
export async function resolveRemoteName(repoPath: string) {
    const output = await runGit(['remote'], repoPath);
    const remotes = output
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);

    return remotes.includes('origin') ? 'origin' : remotes[0];
}

function createGitProcessEnv(env: NodeJS.ProcessEnv = {}) {
    const mergedEnv = {
        ...process.env,
        ...env,
    };

    if (process.platform === 'darwin') {
        mergedEnv.PATH = mergedEnv.PATH?.trim() ? `${mergedEnv.PATH}:${defaultMacPath}` : defaultMacPath;
    }

    return mergedEnv;
}

function resolveGitExecutable() {
    if (process.platform === 'win32') {
        const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
        const localAppData = process.env.LOCALAPPDATA;
        const candidates = [
            join(programFiles, 'Git', 'cmd', 'git.exe'),
            join(programFiles, 'Git', 'bin', 'git.exe'),
            ...(localAppData ? [join(localAppData, 'Programs', 'Git', 'cmd', 'git.exe')] : []),
            'git',
        ];

        return candidates.find((candidate) => candidate === 'git' || existsSync(candidate)) ?? 'git';
    }

    const candidates = process.platform === 'darwin' ? ['/usr/bin/git', '/opt/homebrew/bin/git', '/usr/local/bin/git', 'git'] : ['git'];

    for (const candidate of candidates) {
        if (candidate === 'git' || existsSync(candidate)) {
            return candidate;
        }
    }

    return 'git';
}

function ensureAskPassScript() {
    mkdirSync(tmpdir(), { recursive: true });
    writeFileSync(
        askPassLauncherPath,
        [
            '#!/bin/sh',
            "prompt=$(printf '%s' \"$1\" | tr '[:upper:]' '[:lower:]')",
            'case "$prompt" in',
            '  *username*)',
            '    printf \'%s\' "$GITVAN_ASKPASS_USERNAME"',
            '    ;;',
            '  *)',
            '    printf \'%s\' "$GITVAN_ASKPASS_PASSWORD"',
            '    ;;',
            'esac',
            '',
        ].join('\n'),
        'utf8'
    );
    chmodSync(askPassLauncherPath, 0o755);
    return askPassLauncherPath;
}

function parseRemoteHost(remoteUrl: string) {
    const normalized = remoteUrl.trim();

    if (!normalized) {
        return undefined;
    }

    if (normalized.startsWith('http://') || normalized.startsWith('https://')) {
        try {
            return new URL(normalized).hostname.toLowerCase();
        } catch {
            return undefined;
        }
    }

    const scpMatch = normalized.match(/^[^@]+@([^:]+):/);
    if (scpMatch?.[1]) {
        return scpMatch[1].toLowerCase();
    }

    return undefined;
}
