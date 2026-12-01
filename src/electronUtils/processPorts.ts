import { execFileSync, execSync } from 'node:child_process';

/**
 * The port and process helpers the dev tooling needs on every platform. `lsof`/`ps` do not exist on
 * Windows and `netstat` localises its state column, so Windows goes through PowerShell and
 * `taskkill`.
 */

function parsePids(output: string): number[] {
    return output
        .split(/\r?\n/)
        .map((value) => Number.parseInt(value.trim(), 10))
        .filter((pid) => Number.isInteger(pid) && pid > 0);
}

function windowsListeningPids(port: number): number[] {
    try {
        const output = execFileSync(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-Command', `(Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue).OwningProcess`],
            { encoding: 'utf8', windowsHide: true }
        );

        return parsePids(output);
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

function windowsCommandLine(pid: number): string {
    try {
        return execFileSync(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue).CommandLine`],
            {
                encoding: 'utf8',
                windowsHide: true,
            }
        ).trim();
    } catch {
        return '';
    }
}

function posixCommandLine(pid: number): string {
    try {
        return execSync(`ps -o command= -p ${pid} || true`, { encoding: 'utf8' }).trim();
    } catch {
        return '';
    }
}

/** The command a pid runs, as far as the platform can report it. Empty when it is gone. */
export function readProcessCommandLine(pid: number): string {
    return process.platform === 'win32' ? windowsCommandLine(pid) : posixCommandLine(pid);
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

/** The pid of the parent, used to leave a launcher's own process tree alone. */
export function readParentPid(pid: number): number | undefined {
    if (process.platform === 'win32') {
        try {
            const output = execFileSync(
                'powershell.exe',
                ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue).ParentProcessId`],
                {
                    encoding: 'utf8',
                    windowsHide: true,
                }
            ).trim();
            const parent = Number.parseInt(output, 10);

            return Number.isInteger(parent) ? parent : undefined;
        } catch {
            return undefined;
        }
    }

    try {
        const parent = Number.parseInt(execSync(`ps -o ppid= -p ${pid} || true`, { encoding: 'utf8' }).trim(), 10);

        return Number.isInteger(parent) ? parent : undefined;
    } catch {
        return undefined;
    }
}
