import { existsSync } from 'fs';
import { dirname, join, resolve, sep } from 'path';
import { fileURLToPath } from 'url';
import { executeCommand } from '../../electronUtils/executeCommand.js';
import type {
    AppBootstrapApi,
    AppMutationApi,
    BranchesData,
    CloneableRepo,
    CloneRepoDefaults,
    CommitDetail,
    CommitFormState,
    CommitMessageData,
    CommittedFileData,
    CommittedTreeData,
    EditorSettings,
    FileDiffData,
    FileDiffRequestKind,
    HistoryData,
    MergeConflictFileDetails,
    MergeConflictState,
    NavigationView,
    OAuthDevicePollResult,
    OAuthDeviceStartResult,
    OAuthProviderSettings,
    RemoteOperation,
    Repo,
    RepoChangesData,
    RepoSidebarStatus,
    RepoStatusPatch,
    RepoSummary,
    TagsData,
} from '../../shared/types.js';
import { repositoryNotFoundMessage } from '../../shared/repositoryErrors.js';
import { deleteAccountSecret, readAccountSecret, storeAccountSecret } from './auth.js';
import type { RepoRow } from './database.js';
import { useDb } from './database.js';
import { git, GitCommandError } from './git.js';
import type { OAuthCompletedDeviceResult } from './oauth.js';
import { pollOAuthDeviceSession, startOAuthDeviceSession, verifyProviderAccessToken } from './oauth.js';
import { hasCachedRepoSidebarStatus, invalidateAllRepoSidebarStatuses, invalidateRepoSidebarStatus, readRepoSidebarStatus, takeInvalidatedRepoPaths } from './repoStatusCache.js';
import { invalidateAllUnpushedCommitSets, invalidateUnpushedCommitSet } from './git/unpushedCommitCache.js';

const db = useDb();

const __dirname = typeof __filename !== 'undefined' ? dirname(__filename) : dirname(fileURLToPath(import.meta.url));

// The labs ship with the checkout only; when built, this module is bundled into dist-electron/,
// so the checkout root is not a fixed number of levels above it.
function findSandboxLabsPath(startDirectory: string): string | undefined {
    for (let directory = startDirectory; ;) {
        const candidate = join(directory, 'sandbox');
        if (existsSync(candidate)) {
            return candidate;
        }

        const parent = dirname(directory);
        if (parent === directory) {
            return undefined;
        }

        directory = parent;
    }
}

const sandboxLabsPath = findSandboxLabsPath(__dirname);
const sandboxResetScripts = [
    {
        folder: 'merge-conflict',
        script: 'reset-conflict-repo.mjs',
    },
    {
        folder: 'pull-conflict',
        script: 'reset-pull-conflict-repo.mjs',
    },
    {
        folder: 'pull-stash',
        script: 'reset-pull-stash-repo.mjs',
    },
    {
        folder: 'push-rejected',
        script: 'reset-push-rejected-repo.mjs',
    },
    {
        folder: 'deep-history',
        script: 'reset-deep-history-repo.mjs',
    },
    {
        folder: 'partial-changes',
        script: 'reset-partial-repo.mjs',
    },
    {
        folder: 'cosmetics',
        script: 'reset-cosmetics-repo.mjs',
    },
    {
        folder: 'empty',
        script: 'reset-empty-repo.mjs',
    },
    {
        folder: 'wide-tree',
        script: 'reset-wide-tree-repo.mjs',
    },
] as const;

type RepoRemoteAuth = {
    kind: 'https-token';
    username: string;
    password: string;
    host: string | undefined;
};

type OAuthSecretRecord = {
    kind: 'oauth';
    provider: 'github' | 'gitlab';
    accessToken: string;
    refreshToken: string | undefined;
    expiresAt: string | undefined;
};

type GithubRepoApiRecord = {
    id?: number;
    name?: string;
    full_name?: string;
    private?: boolean;
    clone_url?: string;
    default_branch?: string | undefined;
    updated_at?: string | undefined;
    description?: string | undefined;
    owner?:
        | {
              login?: string;
          }
        | undefined;
};

const defaultOAuthProviderSettings: OAuthProviderSettings = {
    githubClientId: '',
    gitlabClientId: '',
    gitlabHost: 'gitlab.com',
};

const defaultEditorSettings: EditorSettings = {
    editors: [],
    defaultEditorPath: undefined,
    terminals: [],
    defaultTerminalPath: undefined,
    diffFontSize: 12,
    diffViewMode: 'full-file',
    diffIgnoredChars: '',
    diffIgnoredCharsEnabled: true,
    showWhitespaceChanges: false,
    activeView: 'changes',
    showBranches: false,
    diffViewWrap: true,
};

type RemoteOperationResult =
    | {
          bootstrap: AppMutationApi;
          status: 'completed';
          stashed: false;
      }
    | {
          bootstrap: AppMutationApi;
          status: 'conflicted';
          stashed: false;
          conflictingFiles: string[];
      }
    | {
          bootstrap: AppMutationApi;
          status: 'blocked-by-local-changes';
          stashed: false;
          conflictingFiles: string[];
      }
    | {
          bootstrap: AppMutationApi;
          status: 'rejected-non-fast-forward';
          stashed: false;
      };

type RetryPullAfterStashResult =
    | {
          bootstrap: AppMutationApi;
          status: 'completed';
          stashed: true;
      }
    | {
          bootstrap: AppMutationApi;
          status: 'conflicted';
          stashed: true;
          conflictingFiles: string[];
      };

function getDefaultTerminalEntries(): EditorSettings['terminals'] {
    if (process.platform === 'darwin') {
        return [{ path: '/bin/zsh', label: 'zsh', locked: true }].filter((terminal) => existsSync(terminal.path));
    }

    if (process.platform === 'win32') {
        const systemRoot = process.env.SystemRoot || 'C:\\Windows';
        return [
            { path: process.env.ComSpec || join(systemRoot, 'System32', 'cmd.exe'), label: 'cmd', locked: true },
            { path: join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), label: 'PowerShell', locked: true },
        ].filter((terminal) => existsSync(terminal.path));
    }

    return [{ path: '/bin/sh', label: 'sh', locked: true }].filter((terminal) => existsSync(terminal.path));
}

function normalizeOAuthProviderSettings(value: unknown): OAuthProviderSettings {
    if (!value || typeof value !== 'object') {
        return defaultOAuthProviderSettings;
    }

    const raw = value as Partial<OAuthProviderSettings>;

    return {
        githubClientId: raw.githubClientId?.trim() || '',
        gitlabClientId: raw.gitlabClientId?.trim() || '',
        gitlabHost: raw.gitlabHost?.trim() || defaultOAuthProviderSettings.gitlabHost,
    };
}

function normalizeDiffIgnoredChars(value: unknown) {
    if (typeof value !== 'string') {
        return defaultEditorSettings.diffIgnoredChars;
    }

    return Array.from(new Set(value.replace(/\s+/gu, '').slice(0, 64))).join('');
}

