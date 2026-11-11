export { GitCommandError } from './git/git-common.js';
import { changesGit } from './git/git-changes.js';
import { historyGit } from './git/git-history.js';
import { locksGit } from './git/git-locks.js';
import { mergeGit } from './git/git-merge.js';
import { repoGit } from './git/git-repo.js';
import { stashGit } from './git/git-stash.js';
import { tagsGit } from './git/git-tags.js';

export const git = {
    ...repoGit,
    ...mergeGit,
    ...changesGit,
    ...historyGit,
    ...locksGit,
    ...stashGit,
    ...tagsGit,
};
