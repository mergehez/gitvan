// Tests must not inherit the host's Git install settings. Git for Windows defaults to
// `core.autocrlf=true`, which checks files out with CRLF and breaks byte-level expectations, and its
// default branch may not be `main`. Both would make the suite behave differently per machine.
process.env.GIT_CONFIG_COUNT = '2';
process.env.GIT_CONFIG_KEY_0 = 'core.autocrlf';
process.env.GIT_CONFIG_VALUE_0 = 'false';
process.env.GIT_CONFIG_KEY_1 = 'init.defaultBranch';
process.env.GIT_CONFIG_VALUE_1 = 'main';

if (typeof document !== 'undefined' && typeof (document as { queryCommandSupported?: unknown }).queryCommandSupported !== 'function') {
    (document as { queryCommandSupported: (command: string) => boolean }).queryCommandSupported = () => false;
}

// jsdom has no layout engine, so components that observe their own size (Popover, CenteredModal)
// need a no-op observer to mount.
if (typeof globalThis.ResizeObserver !== 'function') {
    globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
    } as unknown as typeof ResizeObserver;
}

// The diff viewer's windowing sets up an IntersectionObserver when it mounts.
if (typeof globalThis.IntersectionObserver !== 'function') {
    globalThis.IntersectionObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
        takeRecords() {
            return [];
        }
    } as unknown as typeof IntersectionObserver;
}
