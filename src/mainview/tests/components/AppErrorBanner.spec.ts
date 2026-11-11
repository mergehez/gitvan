import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gitLockErrorMessage } from '../../../shared/gitErrors';

const { requestHandlers } = vi.hoisted(() => ({ requestHandlers: new Map<string, (...args: unknown[]) => unknown>() }));

vi.mock('../../appClient.ts', () => ({
    appClientRpc: {
        request: new Proxy(
            {},
            {
                get:
                    (_target, method: string) =>
                    (...args: unknown[]) => {
                        const handler = requestHandlers.get(method);
                        if (!handler) {
                            throw new Error(`No request handler was registered for ${method}.`);
                        }

                        return handler(...args);
                    },
            }
        ),
    },
}));

import AppErrorBanner from '../../components/AppErrorBanner.vue';
import { tasks } from '../../composables/useTasks';
import { toast } from '../../composables/useToast';

type RunnableTask = {
    run: (params: unknown, identifier?: string) => Promise<unknown>;
};

const commitRepo = tasks.commitRepo as unknown as RunnableTask;
const runRemoteOperation = tasks.runRemoteOperation as unknown as RunnableTask;

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => {
        resolve = res;
    });

    return { promise, resolve };
}

async function failCommit(message: string) {
    requestHandlers.set('commitRepo', async () => {
        throw new Error(message);
    });

    await expect(commitRepo.run({ repoId: 1 })).rejects.toThrow(message);
}

beforeEach(() => {
    requestHandlers.clear();
    tasks.dismissError();
});

afterEach(() => {
    vi.restoreAllMocks();
    tasks.dismissError();
    toast.dismissSuccessToast();
    toast.dismissErrorToast();
});

describe('AppErrorBanner', () => {
    it('renders nothing while no operation has failed', () => {
        const wrapper = mount(AppErrorBanner);

        expect(wrapper.find('#app-error-banner').exists()).toBe(false);
    });

    it('shows the failed message and clears it when dismissed', async () => {
        await failCommit('commit failed');

        const wrapper = mount(AppErrorBanner);

        expect(wrapper.get('#app-error-banner').text()).toContain('commit failed');

        await wrapper.get('button').trigger('click');

        expect(tasks.errorMessage).toBeUndefined();
        expect(wrapper.find('#app-error-banner').exists()).toBe(false);
    });

    it('offers no lock action for a failure that is not about a stale lock', async () => {
        await failCommit('commit failed');

        const wrapper = mount(AppErrorBanner);

        expect(wrapper.find('[data-testid="error-banner-clear-lock"]').exists()).toBe(false);
    });

    it('clears the stale lock of the repository that failed and dismisses the banner', async () => {
        requestHandlers.set('commitRepo', async () => {
            throw new Error(gitLockErrorMessage);
        });
        await expect(commitRepo.run({ repoId: 42 })).rejects.toThrow(gitLockErrorMessage);

        const clearCalls: unknown[] = [];
        requestHandlers.set('clearGitLocks', async (params: unknown) => {
            clearCalls.push(params);

            return { removed: ['.git/index.lock'] };
        });
        const successToast = vi.spyOn(toast, 'showSuccessToast');

        const wrapper = mount(AppErrorBanner);
        await wrapper.get('[data-testid="error-banner-clear-lock"]').trigger('click');
        await flushPromises();

        expect(clearCalls).toEqual([{ repoId: 42 }]);
        expect(successToast).toHaveBeenCalledWith('Removed a stale Git lock file.');
        expect(tasks.errorMessage).toBeUndefined();
        expect(wrapper.find('#app-error-banner').exists()).toBe(false);
    });

    it('keeps the banner when no stale lock file was found', async () => {
        requestHandlers.set('commitRepo', async () => {
            throw new Error(gitLockErrorMessage);
        });
        await expect(commitRepo.run({ repoId: 42 })).rejects.toThrow(gitLockErrorMessage);

        requestHandlers.set('clearGitLocks', async () => ({ removed: [] }));
        const errorToast = vi.spyOn(toast, 'showErrorToast');

        const wrapper = mount(AppErrorBanner);
        await wrapper.get('[data-testid="error-banner-clear-lock"]').trigger('click');
        await flushPromises();

        expect(errorToast).toHaveBeenCalledWith('No stale Git lock files were found.');
        expect(wrapper.find('#app-error-banner').exists()).toBe(true);
    });

    it('disables the dismiss button while another operation runs', async () => {
        await failCommit('commit failed');

        const pending = deferred<void>();
        requestHandlers.set('runRemoteOperation', () => pending.promise);
        const running = runRemoteOperation.run({ repoId: 2, operation: 'fetch' }, 'fetch-2');

        const wrapper = mount(AppErrorBanner);
        expect(wrapper.get('button').attributes('disabled')).toBeDefined();

        pending.resolve();
        await running;
    });
});
