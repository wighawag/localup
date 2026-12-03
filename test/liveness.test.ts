import {spawn} from 'node:child_process';
import {describe, expect, it} from 'vitest';
import {
	lockPidAlive,
	parseBootTime,
	parseLstart,
	parseProcStatStartTicks,
	processStart,
	START_SLACK_MS,
	systemLockPidAlive,
} from '../src/liveness.js';

const T = Date.UTC(2026, 11, 3, 16, 0, 0);
const AT = new Date(T).toISOString();

function probe(alive: boolean, start: {id: string; time: number} | undefined) {
	return {alive: () => alive, start: () => start};
}

const owner = (extra: {pidStart?: string; startedAt?: string} = {}) => ({
	pid: 10,
	startedAt: AT,
	...extra,
});

describe('lock pid liveness', () => {
	it('a dead pid is dead', () => {
		expect(lockPidAlive(owner(), probe(false, {id: 'a', time: T}))).toBe(false);
	});

	it('with pidStart, only the very same process keeps the lock, whatever the clock says', () => {
		const lock = owner({pidStart: 'boot:5'});
		expect(lockPidAlive(lock, probe(true, {id: 'boot:5', time: T + 9e6}))).toBe(
			true,
		);
		expect(lockPidAlive(lock, probe(true, {id: 'boot:6', time: T - 9e6}))).toBe(
			false,
		);
	});

	it('without pidStart (0.1.1): a live pid that started before the lock is the owner', () => {
		expect(
			lockPidAlive(owner(), probe(true, {id: 'x', time: T - 60_000})),
		).toBe(true);
	});

	it('without pidStart: a live pid that started after the lock is a reused pid', () => {
		expect(
			lockPidAlive(
				owner(),
				probe(true, {id: 'x', time: T + START_SLACK_MS + 1}),
			),
		).toBe(false);
		expect(
			lockPidAlive(owner(), probe(true, {id: 'x', time: T + START_SLACK_MS})),
		).toBe(true);
	});

	it('falls back to the pid alone without a start or a readable startedAt', () => {
		expect(lockPidAlive(owner({pidStart: 'a'}), probe(true, undefined))).toBe(
			true,
		);
		expect(
			lockPidAlive(
				owner({startedAt: 'garbage'}),
				probe(true, {id: 'x', time: T + 3_600_000}),
			),
		).toBe(true);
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

	it('has no start on Windows', () => {
		expect(processStart(process.pid, 'win32')).toBeUndefined();
	});

	it.skipIf(process.platform === 'win32')(
		'reads this process start from the system, the same on every read',
		() => {
			const started = processStart(process.pid);
			expect(started).toBeDefined();
			expect(processStart(process.pid)).toEqual(started);
			const uptime = process.uptime() * 1000;
			// Truncated boot time / seconds: within a few seconds of Node's own view.
			expect(Math.abs(Date.now() - uptime - started!.time)).toBeLessThan(5000);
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
				expect(systemLockPidAlive({pid, startedAt: old})).toBe(false);
				const now = new Date().toISOString();
				expect(systemLockPidAlive({pid, startedAt: now})).toBe(true);
				const own = processStart(pid)!.id;
				expect(systemLockPidAlive({pid, startedAt: old, pidStart: own})).toBe(
					true,
				);
				expect(
					systemLockPidAlive({pid, startedAt: now, pidStart: own + '0'}),
				).toBe(false);
			} finally {
				sleeper.kill('SIGKILL');
			}
		},
	);
});