function normalizeEditorSettings(value: unknown): EditorSettings {
    if (!value || typeof value !== 'object') {
        return defaultEditorSettings;
    }

    const raw = value as {
        editors?: Array<{ path?: string; label?: string }>;
        defaultEditorPath?: string | undefined;
        terminals?: Array<{ path?: string; label?: string }>;
        defaultTerminalPath?: string | undefined;
        diffFontSize?: number;
        diffViewMode?: EditorSettings['diffViewMode'];
        diffIgnoredChars?: string;
        diffIgnoredCharsEnabled?: boolean;
        showWhitespaceChanges?: boolean;
        diffViewWrap?: boolean;
        activeView?: NavigationView;
        lastEditorPath?: string | undefined;
        showBranches?: boolean;
    };

    const editors = (raw.editors ?? [])
        .filter((editor): editor is { path: string; label?: string } => typeof editor?.path === 'string' && editor.path.length > 0)
        .map((editor) => ({
            path: editor.path,
            label: editor.label?.trim() || editor.path.split(/[\\/]/).pop() || editor.path,
        }))
        .filter((editor, index, collection) => collection.findIndex((candidate) => candidate.path === editor.path) === index);

    const terminals = (raw.terminals ?? [])
        .filter((terminal): terminal is { path: string; label?: string } => typeof terminal?.path === 'string' && terminal.path.length > 0)
        .map((terminal) => ({
            path: terminal.path,
            label: terminal.label?.trim() || terminal.path.split(/[\\/]/).pop() || terminal.path,
            locked: getDefaultTerminalEntries().some((entry) => entry.path === terminal.path),
        }))
        .filter((terminal, index, collection) => collection.findIndex((candidate) => candidate.path === terminal.path) === index);

    const resolvedTerminals = terminals.length > 0 ? terminals : getDefaultTerminalEntries();

    const legacyLastEditorPath = typeof raw.lastEditorPath === 'string' && raw.lastEditorPath.length > 0 ? raw.lastEditorPath : undefined;

    if (legacyLastEditorPath && !editors.some((editor) => editor.path === legacyLastEditorPath)) {
        editors.push({
            path: legacyLastEditorPath,
            label: legacyLastEditorPath.split('/').pop() || legacyLastEditorPath,
        });
    }

    const requestedDefaultPath = typeof raw.defaultEditorPath === 'string' && raw.defaultEditorPath.length > 0 ? raw.defaultEditorPath : legacyLastEditorPath;
    const defaultEditorPath = requestedDefaultPath && editors.some((editor) => editor.path === requestedDefaultPath) ? requestedDefaultPath : undefined;
    const requestedDefaultTerminalPath = typeof raw.defaultTerminalPath === 'string' && raw.defaultTerminalPath.length > 0 ? raw.defaultTerminalPath : undefined;
    const defaultTerminalPath =
        requestedDefaultTerminalPath && resolvedTerminals.some((terminal) => terminal.path === requestedDefaultTerminalPath)
            ? requestedDefaultTerminalPath
            : resolvedTerminals[0]?.path;

    return {
        editors,
        defaultEditorPath,
        terminals: resolvedTerminals,
        defaultTerminalPath,
        diffFontSize: ((): number => {
            const value: unknown = raw.diffFontSize;
            if (typeof value !== 'number' || !Number.isFinite(value)) {
                return defaultEditorSettings.diffFontSize;
            }

            return Math.min(24, Math.max(10, Math.round(value)));
        })(),
        diffViewMode: raw.diffViewMode === 'changes' ? 'changes' : 'full-file',
        diffViewWrap: raw.diffViewWrap === true,
        diffIgnoredChars: normalizeDiffIgnoredChars(raw.diffIgnoredChars),
        diffIgnoredCharsEnabled: raw.diffIgnoredCharsEnabled !== false,
        showWhitespaceChanges: raw.showWhitespaceChanges === true,
        activeView: raw.activeView === 'history' || raw.activeView === 'explorer' || raw.activeView === 'tags' ? raw.activeView : 'changes',
        showBranches: raw.showBranches === true,
    };
}

async function resolveVerifiedManualAccount(params: {
    provider: string;
    authKind: string;
    username: string | undefined;
    host: string | undefined;
    accessToken: string | undefined;
}) {
    if (params.authKind !== 'https-token') {
        return {
            username: undefined,
            host: undefined,
            accessToken: undefined,
        };
    }

    function defaultHostForProvider(provider: string) {
        switch (provider) {
            case 'github':
                return 'github.com';
            case 'gitlab':
                return 'gitlab.com';
            case 'bitbucket':
                return 'bitbucket.org';
            default:
                return undefined;
        }
    }

    const normalizedToken = params.accessToken?.trim() || undefined;
    const normalizedHost = (params.host?.trim() || defaultHostForProvider(params.provider) || undefined)?.toLowerCase() ?? undefined;

    if (!normalizedToken) {
        throw new Error('An access token is required for HTTPS token authentication.');
    }

    if (params.provider === 'custom') {
        if (!normalizedHost) {
            throw new Error('A host is required for custom HTTPS accounts.');
        }

        if (!params.username?.trim()) {
            throw new Error('A username is required for custom HTTPS accounts.');
        }

        return {
            username: params.username.trim(),
            host: normalizedHost,
            accessToken: normalizedToken,
        };
    }

    const verified = await verifyProviderAccessToken({
        provider: params.provider,
        username: params.username?.trim() || undefined,
        host: normalizedHost,
        accessToken: normalizedToken,
    });

    const resolvedUsername = params.username?.trim() || verified.username;
    if (!resolvedUsername) {
        throw new Error('The provider did not return a usable username for this token.');
    }

    return {
        username: resolvedUsername,
        host: verified.host,
        accessToken: normalizedToken,
    };
}

function setStoredCloneParentDirectory(parentDirectory: string) {
    const normalizedParentDirectory = parentDirectory.trim();
    if (!normalizedParentDirectory) {
        return;
    }

    db.setSetting('cloneParentDirectory', normalizedParentDirectory);
}

async function resolveAccountRemoteAuth(accountId: number): Promise<RepoRemoteAuth | undefined> {
    const account = db.getAccountAuthById(accountId);
    if (!account) {
        throw new Error('The selected account could not be found.');
    }

    if (account.auth_kind !== 'https-token') {
        if (account.auth_kind !== 'oauth') {
            return undefined;
        }

        const storedSecret = await readAccountSecret(account.id);
        const parsed = JSON.parse(storedSecret) as Partial<OAuthSecretRecord>;

        if (parsed.kind !== 'oauth' || (parsed.provider !== 'github' && parsed.provider !== 'gitlab') || typeof parsed.accessToken !== 'string') {
            throw new Error('The stored OAuth secret is invalid.');
        }

        const secret = {
            kind: 'oauth',
            provider: parsed.provider,
            accessToken: parsed.accessToken,
            refreshToken: typeof parsed.refreshToken === 'string' ? parsed.refreshToken : undefined,
            expiresAt: typeof parsed.expiresAt === 'string' ? parsed.expiresAt : undefined,
        };

        if (secret.expiresAt && new Date(secret.expiresAt).getTime() <= Date.now()) {
            throw new Error('The assigned OAuth account has expired. Sign in again to continue.');
        }

        return {
            kind: 'https-token',
            username: secret.provider === 'gitlab' ? 'oauth2' : (account.username ?? 'git'),
            password: secret.accessToken,
            host: account.host,
        };
    }

    if (!account.username) {
        throw new Error('The assigned account is missing a username.');
    }

    const accessToken = await readAccountSecret(account.id);
    if (!accessToken) {
        throw new Error('The assigned account is missing its stored access token.');
    }

    return {
        kind: 'https-token',
        username: account.username,
        password: accessToken,
        host: account.host,
    };
}

