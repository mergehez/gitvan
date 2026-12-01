import type { Locator, Page } from '@playwright/test';
import { expect, openSandboxRepo, test } from './support/sandbox';

// The sandbox group has nine repositories; at the default height the drag source scrolls out of
// view and Playwright's target point lands outside the list.
test.use({ viewport: { width: 1280, height: 1000 } });

async function openSettingsRepositories(page: Page): Promise<Locator> {
    await openSandboxRepo(page, 'partial-changes');
    await page.getByTestId('repos-settings').click();

    const modal = page.getByTestId('centered-modal-surface').filter({ hasText: 'Settings' });
    await expect(modal).toBeVisible();
    await modal.getByRole('button', { name: 'Repositories', exact: true }).click();

    return modal;
}

function groupRows(modal: Locator): Locator {
    return modal.locator('button[aria-label^="Open group "]');
}

function repositoryRows(modal: Locator): Locator {
    return modal.locator('[data-testid^="draggable-list-item-"]');
}

async function createGroup(modal: Locator, name: string): Promise<void> {
    await modal.getByPlaceholder('Frontend apps').fill(name);
    await modal.getByRole('button', { name: 'Create group' }).click();
    await expect(modal.getByRole('heading', { name })).toBeVisible();
}

/** The sidebar renders one section per group, which is where its repositories live. */
function sidebarGroupSection(page: Page, name: string): Locator {
    return page.locator('section').filter({ has: page.locator('[data-testid^="file-tree-header-"]').filter({ hasText: name }) });
}

async function dragRepositoryToFirst(page: Page, modal: Locator, name: string) {
    // The nested settings scroller does not start a native HTML5 drag under Playwright on Windows,
    // so dispatch the events the browser would. The component's own handlers and the API still run.
    if (process.platform !== 'win32') {
        await modal.getByRole('button', { name: `Reorder ${name}`, exact: true }).dragTo(repositoryRows(modal).first(), { targetPosition: { x: 20, y: 2 } });
        return;
    }

    await modal.evaluate((root, sourceName) => {
        const source = root.querySelector<HTMLElement>(`button[aria-label="Reorder ${sourceName}"]`);
        const targetTitle = root.querySelector<HTMLElement>('[data-testid^="draggable-list-item-"]');
        const targetRow = targetTitle?.parentElement;
        if (!source || !targetRow) throw new Error('Could not find the drag rows.');

        const dataTransfer = new DataTransfer();
        source.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer }));
        const bounds = targetRow.getBoundingClientRect();
        targetRow.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer, clientY: bounds.top + 1 }));
        targetRow.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
        source.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer }));
    }, name);
}

test.describe('settings repositories', () => {
    // Groups survive the sandbox reset, so every test creates its own rather than reusing a name.
    test('creates a group that appears in the sidebar', async ({ page }) => {
        const modal = await openSettingsRepositories(page);

        await createGroup(modal, 'Feature Work');

        await expect(sidebarGroupSection(page, 'Feature Work')).toBeVisible();
    });

    test('renames a group and moves it above the existing one', async ({ page }) => {
        const modal = await openSettingsRepositories(page);
        await createGroup(modal, 'Delivery Work');

        await modal.getByPlaceholder('Frontend apps').fill('Platform Work');
        await modal.getByRole('button', { name: 'Save changes' }).click();
        await expect(modal.getByRole('heading', { name: 'Platform Work' })).toBeVisible();

        await modal.getByRole('button', { name: 'Move up' }).click();

        await expect(groupRows(modal).first()).toHaveAttribute('aria-label', 'Open group Platform Work');
    });

    test('moves a repository into a group from the panel', async ({ page }) => {
        const modal = await openSettingsRepositories(page);
        await createGroup(modal, 'Release Work');

        // A new group starts empty; selecting a repository adds it on save.
        await modal.getByRole('button', { name: 'cosmetics', exact: true }).click();
        await modal.getByRole('button', { name: 'Save changes' }).click();

        await expect(page.getByText('Group Release Work updated.')).toBeVisible();
        await expect(sidebarGroupSection(page, 'Release Work').getByRole('button', { name: 'cosmetics', exact: true })).toBeVisible();
    });

    test('reorders repositories by dragging them inside the group', async ({ page }) => {
        const modal = await openSettingsRepositories(page);

        // The list is only editable once a group is open rather than being created.
        await modal.getByRole('button', { name: 'Open group Sandbox' }).click();
        await expect(repositoryRows(modal).first()).toContainText('merge-conflict');

        // A background task (status refresh after opening the group) disables the drag handles.
        const pullConflictHandle = modal.getByRole('button', { name: 'Reorder pull-conflict', exact: true });
        await expect(pullConflictHandle).toBeEnabled();

        const reordered = page.waitForResponse((response) => response.url().includes('/api/reorderRepo'));
        await dragRepositoryToFirst(page, modal, 'pull-conflict');
        expect((await reordered).ok()).toBe(true);
        await expect(repositoryRows(modal).first()).toContainText('pull-conflict');

        // Put the seeded order back for the specs that run after this one.
        const mergeConflictHandle = modal.getByRole('button', { name: 'Reorder merge-conflict', exact: true });
        await expect(mergeConflictHandle).toBeEnabled();
        const restored = page.waitForResponse((response) => response.url().includes('/api/reorderRepo'));
        await dragRepositoryToFirst(page, modal, 'merge-conflict');
        expect((await restored).ok()).toBe(true);
        await expect(repositoryRows(modal).first()).toContainText('merge-conflict');
    });
});
