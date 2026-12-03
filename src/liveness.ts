import {spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';

/**
 * How much later than a lock's `startedAt` its process may have started and still be the lock's
 * own: a start time read from the system is truncated (to the second for `ps`, and for Linux's
 * boot time), so a little slack keeps the lock's own process from looking younger than the lock.
 */
export const START_SLACK_MS = 2000;

export type PidProbe = {
	/** True while a process with this pid exists. */
	alive: (pid: number) => boolean;
	/** When that process started (ms since the epoch), or undefined where it cannot be read. */
	startTime: (pid: number) => number | undefined;
};

/**
 * True when the process a lock names still runs: its pid is alive AND that process did not start
 * after the lock was taken (else the pid was reused by an unrelated process, and the lock is dead).
 * Where the start time cannot be read (Windows, a process we may not inspect), the pid alone decides.
 */
export function lockPidAlive(
	pid: number,
	startedAt: string,
	probe: PidProbe,
): boolean {
	if (!probe.alive(pid)) return false;
	const since = Date.parse(startedAt);
	if (Number.isNaN(since)) return true;
	const started = probe.startTime(pid);
	if (started === undefined) return true;
	return started <= since + START_SLACK_MS;
}

/** True while a process with this pid exists (one we may not signal included). */
export function pidExists(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === 'EPERM';
	}
}

/** Field 22 of `/proc/<pid>/stat`: the start time in clock ticks since boot. */
export function parseProcStatStartTicks(stat: string): number | undefined {
	// The command name (field 2) is in parentheses and may itself hold spaces and parentheses:
	// the fields after the LAST `)` start at field 3.
	const end = stat.lastIndexOf(')');
	if (end < 0) return undefined;
	const fields = stat
		.slice(end + 1)
		.trim()
		.split(/\s+/);
	const ticks = Number(fields[22 - 3]);
	return Number.isFinite(ticks) ? ticks : undefined;
}

/** The `btime` line of `/proc/stat`: the boot time in seconds since the epoch. */
export function parseBootTime(procStat: string): number | undefined {
	const m = /^btime\s+(\d+)\s*$/m.exec(procStat);
	return m ? Number(m[1]) : undefined;
}

/** `ps -o lstart=` output (C locale, e.g. `Thu Dec  3 16:13:10 2026`, local time) in ms since the epoch. */
export function parseLstart(text: string): number | undefined {
	const trimmed = text.trim().replace(/\s+/g, ' ');
	if (!/^\w{3} \w{3} \d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/.test(trimmed))
		return undefined;
	const t = Date.parse(trimmed);
	return Number.isNaN(t) ? undefined : t;
}

let clockTicks: number | undefined;

/** Clock ticks per second (`getconf CLK_TCK`, read once; 100 where it cannot be read). */
function clockTicksPerSecond(): number {
	if (clockTicks === undefined) {
		const result = spawnSync('getconf', ['CLK_TCK'], {
			encoding: 'utf8',
			timeout: 5000,
			stdio: ['ignore', 'pipe', 'ignore'],
		});
		const n = Number(result.stdout?.trim());
		clockTicks = !result.error && Number.isInteger(n) && n > 0 ? n : 100;
	}
	return clockTicks;
}

function linuxStartTime(pid: number): number | undefined {
	try {
		const ticks = parseProcStatStartTicks(
			readFileSync(`/proc/${pid}/stat`, 'utf8'),
		);
		const boot = parseBootTime(readFileSync('/proc/stat', 'utf8'));
		if (ticks === undefined || boot === undefined) return undefined;
		return boot * 1000 + (ticks / clockTicksPerSecond()) * 1000;
	} catch {
		return undefined;
	}
}

function psStartTime(pid: number): number | undefined {
	const result = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
		encoding: 'utf8',
		timeout: 5000,
		env: {...process.env, LC_ALL: 'C'},
		stdio: ['ignore', 'pipe', 'ignore'],
	});
	if (result.error || result.status !== 0 || typeof result.stdout !== 'string')
		return undefined;
	return parseLstart(result.stdout);
}

/**
 * When process `pid` started (ms since the epoch): from `/proc` on Linux, from `ps -o lstart=`
 * on macOS and the BSDs; undefined on Windows or when it cannot be read.
 */
export function processStartTime(
	pid: number,
	platform: NodeJS.Platform = process.platform,
): number | undefined {
	if (platform === 'win32') return undefined;
	if (platform === 'linux') return linuxStartTime(pid);
	return psStartTime(pid);
}

/** {@link lockPidAlive} against the real system. */
export function systemLockPidAlive(pid: number, startedAt: string): boolean {
	return lockPidAlive(pid, startedAt, {
		alive: pidExists,
		startTime: (p) => processStartTime(p),
	});
}