async function resolveRepoRemoteAuth(repoId: number): Promise<RepoRemoteAuth | undefined> {
    const r = requireRepo(repoId);

    return r.account_id ? await resolveAccountRemoteAuth(r.account_id) : undefined;
}

function rethrowRemoteAuthError(error: unknown, auth: RepoRemoteAuth | undefined): never {
    if (auth && error instanceof GitCommandError && /repository .* not found/i.test(error.stderr)) {
        throw new Error(
            'The assigned account authenticated successfully, but it does not have access to this remote repository. Check that the token is authorized for the repo or organization, or assign a different account.'
        );
    }

    throw error;
}

type RepoListRow = ReturnType<typeof db.listRepos>[number];

/** The cheap half of a repository: everything the database already holds, without git status. */
function toRepoSummary(row: RepoListRow): RepoSummary {
    return {
        id: row.id,
        name: row.name,
        path: row.path,
        sequence: typeof row.sequence === 'bigint' ? Number(row.sequence) : row.sequence,
        groupId: row.group_id,
        groupName: row.group_name,
        accountId: row.account_id,
        accountLabel: row.account_label,
        terminalPath: row.terminal_path,
        addedAt: row.created_at,
        lastOpenedAt: row.last_opened_at,
    };
}

function readStatusForRepo(row: RepoListRow): Promise<RepoSidebarStatus> {
    return readRepoSidebarStatus(row.path, () => git.getRepoSidebarStatus(row.path));
}

/** Keeps the stored selection pointing at a repository that still exists. */
function resolveSelectedRepoId(repoRows: RepoListRow[]) {
    let selectedRepoId = db.getSelectedRepoId();

    if (selectedRepoId === undefined && repoRows.length > 0) {
        selectedRepoId = repoRows[0]?.id ?? undefined;
        db.setSelectedRepoId(selectedRepoId);
    }

    if (selectedRepoId !== undefined && !repoRows.some((row) => row.id === selectedRepoId)) {
        selectedRepoId = repoRows[0]?.id ?? undefined;
        db.setSelectedRepoId(selectedRepoId);
    }

    return selectedRepoId;
}

function buildStateLists() {
    return {
        groups: db.listGroups(),
        accounts: db.listAccounts(),
        sandboxLabsAvailable: sandboxLabsPath !== undefined,
    };
}

/** Startup and the poll re-read every repository's status. */
async function buildBootstrap(): Promise<AppBootstrapApi> {
    const repoRows = db.listRepos();
    const repos: Repo[] = await Promise.all(
        repoRows.map(async (row) => ({
            ...toRepoSummary(row),
            status: await readStatusForRepo(row),
        }))
    );

    return {
        repos,
        selectedRepoId: resolveSelectedRepoId(repoRows),
        ...buildStateLists(),
    };
}

/**
 * A mutation response. Statuses are only re-read for the repositories a mutating command
 * invalidated and for ones that have never been read (a freshly added repository), so the
 * response no longer sweeps every repository.
 */
async function buildMutationResult(): Promise<AppMutationApi> {
    const repoRows = db.listRepos();
    const invalidatedPaths = takeInvalidatedRepoPaths();
    const rowsNeedingStatus = repoRows.filter((row) => invalidatedPaths.has(row.path) || !hasCachedRepoSidebarStatus(row.path));
    const statuses: RepoStatusPatch[] = await Promise.all(
        rowsNeedingStatus.map(async (row) => ({
            id: row.id,
            status: await readStatusForRepo(row),
        }))
    );

    return {
        repos: repoRows.map(toRepoSummary),
        statuses,
        selectedRepoId: resolveSelectedRepoId(repoRows),
        ...buildStateLists(),
    };
}

/**
 * Repo-scoped handlers resolve their path through here. A missing id means the repository was
 * removed while a request was still in flight, so it gets a domain error instead of a TypeError.
 */
function requireRepo(repoId: number) {
    const repo = db.getRepo(repoId);

    if (!repo) {
        throw new Error(repositoryNotFoundMessage);
    }

    return repo;
}

/**
 * Turns a repository-relative path into the absolute one the host opens. A path that resolves
 * outside the repository (`../secrets.txt`) is rejected rather than handed to the OS.
 */
function resolveWithinRepo(repoPath: string, relativePath: string) {
    const root = resolve(repoPath);
    const resolved = resolve(root, relativePath);
    // Windows paths are case-insensitive, so `C:\Repo` and `c:\repo` are the same root.
    const comparableRoot = process.platform === 'win32' ? root.toLowerCase() : root;
    const comparableResolved = process.platform === 'win32' ? resolved.toLowerCase() : resolved;

    if (comparableResolved !== comparableRoot && !comparableResolved.startsWith(`${comparableRoot}${sep}`)) {
        throw new Error('The path is outside the repository.');
    }

    return resolved;
}

