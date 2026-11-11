import { readdirSync, rmSync, type Dirent } from 'fs';
import { join, relative, resolve } from 'path';
import { runGit } from './git-common.js';

/** Object packs stage temporary files here; nothing in `objects` takes a lock Git waits on. */
const skippedDirectories = new Set(['objects']);

function collectLockFiles(directory: string, lockFiles: Set<string>) {
    let entries: Dirent[];

    try {
        entries = readdirSync(directory, { withFileTypes: true });
    } catch {
        return;
    }

    for (const entry of entries) {
        const path = join(directory, entry.name);

        if (entry.isDirectory()) {
            if (!skippedDirectories.has(entry.name)) {
                collectLockFiles(path, lockFiles);
            }

            continue;
        }

        if (entry.name.endsWith('.lock')) {
            lockFiles.add(path);
        }
    }
}

async function resolveGitDirectories(repoPath: string) {
    const gitDir = await runGit(['rev-parse', '--git-dir'], repoPath);
    const commonDir = await runGit(['rev-parse', '--git-common-dir'], repoPath);

    return [...new Set([resolve(repoPath, gitDir), resolve(repoPath, commonDir)])];
}

/**
 * Removes the `.lock` files a killed or crashed Git process (an editor, an agent) can leave
 * behind, which make every later command fail until they are deleted by hand. Linked worktrees
 * keep their own git directory, so both it and the common one are searched.
 */
export const locksGit = {
    async clearGitLockFiles(repoPath: string) {
        const lockFiles = new Set<string>();

        for (const directory of await resolveGitDirectories(repoPath)) {
            collectLockFiles(directory, lockFiles);
        }

        for (const lockFile of lockFiles) {
            rmSync(lockFile, { force: true });
        }

        return { removed: [...lockFiles].map((lockFile) => relative(repoPath, lockFile)).sort() };
    },
};
