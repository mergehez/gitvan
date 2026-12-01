import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { executeCommandMock } = vi.hoisted(() => ({
    executeCommandMock: vi.fn(),
}));

vi.mock('../../../../electronUtils/executeCommand.js', () => ({
    executeCommand: executeCommandMock,
}));

import { deleteAccountAccessToken, readAccountAccessToken, storeAccountAccessToken } from '../../../../backend/services/auth.js';

type CommandParams = {
    command: string;
    args: string[];
    env?: Record<string, string | undefined>;
    allowedExitCodes: number[];
    getErrorToThrow: (stdout: string, stderr: string) => Error;
};

/** `executeCommand` resolves `[, stdout, stderr, exitCode]`. */
function commandSucceeds(stdout = '') {
    executeCommandMock.mockResolvedValue([undefined, stdout, '', 0]);
}

function lastCommand() {
    return executeCommandMock.mock.calls.at(-1)?.[0] as CommandParams | undefined;
}

const originalPlatform = process.platform;

function setPlatform(platform: NodeJS.Platform) {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
}

afterEach(() => {
    executeCommandMock.mockReset();
    setPlatform(originalPlatform);
});

describe('account secrets', () => {
    beforeEach(() => setPlatform('darwin'));

    it('stores a secret under the account name with the keychain service', async () => {
        commandSucceeds();

        await storeAccountAccessToken(7, 'Spec Account', 'ghp_token');

        expect(lastCommand()).toMatchObject({
            command: 'security',
            args: ['add-generic-password', '-a', 'gitvan-account-7', '-s', 'Gitvan', '-l', 'Spec Account', '-w', 'ghp_token', '-U'],
            allowedExitCodes: [0],
        });
    });

    it('returns the secret the keychain prints', async () => {
        commandSucceeds('  ghp_from_keychain  \n');

        expect(await readAccountAccessToken(7)).toBe('ghp_from_keychain');
        expect(lastCommand()?.args).toEqual(['find-generic-password', '-a', 'gitvan-account-7', '-s', 'Gitvan', '-w']);
    });

    it('treats a missing entry as already deleted', async () => {
        commandSucceeds();

        await deleteAccountAccessToken(7);

        // `security` reports a missing item with exit code 44.
        expect(lastCommand()).toMatchObject({
            args: ['delete-generic-password', '-a', 'gitvan-account-7', '-s', 'Gitvan'],
            allowedExitCodes: [0, 44],
        });
    });

    it('turns a failing keychain command into its message', async () => {
        executeCommandMock.mockImplementation(async (params: CommandParams) => {
            throw params.getErrorToThrow('', 'security: SecKeychainSearchCopyNext: The specified item could not be found.');
        });

        await expect(readAccountAccessToken(7)).rejects.toThrow('The specified item could not be found.');
    });

    it('throws the unsupported-platform error where neither store can run', async () => {
        setPlatform('linux');
        commandSucceeds();

        await expect(storeAccountAccessToken(1, 'Blocked', 'token')).rejects.toThrow('Secure account storage is currently supported on macOS and Windows only.');
        await expect(readAccountAccessToken(1)).rejects.toThrow('Secure account storage is currently supported on macOS and Windows only.');
        await expect(deleteAccountAccessToken(1)).rejects.toThrow('Secure account storage is currently supported on macOS and Windows only.');
        expect(executeCommandMock).not.toHaveBeenCalled();
    });
});

describe('account secrets on Windows', () => {
    let secretDirectory: string;

    /** A stand-in for DPAPI that is invertible but unreadable as plain text. */
    function dpapiSucceeds() {
        executeCommandMock.mockImplementation(async (params: CommandParams) => {
            const value = params.env?.GITVAN_DPAPI_VALUE ?? '';
            const protect = params.args.join(' ').includes('::Protect(');

            return [undefined, protect ? `protected:${value}` : value.replace(/^protected:/, ''), '', 0];
        });
    }

    function storedSecretPath(accountId: number) {
        return join(secretDirectory, 'secrets', `account-${accountId}.dpapi`);
    }

    afterEach(() => {
        if (secretDirectory) {
            rmSync(secretDirectory, { recursive: true, force: true });
        }
    });

    it('stores the token as a DPAPI blob instead of plain text', async () => {
        setPlatform('win32');
        secretDirectory = mkdtempSync(join(tmpdir(), 'gitvan-win-secrets-'));
        dpapiSucceeds();

        await storeAccountAccessToken(3, 'Spec Account', 'ghp_windows_secret', { secretDirectory });

        expect(lastCommand()).toMatchObject({ command: 'powershell.exe', allowedExitCodes: [0] });
        expect(lastCommand()?.args.join(' ')).toContain('::Protect(');
        expect(lastCommand()?.env).toMatchObject({ GITVAN_DPAPI_VALUE: Buffer.from('ghp_windows_secret').toString('base64') });

        const stored = readFileSync(storedSecretPath(3), 'utf8');
        expect(existsSync(storedSecretPath(3))).toBe(true);
        expect(stored).not.toContain('ghp_windows_secret');
        expect(stored).toContain('protected:');
    });

    it('reads the token back through DPAPI', async () => {
        setPlatform('win32');
        secretDirectory = mkdtempSync(join(tmpdir(), 'gitvan-win-secrets-'));
        dpapiSucceeds();

        await storeAccountAccessToken(3, 'Spec Account', 'ghp_windows_secret', { secretDirectory });

        expect(await readAccountAccessToken(3, { secretDirectory })).toBe('ghp_windows_secret');
        expect(lastCommand()?.args.join(' ')).toContain('::Unprotect(');
    });

    it('deletes the stored blob and tolerates a missing one', async () => {
        setPlatform('win32');
        secretDirectory = mkdtempSync(join(tmpdir(), 'gitvan-win-secrets-'));
        dpapiSucceeds();

        await storeAccountAccessToken(3, 'Spec Account', 'ghp_windows_secret', { secretDirectory });
        await deleteAccountAccessToken(3, { secretDirectory });

        expect(existsSync(storedSecretPath(3))).toBe(false);
        await expect(deleteAccountAccessToken(3, { secretDirectory })).resolves.toBeUndefined();
    });

    it('reports a credential that is not there', async () => {
        setPlatform('win32');
        secretDirectory = mkdtempSync(join(tmpdir(), 'gitvan-win-secrets-'));

        await expect(readAccountAccessToken(3, { secretDirectory })).rejects.toThrow('The saved account credential could not be found.');
        expect(executeCommandMock).not.toHaveBeenCalled();
    });
});