export const app = {
    getBootstrap: async () => {
        return buildBootstrap();
    },
    getEditorSettings: (): EditorSettings => {
        const nextSettings = normalizeEditorSettings(db.getSetting<unknown>('editorSettings', defaultEditorSettings));
        db.setSetting('editorSettings', nextSettings);
        return nextSettings;
    },
    updateEditorSettings: (ps: { settings: EditorSettings }): EditorSettings => {
        const nextSettings = normalizeEditorSettings(ps.settings);

        db.setSetting('editorSettings', nextSettings);
        return nextSettings;
    },
    getOAuthProviderSettings: (): OAuthProviderSettings => {
        return normalizeOAuthProviderSettings(db.getSetting<unknown>('oauthProviderSettings', defaultOAuthProviderSettings));
    },
    updateOAuthProviderSettings: (ps: { settings: OAuthProviderSettings }): OAuthProviderSettings => {
        const nextSettings = normalizeOAuthProviderSettings(ps.settings);
        db.setSetting('oauthProviderSettings', nextSettings);
        return nextSettings;
    },
    getCloneRepoDefaults: (): CloneRepoDefaults => {
        const value = db.getSetting<unknown>('cloneParentDirectory', '');
        return {
            parentDirectory: typeof value === 'string' && value.trim() ? value.trim() : '',
        };
    },
    addTrackedRepoFromPath: async (ps: { path: string; targetGroupId?: number }) => {
        const selectedPath = ps.path.trim();

        if (!selectedPath) {
            return buildMutationResult();
        }

        const repo = await git.resolveGitRepo(selectedPath);
        const repoId = db.upsertRepo(repo.path, repo.name);
        if (ps.targetGroupId !== undefined) {
            db.updateRepoGroup(repoId, ps.targetGroupId);
        }
        db.setSelectedRepoId(repoId);

        return buildMutationResult();
    },
    listCloneableRepos: async (ps: { accountId: number }): Promise<CloneableRepo[]> => {
        const account = db.getAccountAuthById(ps.accountId);
        if (!account) {
            throw new Error('The selected account could not be found.');
        }

        if (account.auth_kind === 'system-git') {
            throw new Error('Repository discovery requires a saved GitHub account with a token or OAuth sign-in.');
        }

        if (account.provider !== 'github' && account.provider !== 'custom') {
            throw new Error('Repository discovery is currently available for GitHub accounts only.');
        }

        const auth = await resolveAccountRemoteAuth(ps.accountId);
        if (!auth) {
            throw new Error('The selected account cannot be used to browse repositories.');
        }

        const repos: CloneableRepo[] = [];
        const baseUrl = (() => {
            const normalizedHost = account.host?.trim().toLowerCase() || 'github.com';
            return normalizedHost === 'github.com' ? 'https://api.github.com' : `https://${normalizedHost}/api/v3`;
        })();

        for (let page = 1; page <= 10; page++) {
            const response = await fetch(`${baseUrl}/user/repos?affiliation=owner,collaborator,organization_member&sort=full_name&per_page=100&page=${page}`, {
                headers: {
                    Accept: 'application/vnd.github+json',
                    Authorization: `Bearer ${auth.password}`,
                    'X-GitHub-Api-Version': '2022-11-28',
                },
            });
            if (!response.ok) {
                throw new Error(`The repository list could not be loaded (${response.status}).`);
            }
            const data = (await response.json()) as GithubRepoApiRecord[];
            const pageItems = Array.isArray(data) ? data : [];

            repos.push(
                ...pageItems
                    .map((record): CloneableRepo | undefined => {
                        const name = record.name?.trim() ?? '';
                        const fullName = record.full_name?.trim() ?? '';
                        const cloneUrl = record.clone_url?.trim() ?? '';
                        const ownerLogin = record.owner?.login?.trim() ?? fullName.split('/')[0] ?? '';

                        if (!name || !fullName || !cloneUrl || !ownerLogin) {
                            return undefined;
                        }

                        return {
                            id: String(record.id ?? fullName),
                            name,
                            fullName,
                            ownerLogin,
                            description: typeof record.description === 'string' && record.description.trim() ? record.description.trim() : undefined,
                            isPrivate: record.private === true,
                            cloneUrl,
                            defaultBranch: typeof record.default_branch === 'string' && record.default_branch.trim() ? record.default_branch.trim() : undefined,
                            updatedAt: typeof record.updated_at === 'string' && record.updated_at.trim() ? record.updated_at.trim() : undefined,
                        };
                    })
                    .filter((entry): entry is CloneableRepo => entry !== undefined)
            );

            if (pageItems.length < 100) {
                break;
            }
        }

        return repos.sort((left, right) => left.fullName.localeCompare(right.fullName));
    },
    cloneTrackedRepo: async (ps: { accountId: number | undefined; cloneUrl: string; parentDirectory: string; repoName?: string | undefined; groupId?: number | undefined }) => {
        function extractRepoNameFromCloneUrl(remoteUrl: string) {
            const normalizedRemoteUrl = remoteUrl.trim().replace(/\/+$/, '');
            if (!normalizedRemoteUrl) {
                throw new Error('A repository URL is required.');
            }

            const withoutGitSuffix = normalizedRemoteUrl.replace(/\.git$/i, '');
            // A local path can arrive as a Windows path (`C:\work\repo`), so the drive colon and
            // both separators are boundaries too, not just the URL forms.
            const segments = withoutGitSuffix.split(/[/\\:]/).filter(Boolean);
            const name = segments[segments.length - 1]?.trim() ?? '';

            if (!name) {
                throw new Error('The repository URL does not include a valid repository name.');
            }

            return name;
        }

        const normalizedCloneUrl = ps.cloneUrl.trim();
        const normalizedParentDirectory = ps.parentDirectory.trim();
        const resolvedRepoName = ps.repoName?.trim() || extractRepoNameFromCloneUrl(normalizedCloneUrl);

        if (!normalizedParentDirectory) {
            throw new Error('A local path is required.');
        }

        if (ps.groupId !== undefined && !db.groupExists(ps.groupId)) {
            throw new Error('The selected group could not be found.');
        }

        const auth = ps.accountId === undefined ? undefined : await resolveAccountRemoteAuth(ps.accountId);
        const destinationPath = join(normalizedParentDirectory, resolvedRepoName);

        try {
            await git.cloneGitRepo(normalizedCloneUrl, destinationPath, auth);
        } catch (error) {
            rethrowRemoteAuthError(error, auth);
        }

        setStoredCloneParentDirectory(normalizedParentDirectory);

        const repo = await git.resolveGitRepo(destinationPath);
        const repoId = db.upsertRepo(repo.path, repo.name, ps.groupId ?? undefined);

        if (ps.accountId !== undefined) {
            db.assignRepoAccount(repoId, ps.accountId);
        }

        db.setSelectedRepoId(repoId);
        return buildMutationResult();
    },
    createTrackedLocalRepo: async (ps: { name: string; parentDirectory: string; groupId?: number | undefined }) => {
        const normalizedName = ps.name.trim();
        const normalizedParentDirectory = ps.parentDirectory.trim();

        if (!normalizedName) {
            throw new Error('A repository name is required.');
        }

        if (!normalizedParentDirectory) {
            throw new Error('A local path is required.');
        }

        if (ps.groupId !== undefined && !db.groupExists(ps.groupId)) {
            throw new Error('The selected group could not be found.');
        }

        const destinationPath = join(normalizedParentDirectory, normalizedName);

        await git.initializeGitRepo(destinationPath);

        setStoredCloneParentDirectory(normalizedParentDirectory);

        const repo = await git.resolveGitRepo(destinationPath);
        const repoId = db.upsertRepo(repo.path, repo.name, ps.groupId ?? undefined);
        db.setSelectedRepoId(repoId);

        return buildMutationResult();
    },
    selectRepo: async (ps: { repoId: number }) => {
        if (!db.repoExists(ps.repoId)) {
            throw new Error('The selected repository could not be found.');
        }

        db.setSelectedRepoId(ps.repoId);
        return buildMutationResult();
    },
    refreshRepos: async () => {
        // Polling and the manual refresh are what notice working-tree edits made outside
        // Gitvan, so they always re-read the real status instead of the cached one.
        invalidateAllRepoSidebarStatuses();
        invalidateAllUnpushedCommitSets();
        return buildBootstrap();
    },
    resetSandboxRepos: async (ps?: { folders?: string[] }) => {
        const labsPath = sandboxLabsPath;
        if (!labsPath) {
            throw new Error('The sandbox labs are only available when running from the Gitvan source checkout.');
        }

        // The browser fixture resets only the lab it opens, which keeps a serial Windows run inside
        // its per-test timeout. The in-app button sends no folders and resets every lab.
        const requestedFolders = Array.isArray(ps?.folders) && ps!.folders!.length > 0 ? new Set(ps!.folders!.map((folder) => folder.trim()).filter(Boolean)) : undefined;
        const labsToReset = requestedFolders ? sandboxResetScripts.filter((sandbox) => requestedFolders.has(sandbox.folder)) : sandboxResetScripts;

        if (labsToReset.length === 0) {
            throw new Error('The requested sandbox lab could not be found.');
        }

        // The labs are recreated at paths that may already be cached.
        invalidateAllRepoSidebarStatuses();
        invalidateAllUnpushedCommitSets();

        let groupSandbox = db.getGroupByName('Sandbox');
        if (!groupSandbox) {
            db.createGroup('Sandbox');
            groupSandbox = db.getGroupByName('Sandbox');
        }
        const resetPath = (value: string) => {
            const resolved = resolve(value);

            return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
        };
        const resetPaths = new Set(labsToReset.map((sandbox) => resetPath(join(labsPath, sandbox.folder + '-lab', 'repo'))));
        const reposInSandbox = db.listRepos().filter((repo: RepoRow) => repo.group_id === groupSandbox!.id && resetPaths.has(resetPath(repo.path)));
        for (const repo of reposInSandbox) {
            db.removeRepo(repo.id);
        }
        // The fixtures are LF and `main`, independent of the host's Git install: Git for Windows
        // defaults to CRLF checkouts and a `master` branch, which makes the reset scripts push a
        // branch that does not exist.
        const resetEnv = {
            ...process.env,
            // Electron is its own Node runtime; `node` is not on PATH for app-launched builds.
            ELECTRON_RUN_AS_NODE: '1',
            GIT_CONFIG_COUNT: '2',
            GIT_CONFIG_KEY_0: 'init.defaultBranch',
            GIT_CONFIG_VALUE_0: 'main',
            GIT_CONFIG_KEY_1: 'core.autocrlf',
            GIT_CONFIG_VALUE_1: 'false',
        };

        // The labs are independent directories. Recreating them one after another takes longer than
        // the browser fixture's reset window on Windows, so they run together and only the database
        // rows are written one at a time.
        const resetLabs = await Promise.all(
            labsToReset.map(async (sandbox) => {
                const folderPath = join(labsPath, sandbox.folder + '-lab');
                const scriptPath = join(folderPath, sandbox.script);
                // The script deletes and recreates `repo` itself, so it runs from the lab folder:
                // Windows refuses to delete a directory that is the process's own working directory.
                console.log('running:', process.execPath, [scriptPath], folderPath);
                await executeCommand({
                    command: process.execPath,
                    args: [scriptPath],
                    cwd: folderPath,
                    env: resetEnv,
                    allowedExitCodes: [0],
                    getErrorToThrow: (stdout, stderr, exitCode) => new Error(stderr.trim() || stdout.trim() || `node exited with code ${exitCode}.`),
                });

                return { folderPath, folder: sandbox.folder };
            })
        );

        const resetRepos = await Promise.all(resetLabs.map((lab) => git.resolveGitRepo(join(lab.folderPath, 'repo'))));
        for (const [index, repo] of resetRepos.entries()) {
            db.upsertRepo(repo.path, resetLabs[index]!.folder, groupSandbox!.id);
        }

        return buildMutationResult();
    },
    removeRepo: async (ps: { repoId: number }) => {
        const removedRepoPath = db.getRepo(ps.repoId)?.path;
        db.removeRepo(ps.repoId);

        if (removedRepoPath) {
            invalidateRepoSidebarStatus(removedRepoPath);
            invalidateUnpushedCommitSet(removedRepoPath);
        }

        if (db.getSelectedRepoId() === ps.repoId) {
            db.setSelectedRepoId(undefined);
        }

        return buildMutationResult();
    },
    createRepoGroup: async (ps: { name: string }) => {
        const normalizedName = ((groupName: string): string => groupName.trim())(ps.name);

        if (!normalizedName) {
            throw new Error('Group name is required.');
        }

        if (db.getGroupByName(normalizedName)) {
            throw new Error('A group with that name already exists.');
        }

        db.createGroup(normalizedName);
        return buildMutationResult();
    },
    deleteTrackedRepoGroup: async (ps: { groupId: number }) => {
        if (!db.groupExists(ps.groupId)) {
            throw new Error('The selected group could not be found.');
        }

        const repos = db.listRepos().filter((repo: RepoRow) => repo.group_id === ps.groupId);
        for (const repo of repos) {
            db.updateRepoGroup(repo.id, undefined);
        }

        db.moveGroup(ps.groupId, 'down');
        db.moveGroup(ps.groupId, 'down');
        db.deleteGroup(ps.groupId);
        return buildMutationResult();
    },
    renameRepoGroup: async (ps: { groupId: number; name: string }) => {
        const normalizedName = ((groupName: string): string => groupName.trim())(ps.name);

        if (!normalizedName) {
            throw new Error('Group name is required.');
        }

        if (!db.groupExists(ps.groupId)) {
            throw new Error('The selected group could not be found.');
        }

        const existingGroup = db.getGroupByName(normalizedName);
        if (existingGroup && existingGroup.id !== ps.groupId) {
            throw new Error('A group with that name already exists.');
        }

        db.updateGroupName(ps.groupId, normalizedName);
        return buildMutationResult();
    },
    renameRepo: async (ps: { repoId: number; name: string }) => {
        const normalizedName = ps.name.trim();

        if (!normalizedName) {
            throw new Error('Repository name is required.');
        }

        if (!db.repoExists(ps.repoId)) {
            throw new Error('The selected repository could not be found.');
        }

        db.updateRepoName(ps.repoId, normalizedName);
        return buildMutationResult();
    },
    updateRepoGroup: async (ps: { repoId: number; groupId: number | undefined }) => {
        if (!db.repoExists(ps.repoId)) {
            throw new Error('The selected repository could not be found.');
        }

        if (ps.groupId !== undefined && !db.groupExists(ps.groupId)) {
            throw new Error('The selected group could not be found.');
        }

        db.updateRepoGroup(ps.repoId, ps.groupId);
        return buildMutationResult();
    },
    updateRepoGroups: async (ps: { updates: Array<{ repoId: number; groupId: number | undefined }> }) => {
        for (const update of ps.updates) {
            if (!db.repoExists(update.repoId)) {
                throw new Error('One of the selected repositories could not be found.');
            }

            if (update.groupId !== undefined && !db.groupExists(update.groupId)) {
                throw new Error('One of the selected groups could not be found.');
            }

            db.updateRepoGroup(update.repoId, update.groupId);
        }

        return buildMutationResult();
    },
    moveRepo: async (ps: { repoId: number; direction: 'up' | 'down' }) => {
        if (!db.repoExists(ps.repoId)) {
            throw new Error('The selected repository could not be found.');
        }

        db.moveRepo(ps.repoId, ps.direction);
        return buildMutationResult();
    },
    reorderRepo: async (ps: { repoId: number; toIndex: number }) => {
        if (!db.repoExists(ps.repoId)) {
            throw new Error('The selected repository could not be found.');
        }

        db.reorderRepo(ps.repoId, ps.toIndex);
        return buildMutationResult();
    },
    moveRepoGroup: async (ps: { groupId: number; direction: 'up' | 'down' }) => {
        if (!db.groupExists(ps.groupId)) {
            throw new Error('The selected group could not be found.');
        }

        db.moveGroup(ps.groupId, ps.direction);
        return buildMutationResult();
    },
    createAccount: async (ps: {
        label: string;
        provider: string;
        authKind: string;
        username: string | undefined;
        host: string | undefined;
        accessToken: string | undefined;
        setAsDefault: boolean;
    }) => {
        ps.provider = ps.provider.trim().toLowerCase();
        const normalizedProvider = ps.provider.trim().toLowerCase();
        if (!['github', 'gitlab', 'bitbucket', 'custom', 'system'].includes(normalizedProvider)) throw new Error('Unsupported account provider.');

        const normalizedAuthKind = ps.authKind.trim().toLowerCase();
        if (!['system-git', 'https-token', 'oauth'].includes(normalizedAuthKind)) throw new Error('Unsupported authentication method.');

        const normalizedLabel = ps.label.trim();

        if (!normalizedLabel) {
            throw new Error('Account label is required.');
        }

        if (normalizedAuthKind === 'oauth') {
            throw new Error('OAuth accounts must be created through the sign-in flow.');
        }

        const verifiedAccount = await resolveVerifiedManualAccount({
            provider: normalizedProvider,
            authKind: normalizedAuthKind,
            username: ps.username,
            host: ps.host,
            accessToken: ps.accessToken,
        });

        const accountId = db.createAccount(normalizedLabel, normalizedProvider, normalizedAuthKind, verifiedAccount.username, verifiedAccount.host, ps.setAsDefault);

        if (normalizedAuthKind === 'https-token') {
            try {
                await storeAccountSecret(accountId, normalizedLabel, verifiedAccount.accessToken!);
            } catch (error) {
                db.removeAccount(accountId);
                await deleteAccountSecret(accountId);
                throw error;
            }
        }

        return buildMutationResult();
    },
    updateAccount: async (ps: {
        accountId: number;
        label: string;
        username: string | undefined;
        host: string | undefined;
        accessToken: string | undefined;
        setAsDefault: boolean;
    }) => {
        const account = db.getAccountAuthById(ps.accountId);
        if (!account) {
            throw new Error('The selected account could not be found.');
        }

        const normalizedLabel = ps.label.trim();
        if (!normalizedLabel) {
            throw new Error('Account label is required.');
        }

        let nextUsername = account.username;
        let nextHost = account.host;

        if (account.auth_kind === 'https-token') {
            const verifiedAccount = await resolveVerifiedManualAccount({
                provider: account.provider,
                authKind: account.auth_kind,
                username: ps.username,
                host: ps.host,
                accessToken: ps.accessToken?.trim() ? ps.accessToken : await readAccountSecret(ps.accountId),
            });

            nextUsername = verifiedAccount.username;
            nextHost = verifiedAccount.host;

            if (ps.accessToken?.trim()) {
                await storeAccountSecret(ps.accountId, normalizedLabel, verifiedAccount.accessToken!);
            }
        }

        db.updateAccount(ps.accountId, normalizedLabel, nextUsername, nextHost, ps.setAsDefault);
        return buildMutationResult();
    },
    deleteAccount: async (ps: { accountId: number }) => {
        if (!db.accountExists(ps.accountId)) {
            throw new Error('The selected account could not be found.');
        }

        try {
            await deleteAccountSecret(ps.accountId);
        } catch {
            // A keychain entry left behind by another app identity cannot be deleted here, and an
            // orphaned secret is no reason to keep an account the user asked to remove.
        }

        db.removeAccount(ps.accountId);
        return buildMutationResult();
    },
    reorderAccount: async (ps: { accountId: number; toIndex: number }) => {
        if (!db.accountExists(ps.accountId)) {
            throw new Error('The selected account could not be found.');
        }

        db.reorderAccount(ps.accountId, ps.toIndex);
        return buildMutationResult();
    },
    startOAuthDeviceFlow: async (ps: { provider: 'github' | 'gitlab'; label: string; setAsDefault: boolean }): Promise<OAuthDeviceStartResult> => {
        const settings = app.getOAuthProviderSettings();
        return await startOAuthDeviceSession(settings, {
            provider: ps.provider,
            label: ps.label,
            setAsDefault: ps.setAsDefault,
        });
    },
    pollOAuthDeviceFlow: async (ps: { sessionId: string }): Promise<OAuthDevicePollResult> => {
        const result = await pollOAuthDeviceSession(ps.sessionId);

        if (result.status === 'pending') {
            return result;
        }

        const completedResult = result as OAuthCompletedDeviceResult;

        const accountId = db.createAccount(
            completedResult.account.label,
            completedResult.account.provider,
            'oauth',
            completedResult.account.username,
            completedResult.account.host,
            completedResult.account.setAsDefault
        );

        try {
            await storeAccountSecret(accountId, completedResult.account.label, JSON.stringify(completedResult.account.secret));
        } catch (error) {
            db.removeAccount(accountId);
            await deleteAccountSecret(accountId);
            throw error;
        }

        return {
            status: 'completed',
            bootstrap: await buildMutationResult(),
        };
    },
    assignRepoAccount: async (ps: { repoId: number; accountId: number | undefined }) => {
        requireRepo(ps.repoId);

        if (ps.accountId !== undefined && !db.accountExists(ps.accountId)) {
            throw new Error('The selected account could not be found.');
        }

        db.assignRepoAccount(ps.repoId, ps.accountId);
        return buildMutationResult();
    },
    assignRepoTerminal: async (ps: { repoId: number; terminalPath: string | undefined }) => {
        requireRepo(ps.repoId);

        const settings = app.getEditorSettings();
        if (ps.terminalPath !== undefined && !settings.terminals.some((terminal) => terminal.path === ps.terminalPath)) {
            throw new Error('The selected terminal could not be found.');
        }

        db.assignRepoTerminal(ps.repoId, ps.terminalPath);
        return buildMutationResult();
    },
    clearGitLocks: async (ps: { repoId: number }) => {
        const repo = requireRepo(ps.repoId);

        return git.clearGitLockFiles(repo.path);
    },
    getChanges: async (ps: { repoId: number; ignoredChars?: string; showWhitespaceChanges?: boolean }): Promise<RepoChangesData> => {
        const settings = app.getEditorSettings();

        return git.getRepoChanges(requireRepo(ps.repoId).path, {
            ignoredChars: ps.ignoredChars ?? settings.diffIgnoredChars,
            showWhitespaceChanges: ps.showWhitespaceChanges ?? settings.showWhitespaceChanges,
        });
    },
    getStashes: async (ps: { repoId: number }) => {
        return git.getRepoStashes(requireRepo(ps.repoId).path);
    },
    getStashDetail: async (ps: { repoId: number; stashRef: string }) => {
        return git.getRepoStashDetail(requireRepo(ps.repoId).path, ps.stashRef);
    },
    getStashFileDiff: async (ps: { repoId: number; stashRef: string; path: string; previousPath?: string }) => {
        return git.getRepoStashFileDiff(requireRepo(ps.repoId).path, ps.stashRef, ps.path, ps.previousPath);
    },
    getMergeConflictState: async (ps: { repoId: number }): Promise<MergeConflictState> => {
        return git.getRepoMergeConflictState(requireRepo(ps.repoId).path);
    },
    getMergeConflictFileDetails: async (ps: { repoId: number; path: string }): Promise<MergeConflictFileDetails> => {
        return git.getRepoMergeConflictFileDetails(requireRepo(ps.repoId).path, ps.path);
    },
    getFileDiff: async (ps: { repoId: number; path: string; kind: FileDiffRequestKind }): Promise<FileDiffData> => {
        return git.getFileDiff(requireRepo(ps.repoId).path, ps.path, ps.kind);
    },
    resolveRepoFilePath: (ps: { repoId: number; path: string }) => {
        return resolveWithinRepo(requireRepo(ps.repoId).path, ps.path);
    },
    stageFile: async (ps: { repoId: number; path: string }) => {
        await git.stageRepoFile(requireRepo(ps.repoId).path, ps.path);
        return buildMutationResult();
    },
    stageRepoFiles: async (ps: { repoId: number; paths: string[] }) => {
        await git.stageRepoFiles(requireRepo(ps.repoId).path, ps.paths);
        return buildMutationResult();
    },
    stageAllFiles: async (ps: { repoId: number }) => {
        await git.stageAllRepoFiles(requireRepo(ps.repoId).path);
        return buildMutationResult();
    },
    unstageFile: async (ps: { repoId: number; path: string }) => {
        await git.unstageRepoFile(requireRepo(ps.repoId).path, ps.path);
        return buildMutationResult();
    },
    unstageRepoFiles: async (ps: { repoId: number; paths: string[] }) => {
        await git.unstageRepoFiles(requireRepo(ps.repoId).path, ps.paths);
        return buildMutationResult();
    },
    discardFile: async (ps: { repoId: number; path: string }) => {
        await git.discardRepoFile(requireRepo(ps.repoId).path, ps.path);
        return buildMutationResult();
    },
    applyPatch: async (ps: { repoId: number; patch: string; mode: 'stage' | 'unstage' | 'discard' }) => {
        await git.applyPatch(requireRepo(ps.repoId).path, ps.patch, ps.mode);
        return buildMutationResult();
    },
    discardRepoFiles: async (ps: { repoId: number; paths: string[] }) => {
        await git.discardRepoFiles(requireRepo(ps.repoId).path, ps.paths);
        return buildMutationResult();
    },
    unstageAllFiles: async (ps: { repoId: number }) => {
        await git.unstageAllRepoFiles(requireRepo(ps.repoId).path);
        return buildMutationResult();
    },
    discardAllChanges: async (ps: { repoId: number }) => {
        await git.discardAllRepoChanges(requireRepo(ps.repoId).path);
        return buildMutationResult();
    },
    restoreRepoFile: async (ps: { repoId: number; path: string; kind: 'staged' | 'unstaged' }) => {
        await git.restoreRepoFile(requireRepo(ps.repoId).path, ps.path, ps.kind);
        return buildMutationResult();
    },
    restoreRepoFiles: async (ps: { repoId: number; paths: string[]; kind: 'staged' | 'unstaged' }) => {
        await git.restoreRepoFiles(requireRepo(ps.repoId).path, ps.paths, ps.kind);
        return buildMutationResult();
    },
    deleteStagedRepoFile: async (ps: { repoId: number; path: string }) => {
        await git.deleteStagedRepoFile(requireRepo(ps.repoId).path, ps.path);
        return buildMutationResult();
    },
    deleteStagedRepoFiles: async (ps: { repoId: number; paths: string[] }) => {
        await git.deleteStagedRepoFiles(requireRepo(ps.repoId).path, ps.paths);
        return buildMutationResult();
    },
    ignoreRepoPath: async (ps: { repoId: number; path: string; mode: 'file' | 'directory' | 'pattern' }) => {
        await git.ignoreRepoPath(requireRepo(ps.repoId).path, ps.path, ps.mode);
        return buildMutationResult();
    },
    resolveMergeConflictFile: async (ps: { repoId: number; path: string; resolution: 'ours' | 'theirs' }) => {
        await git.resolveRepoMergeConflict(requireRepo(ps.repoId).path, ps.path, ps.resolution);
        return buildMutationResult();
    },
    markMergeConflictResolved: async (ps: { repoId: number; path: string }) => {
        await git.markRepoConflictResolved(requireRepo(ps.repoId).path, ps.path);
        return buildMutationResult();
    },
    saveMergeConflictResolution: async (ps: { repoId: number; path: string; resolvedContent: string }) => {
        await git.saveRepoMergeConflictResolution(requireRepo(ps.repoId).path, ps.path, ps.resolvedContent);
        return buildMutationResult();
    },
    abortMerge: async (ps: { repoId: number }) => {
        await git.abortRepoMerge(requireRepo(ps.repoId).path);
        return buildMutationResult();
    },
    commitMerge: async (ps: { repoId: number }) => {
        await git.commitRepoMerge(requireRepo(ps.repoId).path);
        return buildMutationResult();
    },
    commitRepo: async (ps: { repoId: number; summary: string; description: string; amend: CommitFormState['amend'] }) => {
        await git.commitRepoChanges(requireRepo(ps.repoId).path, ps.summary, ps.description, ps.amend);
        return buildMutationResult();
    },
    rewordCommit: async (ps: { repoId: number; commitSha: string; summary: string; description: string }) => {
        await git.rewordRepoCommit(requireRepo(ps.repoId).path, ps.commitSha, ps.summary, ps.description);
        return buildMutationResult();
    },
    undoLastCommit: async (ps: { repoId: number }) => {
        await git.undoLastRepoCommit(requireRepo(ps.repoId).path);
        return buildMutationResult();
    },
    getTags: async (ps: { repoId: number }): Promise<TagsData> => {
        return git.getRepoTags(requireRepo(ps.repoId).path);
    },
    createTag: async (ps: { repoId: number; commitSha: string; tagName: string; message?: string }) => {
        await git.createRepoTag(requireRepo(ps.repoId).path, ps.commitSha, ps.tagName, ps.message);
        return buildMutationResult();
    },
    renameTag: async (ps: { repoId: number; tagName: string; nextTagName: string }) => {
        await git.renameRepoTag(requireRepo(ps.repoId).path, ps.tagName, ps.nextTagName);
        return buildMutationResult();
    },
    deleteTag: async (ps: { repoId: number; tagName: string }) => {
        await git.deleteRepoTag(requireRepo(ps.repoId).path, ps.tagName);
        return buildMutationResult();
    },
    pushTag: async (ps: { repoId: number; tagName: string }) => {
        const auth = await resolveRepoRemoteAuth(ps.repoId);

        try {
            await git.pushRepoTag(requireRepo(ps.repoId).path, ps.tagName, auth);
        } catch (error) {
            rethrowRemoteAuthError(error, auth);
        }

        return buildMutationResult();
    },
    pushAllTags: async (ps: { repoId: number }) => {
        const auth = await resolveRepoRemoteAuth(ps.repoId);

        try {
            await git.pushRepoAllTags(requireRepo(ps.repoId).path, auth);
        } catch (error) {
            rethrowRemoteAuthError(error, auth);
        }

        return buildMutationResult();
    },
    deleteRemoteTag: async (ps: { repoId: number; tagName: string }) => {
        const auth = await resolveRepoRemoteAuth(ps.repoId);

        try {
            await git.deleteRemoteRepoTag(requireRepo(ps.repoId).path, ps.tagName, auth);
        } catch (error) {
            rethrowRemoteAuthError(error, auth);
        }

        return buildMutationResult();
    },
    getHistory: async (ps: { repoId: number; limit?: number; skip?: number; search?: string; path?: string; followRenames?: boolean }): Promise<HistoryData> => {
        return git.getRepoHistory(requireRepo(ps.repoId).path, {
            limit: ps.limit,
            skip: ps.skip,
            search: ps.search,
            path: ps.path,
            followRenames: ps.followRenames,
        });
    },
    getCommittedTree: async (ps: { repoId: number; commitSha?: string }): Promise<CommittedTreeData> => {
        return git.getCommittedTree(requireRepo(ps.repoId).path, ps.commitSha);
    },
    getCommittedFile: async (ps: { repoId: number; path: string; commitSha?: string }): Promise<CommittedFileData> => {
        return git.getCommittedFile(requireRepo(ps.repoId).path, ps.path, ps.commitSha);
    },
    getCommitDetail: async (ps: { repoId: number; commitSha: string }): Promise<CommitDetail> => {
        return git.getCommitDetail(requireRepo(ps.repoId).path, ps.commitSha);
    },
    getCommitMessage: async (ps: { repoId: number; commitSha: string }): Promise<CommitMessageData> => {
        return git.getRepoCommitMessage(requireRepo(ps.repoId).path, ps.commitSha);
    },
    getCommitFileDiff: async (ps: { repoId: number; commitSha: string; path: string; previousPath?: string }): Promise<FileDiffData> => {
        return git.getCommitFileDiff(requireRepo(ps.repoId).path, ps.commitSha, ps.path, ps.previousPath);
    },
    getBranches: async (ps: { repoId: number }): Promise<BranchesData> => {
        return git.getRepoBranches(requireRepo(ps.repoId).path);
    },
    checkoutBranch: async (ps: { repoId: number; branchName: string }) => {
        await git.checkoutRepoBranch(requireRepo(ps.repoId).path, ps.branchName);
        return buildMutationResult();
    },
    createBranch: async (ps: { repoId: number; branchName: string }) => {
        await git.createRepoBranch(requireRepo(ps.repoId).path, ps.branchName);
        return buildMutationResult();
    },
    createRemoteBranch: async (ps: { repoId: number; branchName: string }) => {
        const auth = await resolveRepoRemoteAuth(ps.repoId);

        try {
            await git.createRemoteRepoBranch(requireRepo(ps.repoId).path, ps.branchName, auth);
        } catch (error) {
            rethrowRemoteAuthError(error, auth);
        }

        return buildMutationResult();
    },
    runRemoteOperation: async (ps: { repoId: number; operation: RemoteOperation }): Promise<RemoteOperationResult> => {
        const auth = await resolveRepoRemoteAuth(ps.repoId);

        try {
            await git.runRepoRemoteOperation(requireRepo(ps.repoId).path, ps.operation, auth);
        } catch (error) {
            if (ps.operation === 'pull' && git.isPullMergeConflictError(error)) {
                return {
                    bootstrap: await buildMutationResult(),
                    status: 'conflicted',
                    stashed: false,
                    conflictingFiles: await git.listUnmergedRepoFiles(requireRepo(ps.repoId).path),
                };
            }

            if (ps.operation === 'pull' && git.isPullBlockedByLocalChangesError(error)) {
                return {
                    bootstrap: await buildMutationResult(),
                    status: 'blocked-by-local-changes',
                    stashed: false,
                    conflictingFiles: git.getPullBlockedByLocalChangesFiles(error),
                };
            }

            if (ps.operation === 'push' && git.isPushRejectedByRemoteError(error)) {
                return {
                    bootstrap: await buildMutationResult(),
                    status: 'rejected-non-fast-forward',
                    stashed: false,
                };
            }

            rethrowRemoteAuthError(error, auth);
        }

        return {
            bootstrap: await buildMutationResult(),
            status: 'completed',
            stashed: false,
        };
    },
    stashRepo: async (ps: { repoId: number }) => {
        const auth = await resolveRepoRemoteAuth(ps.repoId);

        try {
            await git.stashRepoChanges(requireRepo(ps.repoId).path, auth);
        } catch (error) {
            rethrowRemoteAuthError(error, auth);
        }

        return buildMutationResult();
    },
    retryPullAfterStash: async (ps: { repoId: number }): Promise<RetryPullAfterStashResult> => {
        await app.stashRepo({ repoId: ps.repoId });

        const auth = await resolveRepoRemoteAuth(ps.repoId);

        try {
            await git.runRepoRemoteOperation(requireRepo(ps.repoId).path, 'pull', auth);
        } catch (error) {
            if (git.isPullMergeConflictError(error)) {
                return {
                    bootstrap: await buildMutationResult(),
                    status: 'conflicted',
                    stashed: true,
                    conflictingFiles: await git.listUnmergedRepoFiles(requireRepo(ps.repoId).path),
                };
            }

            rethrowRemoteAuthError(error, auth);
        }

        return {
            bootstrap: await buildMutationResult(),
            status: 'completed',
            stashed: true,
        };
    },
    restoreStash: async (ps: { repoId: number; stashRef: string }) => {
        try {
            await git.restoreRepoStash(requireRepo(ps.repoId).path, ps.stashRef);
            return {
                bootstrap: await buildMutationResult(),
                status: 'completed' as const,
                kept: false,
                conflictingFiles: [] as string[],
            };
        } catch (error) {
            if (git.isStashRestoreConflictError(error)) {
                return {
                    bootstrap: await buildMutationResult(),
                    status: 'conflicted' as const,
                    kept: true,
                    conflictingFiles: await git.listUnmergedRepoFiles(requireRepo(ps.repoId).path),
                };
            }

            throw error;
        }
    },
    discardStash: async (ps: { repoId: number; stashRef: string }) => {
        await git.discardRepoStash(requireRepo(ps.repoId).path, ps.stashRef);
        return buildMutationResult();
    },
    publishBranch: async (ps: { repoId: number }) => {
        const auth = await resolveRepoRemoteAuth(ps.repoId);

        try {
            await git.publishRepoBranch(requireRepo(ps.repoId).path, auth);
        } catch (error) {
            rethrowRemoteAuthError(error, auth);
        }

        return buildMutationResult();
    },
};
