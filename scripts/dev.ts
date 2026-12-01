#!/usr/bin/env bun
/**
 * Claims the dev ports for a fresh Vite, and nothing else.
 *
 * A dev server left behind by an interrupted session keeps holding the API and UI ports. Vite runs
 * with `strictPort`, so a second one dies on EADDRINUSE while the stale process keeps answering —
 * including the `/health` probe a Playwright `webServer` uses, which then adopts that orphan, runs
 * every spec against another database and stub, and loses the server the moment the new config
 * load reaps it. That is the flake this launcher removes: the ports are cleared here, before Vite
 * binds and before Playwright probes.
 *
 * `bun scripts/dev.ts --reap-only` claims the ports and exits. That is what `test:e2e` runs before
 * the Playwright CLI: Playwright adopts anything that already answers, so the ports have to be free
 * before it starts, and keeping the reap in this separate process keeps it out of Playwright's own
 * process tree — a reaper that runs inside a `webServer` can otherwise kill the server Playwright
 * just started.
 */
import { execSync, spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { killProcessTree, listListeningPids, readParentPid, readProcessCommandLine } from '../src/electronUtils/processPorts.ts';

// Read straight from the environment: importing `appConfig` here resolves it through the module
// graph, which reports the packaged ports even when they were overridden for this run. The flags
// exist for the browser run, whose ports are its own and are not exported by the npm script.
function portFromFlag(flag: string) {
    const index = process.argv.indexOf(flag);

    return index === -1 ? Number.NaN : Number.parseInt(process.argv[index + 1] ?? '', 10);
}

const apiPort = portFromFlag('--api-port') || Number.parseInt(process.env.GITVAN_API_PORT ?? '', 10) || 5176;
const vuePort = portFromFlag('--vue-port') || Number.parseInt(process.env.GITVAN_VUE_PORT ?? '', 10) || 5177;
const reapOnly = process.argv.includes('--reap-only');

// Vite does not understand the reaping flags, so they never reach it.
const viteArgs = process.argv.slice(2).filter((arg, index, args) => !['--api-port', '--vue-port'].includes(args[index - 1] ?? '') && arg !== '--reap-only');

/** Only a dev server is reaped: this launcher and the app it starts are the two to leave alone. */
function isDevServer(pid: number) {
    const command = readProcessCommandLine(pid);

    return command.includes('vite') || command.includes('scripts/dev.ts') || command.includes('bun run dev');
}

/**
 * A parent that already holds a connection on the port makes the port query list this launcher's own
 * process tree, so the launcher itself, its parent and its children are never candidates. Windows has
 * no cheap parent lookup and the app ports cannot belong to an unrelated process there.
 */
function isOwnProcessTree(pid: number) {
    if (pid === process.pid || pid === process.ppid) {
        return true;
    }

    // Windows has no cheap parent lookup; the app ports cannot belong to an unrelated process there.
    if (process.platform === 'win32') {
        return false;
    }

    return readParentPid(pid) === process.pid;
}

for (const port of [apiPort, vuePort]) {
    for (const pid of listListeningPids(port)) {
        // Windows cannot report a command line cheaply, and these ports belong to this project; the
        // Vite plugin reaps listeners the same way.
        const isForeignKey = process.platform !== 'win32' && !isDevServer(pid);
        if (isOwnProcessTree(pid) || isForeignKey) {
            continue;
        }

        console.log(`Stopping the dev server still holding port ${port}: ${pid}`);
        killProcessTree(pid);
    }
}

if (reapOnly) {
    process.exit(0);
}

// Vite is spawned through its own entry and through `node`, not through this launcher's runtime:
// that entry is an ESM script with a `node` shebang, and running it under Bun panics on a NAPI
// call — which is exactly how a dev server ends up left behind for the next run to trip over.
// The renderer has no `process`, so the ports travel to it as `VITE_*` vars the bundler inlines.
process.env.VITE_API_PORT ??= String(apiPort);
process.env.VITE_VUE_PORT ??= String(vuePort);

const viteBin = join(dirname(fileURLToPath(import.meta.url)), '..', 'node_modules', 'vite', 'bin', 'vite.js');

/** Vite runs under Node; Windows has no `command -v`, so ask `where` and fall back to this runtime. */
function resolveNodePath() {
    if (process.platform === 'win32') {
        try {
            const found = execSync('where node', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
                .split(/\r?\n/)
                .map((line) => line.trim())
                .find(Boolean);

            if (found) return found;
        } catch {
            /* no node on PATH */
        }

        return process.execPath;
    }

    return execSync('command -v node || true', { shell: '/bin/bash' }).toString().trim() || process.execPath;
}

const child = spawn(resolveNodePath(), [viteBin, ...viteArgs], { stdio: 'inherit' });
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
