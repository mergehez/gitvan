<script setup lang="ts">
import { computed } from 'vue';
import { isGitLockError } from '../../shared/gitErrors';
import { tasks } from '../composables/useTasks.ts';
import { toast } from '../composables/useToast.ts';
import Alert from './Alert.vue';
import Button from './Button.vue';
import IconButton from './IconButton.vue';

const failedRepoId = computed(() => tasks.errorRepoId);
const canClearLock = computed(() => isGitLockError(tasks.errorMessage) && failedRepoId.value !== undefined);

async function clearLock() {
    const repoId = failedRepoId.value;
    if (repoId === undefined) {
        return;
    }

    try {
        const { removed } = await tasks.clearGitLocks.run({ repoId });

        if (removed.length === 0) {
            toast.showErrorToast('No stale Git lock files were found.');
            return;
        }

        tasks.dismissError();
        toast.showSuccessToast(`Removed ${removed.length === 1 ? 'a stale Git lock file' : `${removed.length} stale Git lock files`}.`);
    } catch {
        // The task table already keeps the failure, so the banner stays up with it.
    }
}
</script>

<template>
    <div v-if="tasks.errorMessage" class="px-1 mt-2" id="app-error-banner">
        <Alert severity="danger" class="flex items-center justify-between gap-3 text-xs">
            <p class="min-w-0">{{ tasks.errorMessage }}</p>
            <div class="flex shrink-0 items-center gap-2">
                <Button v-if="canClearLock" severity="light" smaller :disabled="tasks.isBusy" data-testid="error-banner-clear-lock" @click="clearLock"> Clear lock </Button>
                <IconButton severity="raised" :disabled="tasks.isBusy" @click="tasks.dismissError()" icon="icon-[mdi--close] text-lg" />
            </div>
        </Alert>
    </div>
</template>
