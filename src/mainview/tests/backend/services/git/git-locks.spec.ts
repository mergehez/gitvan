import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { locksGit } from '../../../../../backend/services/git/git-locks.js';

const tempDirs: string[] = [];

afterEach(() => {
    while (tempDirs.length > 0) {
        rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
});

function createRepo() {
    const repoPath = mkdtempSync(join(tmpdir(), 'gitvan-locks-repo-'));
    tempDirs.push(repoPath);

    execFileSync('git', ['init', '-b', 'main'], { cwd: repoPath, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Gitvan Test'], { cwd: repoPath, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'gitvan@example.com'], { cwd: repoPath, stdio: 'ignore' });
    writeFileSync(join(repoPath, 'story.txt'), 'one\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repoPath, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'Initial baseline'], { cwd: repoPath, stdio: 'ignore' });

    return repoPath;
}

function writeLock(repoPath: string, relativePath: string) {
    const path = join(repoPath, relativePath);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '', 'utf8');

    return path;
}

describe('clearing stale git lock files', () => {
    it('reports nothing when no lock file is left behind', async () => {
        const repoPath = createRepo();

        await expect(locksGit.clearGitLockFiles(repoPath)).resolves.toEqual({ removed: [] });
    });

    it('removes index, ref and config locks without touching other git files', async () => {
        const repoPath = createRepo();

        const locks = [
            writeLock(repoPath, '.git/index.lock'),
            writeLock(repoPath, '.git/HEAD.lock'),
            writeLock(repoPath, '.git/config.lock'),
            writeLock(repoPath, '.git/refs/heads/main.lock'),
        ];
        const packedObjectsLock = writeLock(repoPath, '.git/objects/pack/tmp_pack.lock');

        const result = await locksGit.clearGitLockFiles(repoPath);

        expect(result.removed.map((path) => path.replace(/\\/g, '/'))).toEqual(['.git/HEAD.lock', '.git/config.lock', '.git/index.lock', '.git/refs/heads/main.lock'].sort());
        expect(locks.some((path) => existsSync(path))).toBe(false);
        // Object-pack temporaries are not locks Git waits on, so they are left alone.
        expect(existsSync(packedObjectsLock)).toBe(true);
        expect(existsSync(join(repoPath, '.git', 'description'))).toBe(true);
    });

    it('also clears a linked worktree lock kept in the common git directory', async () => {
        const repoPath = createRepo();
        const worktreePath = `${repoPath}-worktree`;
        tempDirs.push(worktreePath);

        execFileSync('git', ['worktree', 'add', '-b', 'locks-worktree', worktreePath], { cwd: repoPath, stdio: 'ignore' });
        const lockPath = writeLock(repoPath, '.git/worktrees/locks-worktree/index.lock');

        await locksGit.clearGitLockFiles(worktreePath);

        expect(existsSync(lockPath)).toBe(false);
    });
});
