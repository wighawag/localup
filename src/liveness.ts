import {spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';

/**
 * How much later than a lock's `startedAt` its process may have started and still be the lock's
 * own, for a lock without `pidStart` (written by localup 0.1.1): a start time read from the system
 * is truncated (to the second for `ps`, and for Linux's boot time), so a little slack keeps the
 * lock's own process from looking younger than the lock.
 */
export const START_SLACK_MS = 2000;

/** When a process started: `id` identifies that one process, `time` is in ms since the epoch. */
export type ProcessStart = {id: string; time: number};

export type PidProbe = {
	/** True while a process with this pid exists. */
	alive: (pid: number) => boolean;
	/** When that process started, or undefined where it cannot be read. */
	start: (pid: number) => ProcessStart | undefined;
};

/** What a lock says about the process that holds it. */
export type LockOwner = {pid: number; startedAt: string; pidStart?: string};

/**
 * True when the process a lock names still runs: its pid is alive AND it is the same process (the
 * system may have given a dead owner's pid to an unrelated process). A lock that records its
 * owner's start identity (`pidStart`) must match it exactly; an older lock is matched on its
 * `startedAt`: the process may not have started after it. Where the start cannot be read (Windows,
 * a process we may not inspect), the pid alone decides.
 */
export function lockPidAlive(lock: LockOwner, probe: PidProbe): boolean {
	if (!probe.alive(lock.pid)) return false;
	const started = probe.start(lock.pid);
	if (started === undefined) return true;
	if (lock.pidStart !== undefined) return started.id === lock.pidStart;
	const since = Date.parse(lock.startedAt);
	if (Number.isNaN(since)) return true;
	return started.time <= since + START_SLACK_MS;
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

/** `ps -o lstart=` output (C locale, UTC, e.g. `Thu Dec  3 16:13:10 2026`) in ms since the epoch. */
export function parseLstart(text: string): number | undefined {
	const trimmed = text.trim().replace(/\s+/g, ' ');
	if (!/^\w{3} \w{3} \d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/.test(trimmed))
		return undefined;
	const t = Date.parse(`${trimmed} GMT`);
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

function readText(file: string): string | undefined {
	try {
		return readFileSync(file, 'utf8');
	} catch {
		return undefined;
	}
}

function linuxStart(pid: number): ProcessStart | undefined {
	const stat = readText(`/proc/${pid}/stat`);
	const procStat = readText('/proc/stat');
	if (stat === undefined || procStat === undefined) return undefined;
	const ticks = parseProcStatStartTicks(stat);
	const boot = parseBootTime(procStat);
	if (ticks === undefined || boot === undefined) return undefined;
	// The ticks since boot never change for a process; the boot id tells two boots apart. (The
	// time is derived from btime, which follows the wall clock: never compared exactly.)
	const bootId = readText('/proc/sys/kernel/random/boot_id')?.trim() ?? '';
	return {
		id: `${bootId}:${ticks}`,
		time: boot * 1000 + (ticks / clockTicksPerSecond()) * 1000,
	};
}

function psStart(pid: number): ProcessStart | undefined {
	const result = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
		encoding: 'utf8',
		timeout: 5000,
		// C locale and UTC: the same text for one process whoever reads it.
		env: {...process.env, LC_ALL: 'C', TZ: 'UTC'},
		stdio: ['ignore', 'pipe', 'ignore'],
	});
	if (result.error || result.status !== 0 || typeof result.stdout !== 'string')
		return undefined;
	const time = parseLstart(result.stdout);
	return time === undefined ? undefined : {id: String(time), time};
}

/**
 * When process `pid` started: from `/proc` on Linux, from `ps -o lstart=` on macOS and the BSDs;
 * undefined on Windows or when it cannot be read.
 */
export function processStart(
	pid: number,
	platform: NodeJS.Platform = process.platform,
): ProcessStart | undefined {
	if (platform === 'win32') return undefined;
	if (platform === 'linux') return linuxStart(pid);
	return psStart(pid);
}

/** {@link lockPidAlive} against the real system. */
export function systemLockPidAlive(lock: LockOwner): boolean {
	return lockPidAlive(lock, {alive: pidExists, start: (p) => processStart(p)});
}
