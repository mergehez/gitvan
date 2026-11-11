/**
 * A stale `.lock` file left by a killed Git process makes every later command fail. The message is
 * shared so the renderer can offer to remove it without matching the raw git output.
 */
export const gitLockErrorMessage =
    'Another Git program is using this repository, so this action could not be completed. Wait for it to finish and try again, or clear the stale lock file if it is no longer running.';

export function isGitLockError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';

    return message.includes(gitLockErrorMessage);
}
