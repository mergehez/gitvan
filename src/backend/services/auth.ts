import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { resolveAppDataDir } from '../../electronUtils/appDataDir.js';
import { executeCommand } from '../../electronUtils/executeCommand.js';

const KEYCHAIN_SERVICE_NAME = 'Gitvan';

function getKeychainAccountName(accountId: number) {
    return `gitvan-account-${accountId}`;
}

function getWindowsSecretFileName(accountId: number) {
    return `account-${accountId}.dpapi`;
}

/** The service name and the runner are injectable so a spec can exercise the real store in isolation. */
export type KeychainOptions = {
    serviceName?: string;
    run?: typeof executeCommand;
    /** Where Windows keeps its DPAPI files; defaults to the app data directory. */
    secretDirectory?: string;
};

async function runSecurityCommand(args: string[], allowedExitCodes: number[] = [0], options: KeychainOptions = {}) {
    const run = options.run ?? executeCommand;
    const [, stdout] = await run({
        command: 'security',
        args,
        allowedExitCodes,
        getErrorToThrow: (stdout, stderr) => new Error(stderr.trim() || stdout.trim() || 'Keychain command failed.'),
    });

    return stdout.trim();
}

function getWindowsSecretDirectory(options: KeychainOptions) {
    return join(options.secretDirectory ?? resolveAppDataDir(), 'secrets');
}

/**
 * Windows encrypts with DPAPI for the current user (the same API WsPanel uses), so the file cannot
 * be read by another account and no key has to be kept beside it. The value travels through the
 * environment, never the command line.
 */
async function runDpapiCommand(value: string, protect: boolean, options: KeychainOptions) {
    const run = options.run ?? executeCommand;
    const script = [
        "$ErrorActionPreference = 'Stop'",
        'Add-Type -AssemblyName System.Security',
        '$bytes = [Convert]::FromBase64String($env:GITVAN_DPAPI_VALUE)',
        `$result = [System.Security.Cryptography.ProtectedData]::${protect ? 'Protect' : 'Unprotect'}($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)`,
        '[Convert]::ToBase64String($result)',
    ].join('\n');

    const [, stdout] = await run({
        command: 'powershell.exe',
        args: ['-NoProfile', '-NonInteractive', '-Command', script],
        env: { ...process.env, GITVAN_DPAPI_VALUE: value },
        allowedExitCodes: [0],
        getErrorToThrow: (stdout, stderr) => new Error(stderr.trim() || stdout.trim() || 'Windows credential encryption failed.'),
    });

    return stdout.trim();
}

async function storeWindowsSecret(accountId: number, secret: string, options: KeychainOptions) {
    const protectedValue = await runDpapiCommand(Buffer.from(secret, 'utf8').toString('base64'), true, options);
    const directory = getWindowsSecretDirectory(options);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, getWindowsSecretFileName(accountId)), JSON.stringify({ version: 1, value: protectedValue }), 'utf8');
}

async function readWindowsSecret(accountId: number, options: KeychainOptions) {
    const filePath = join(getWindowsSecretDirectory(options), getWindowsSecretFileName(accountId));

    if (!existsSync(filePath)) {
        throw new Error('The saved account credential could not be found.');
    }

    const stored = JSON.parse(readFileSync(filePath, 'utf8')) as { version?: number; value?: string };
    if (stored.version !== 1 || typeof stored.value !== 'string') {
        throw new Error('The saved account credential is not readable.');
    }

    const decoded = await runDpapiCommand(stored.value, false, options);

    return Buffer.from(decoded, 'base64').toString('utf8');
}

function deleteWindowsSecret(accountId: number, options: KeychainOptions) {
    rmSync(join(getWindowsSecretDirectory(options), getWindowsSecretFileName(accountId)), { force: true });
}

function ensureSupportedPlatform() {
    if (process.platform !== 'darwin' && process.platform !== 'win32') {
        throw new Error('Secure account storage is currently supported on macOS and Windows only.');
    }
}

export async function storeAccountSecret(accountId: number, label: string, secret: string, options: KeychainOptions = {}) {
    ensureSupportedPlatform();

    if (process.platform === 'win32') {
        await storeWindowsSecret(accountId, secret, options);
        return;
    }

    await runSecurityCommand(
        ['add-generic-password', '-a', getKeychainAccountName(accountId), '-s', options.serviceName ?? KEYCHAIN_SERVICE_NAME, '-l', label, '-w', secret, '-U'],
        [0],
        options
    );
}

export async function readAccountSecret(accountId: number, options: KeychainOptions = {}) {
    ensureSupportedPlatform();

    if (process.platform === 'win32') {
        return await readWindowsSecret(accountId, options);
    }

    return await runSecurityCommand(['find-generic-password', '-a', getKeychainAccountName(accountId), '-s', options.serviceName ?? KEYCHAIN_SERVICE_NAME, '-w'], [0], options);
}

export async function deleteAccountSecret(accountId: number, options: KeychainOptions = {}) {
    ensureSupportedPlatform();

    if (process.platform === 'win32') {
        deleteWindowsSecret(accountId, options);
        return;
    }

    // `security` reports a missing item with exit code 44, which is the same as already deleted.
    await runSecurityCommand(['delete-generic-password', '-a', getKeychainAccountName(accountId), '-s', options.serviceName ?? KEYCHAIN_SERVICE_NAME], [0, 44], options);
}

export async function storeAccountAccessToken(accountId: number, label: string, accessToken: string, options: KeychainOptions = {}) {
    await storeAccountSecret(accountId, label, accessToken, options);
}

export async function readAccountAccessToken(accountId: number, options: KeychainOptions = {}) {
    return await readAccountSecret(accountId, options);
}

export async function deleteAccountAccessToken(accountId: number, options: KeychainOptions = {}) {
    await deleteAccountSecret(accountId, options);
}
