import {spawn} from 'node:child_process';
import {describe, expect, it} from 'vitest';
import {
	lockPidAlive,
	parseBootTime,
	parseLstart,
	parseProcStatStartTicks,
	processStartTime,
	START_SLACK_MS,
	systemLockPidAlive,
} from '../src/liveness.js';

const T = Date.UTC(2026, 11, 3, 16, 0, 0);
const AT = new Date(T).toISOString();

function probe(alive: boolean, startTime: number | undefined) {
	return {alive: () => alive, startTime: () => startTime};
}

describe('lock pid liveness', () => {
	it('a dead pid is dead', () => {
		expect(lockPidAlive(10, AT, probe(false, T - 1000))).toBe(false);
	});

	it('a live pid that started before the lock is the lock owner', () => {
		expect(lockPidAlive(10, AT, probe(true, T - 60_000))).toBe(true);
	});

	it('a live pid that started after the lock is a reused pid: the lock is dead', () => {
		expect(lockPidAlive(10, AT, probe(true, T + START_SLACK_MS + 1))).toBe(
			false,
		);
	});

	it('allows a little slack for a truncated start time', () => {
		expect(lockPidAlive(10, AT, probe(true, T + START_SLACK_MS))).toBe(true);
	});

	it('falls back to the pid alone without a start time or a readable startedAt', () => {
		expect(lockPidAlive(10, AT, probe(true, undefined))).toBe(true);
		expect(lockPidAlive(10, 'garbage', probe(true, T + 3_600_000))).toBe(true);
	});

	it('reads the start ticks after the last parenthesis of /proc/<pid>/stat', () => {
		const rest = Array.from({length: 50}, (_, i) => String(i + 3));
		rest[22 - 3] = '123456';
		expect(
			parseProcStatStartTicks(`42 (we) ird (name)) ${rest.join(' ')}\n`),
		).toBe(123456);
		expect(parseProcStatStartTicks('garbage')).toBeUndefined();
	});

	it('reads btime from /proc/stat', () => {
		expect(parseBootTime('cpu 1 2 3\nbtime 1764770000\nprocesses 9\n')).toBe(
			1764770000,
		);
		expect(parseBootTime('cpu 1 2 3\n')).toBeUndefined();
	});

	it('reads ps lstart output', () => {
		expect(parseLstart('Thu Dec  3 16:13:10 2026\n')).toBe(
			new Date(2026, 11, 3, 16, 13, 10).getTime(),
		);
		expect(parseLstart('')).toBeUndefined();
		expect(parseLstart('STARTED\n')).toBeUndefined();
	});

	it('has no start time on Windows', () => {
		expect(processStartTime(process.pid, 'win32')).toBeUndefined();
	});

	it.skipIf(process.platform === 'win32')(
		'reads this process start time from the system',
		() => {
			const started = processStartTime(process.pid);
			expect(started).toBeDefined();
			const uptime = process.uptime() * 1000;
			// Truncated boot time / seconds: within a couple of seconds of Node's own view.
			expect(Math.abs(Date.now() - uptime - started!)).toBeLessThan(3000);
		},
	);

	it.skipIf(process.platform === 'win32')(
		'a live process started after the lock does not keep it',
		async () => {
			const sleeper = spawn(
				process.execPath,
				['-e', 'setTimeout(() => {}, 20000)'],
				{stdio: 'ignore'},
			);
			try {
				const pid = sleeper.pid!;
				const old = new Date(Date.now() - 3_600_000).toISOString();
				expect(systemLockPidAlive(pid, old)).toBe(false);
				expect(systemLockPidAlive(pid, new Date().toISOString())).toBe(true);
			} finally {
				sleeper.kill('SIGKILL');
			}
		},
	);
});
