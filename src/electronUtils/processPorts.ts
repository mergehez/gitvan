import { execFileSync, execSync } from 'node:child_process';

/**
 * The port and process helpers the dev tooling needs on every platform. `lsof`/`ps` do not exist on
 * Windows, and its WMI (`Get-CimInstance`) queries can take tens of seconds on a busy VM, so Windows
 * uses `netstat`/`taskkill` instead.
 */

function parsePids(output: string): number[] {
    return output
        .split(/\r?\n/)
        .map((value) => Number.parseInt(value.trim(), 10))
        .filter((pid) => Number.isInteger(pid) && pid > 0);
}

function windowsListeningPids(port: number): number[] {
    try {
        // `netstat -ano` columns: Proto, Local Address, Foreign Address, State, PID. Only the local
        // address matters: a server and its established connections share the listening pid, while a
        // client's local port is ephemeral.
        const output = execFileSync('netstat', ['-ano', '-p', 'tcp'], { encoding: 'utf8', windowsHide: true });
        const pids = new Set<number>();

        for (const line of output.split(/\r?\n/)) {
            const columns = line.trim().split(/\s+/);
            if (columns.length < 5 || !columns[1]?.endsWith(`:${port}`)) continue;

            const pid = Number.parseInt(columns[columns.length - 1]!, 10);
            if (Number.isInteger(pid) && pid > 0) pids.add(pid);
        }

        return [...pids];
    } catch {
        return [];
    }
}

function posixListeningPids(port: number): number[] {
    try {
        const output = execSync(`lsof -ti:${port} -sTCP:LISTEN || true`, { encoding: 'utf8' });

        return parsePids(output);
    } catch {
        return [];
    }
}

/** Pids listening on a TCP port, or an empty list when the port is free or cannot be inspected. */
export function listListeningPids(port: number): number[] {
    return process.platform === 'win32' ? windowsListeningPids(port) : posixListeningPids(port);
}

function posixCommandLine(pid: number): string {
    try {
        return execSync(`ps -o command= -p ${pid} || true`, { encoding: 'utf8' }).trim();
    } catch {
        return '';
    }
}

/**
 * The command a pid runs, as far as the platform can report it. Empty when it is gone, and on Windows
 * because its only cheap source (`tasklist`) does not print command lines.
 */
export function readProcessCommandLine(pid: number): string {
    return process.platform === 'win32' ? '' : posixCommandLine(pid);
}

/** Kills a pid and, on Windows, the children it spawned (`git` leaves `ssh`/`fetch` behind). */
export function killProcessTree(pid: number) {
    if (process.platform === 'win32') {
        try {
            execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        } catch {
            /* it exited between the check and the signal */
        }

        return;
    }

    try {
        process.kill(pid, 'SIGKILL');
    } catch {
        /* it exited between the check and the signal */
    }
}

/** The pid of the parent, used to leave a launcher's own process tree alone. Windows skips it. */
export function readParentPid(pid: number): number | undefined {
    if (process.platform === 'win32') {
        return undefined;
    }

    try {
        const parent = Number.parseInt(execSync(`ps -o ppid= -p ${pid} || true`, { encoding: 'utf8' }).trim(), 10);

        return Number.isInteger(parent) ? parent : undefined;
    } catch {
        return undefined;
    }
}
