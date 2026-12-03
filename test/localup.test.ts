import {
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {describe, expect, it} from 'vitest';
import {
	clean,
	env,
	findRoot,
	reset,
	run,
	start,
	status,
	stop,
} from '../src/localup.js';
import {parseVarsEnv} from '../src/envfile.js';
import {hashedBase} from '../src/ports.js';
import {fakeDeps, makeRepo} from './helpers.js';

const PRESET_LIKE = {
	generation: {command: ['dummy-gen'], reuseIfExists: 'node-state.json'},
	modes: {persistent: {env: {DEV_NODE: 'other'}}},
};

function envFile(root: string): Record<string, string> {
	const entries = parseVarsEnv(
		readFileSync(path.join(root, '.localup', 'env'), 'utf8'),
		'env',
	);
	return Object.fromEntries(entries.map((e) => [e.name, e.value]));
}

function generations(root: string): string[] {
	const dir = path.join(root, '.localup', 'state');
	return existsSync(dir) ? readdirSync(dir).sort() : [];
}

const ALLOCATED = [
	'PORT_RPC',
	'PORT_NODE',
	'PORT_FAUCET',
	'DEV_SESSION',
	'STATE_DIR',
	'ENV_EXTRA_FILES',
	'LOCALUP_MODE',
	'ID',
	'DEV_NODE',
];

describe('the checkout root', () => {
	it('is found from a subfolder', () => {
		const root = makeRepo();
		const sub = path.join(root, 'contracts', 'src');
		mkdirSync(sub, {recursive: true});
		expect(findRoot(sub)).toBe(root);
	});

	it('is the real path, so a checkout reached through a symlink keeps its hash', () => {
		const root = makeRepo();
		const link = path.join(path.dirname(root), 'link');
		symlinkSync(root, link, process.platform === 'win32' ? 'junction' : 'dir');
		expect(findRoot(link)).toBe(root);
	});

	it('is not searched above the repository root', () => {
		const root = makeRepo({ports: null});
		expect(() => findRoot(root)).toThrow(
			/has not adopted the dev\/ports\.env convention/,
		);
	});
});

describe('localup start', () => {
	it('refuses a repository without dev/ports.env', async () => {
		const root = makeRepo({ports: null});
		const {deps, rec} = fakeDeps(root);
		await expect(start({}, deps)).rejects.toThrow(/dev\/ports\.env/);
		expect(rec.runs).toEqual([]);
	});

	it('refuses an invalid dev/ports.env or dev/localup.json before doing anything', async () => {
		const bad = makeRepo({ports: 'PORT_RPC="8545"\n'});
		await expect(start({}, fakeDeps(bad).deps)).rejects.toThrow(/no quotes/);
		const badConfig = makeRepo({
			config: {modes: {fresh: {env: {PORT_RPC: '1'}}}},
		});
		await expect(start({}, fakeDeps(badConfig).deps)).rejects.toThrow(
			/port name/,
		);
		const badJson = makeRepo({config: '{nope'});
		await expect(start({}, fakeDeps(badJson).deps)).rejects.toThrow(
			/invalid JSON/,
		);
		expect(existsSync(path.join(bad, '.localup', 'env'))).toBe(false);
	});

	it('writes .localup/env (ports, DEV_SESSION, STATE_DIR) and runs pnpm start with the environment unchanged', async () => {
		const root = makeRepo({name: 'my-project', folder: 'main'});
		const processEnv = {PATH: '/bin', HOME: '/home/me'};
		const {deps, rec} = fakeDeps(root, {env: processEnv});
		expect(await start({}, deps)).toBe(0);

		const values = envFile(root);
		const base = hashedBase(root, 3, {min: 20000, max: 39999});
		expect(values.PORT_RPC).toBe(String(base));
		expect(values.PORT_NODE).toBe(String(base + 1));
		expect(values.PORT_FAUCET).toBe(String(base + 2));
		expect(values.DEV_SESSION).toMatch(/^my-project-main-[0-9a-f]{4}$/);
		expect(path.isAbsolute(values.STATE_DIR)).toBe(true);
		expect(path.dirname(values.STATE_DIR)).toBe(
			path.join(root, '.localup', 'state'),
		);
		expect(Object.keys(values)).toEqual([
			'PORT_RPC',
			'PORT_NODE',
			'PORT_FAUCET',
			'DEV_SESSION',
			'STATE_DIR',
		]);

		expect(rec.runs).toHaveLength(1);
		expect(rec.runs[0].argv).toEqual(['pnpm', 'start']);
		expect(rec.runs[0].cwd).toBe(root);
		expect(rec.runs[0].env).toEqual(processEnv);
		expect(deps.env).toEqual({PATH: '/bin', HOME: '/home/me'});

		expect(
			readFileSync(path.join(root, '.localup', '.gitignore'), 'utf8'),
		).toBe('*\n');
		expect(
			readFileSync(path.join(root, '.localup', 'mode'), 'utf8').trim(),
		).toBe('fresh');
		expect(
			JSON.parse(
				readFileSync(path.join(root, '.localup', 'ports.json'), 'utf8'),
			).base,
		).toBe(base);
	});

	it('takes the lock while starting and releases it when the session is gone after pnpm start', async () => {
		const root = makeRepo();
		let lockDuringRun: unknown;
		const {deps} = fakeDeps(root, {
			onRun: () => {
				lockDuringRun = JSON.parse(
					readFileSync(path.join(root, '.localup', 'lock.json'), 'utf8'),
				);
			},
		});
		await start({}, deps);
		expect(lockDuringRun).toMatchObject({mode: 'fresh', pid: 4242});
		expect((lockDuringRun as {generation: string}).generation).toBe(
			generations(root)[0],
		);
		expect(Object.keys((lockDuringRun as {ports: object}).ports)).toEqual([
			'PORT_RPC',
			'PORT_NODE',
			'PORT_FAUCET',
		]);
		expect(existsSync(path.join(root, '.localup', 'lock.json'))).toBe(false);
	});

	it('keeps the lock while the session lives (detached), and the next start only attaches', async () => {
		const root = makeRepo();
		const first = fakeDeps(root);
		await start({}, first.deps);
		const session = envFile(root).DEV_SESSION;
		// Simulate a detached, still-running session.
		const live = new Set([session]);
		const again = fakeDeps(root, {liveSessions: live});
		writeFileSync(
			path.join(root, '.localup', 'lock.json'),
			JSON.stringify({
				session,
				mode: 'fresh',
				ports: {},
				generation: generations(root)[0],
				pid: 1,
				startedAt: '',
			}),
		);
		const before = readFileSync(path.join(root, '.localup', 'env'), 'utf8');
		expect(await start({}, again.deps)).toBe(0);
		expect(again.rec.runs.map((r) => r.argv)).toEqual([['pnpm', 'start']]);
		expect(again.rec.out.join('\n')).toMatch(/attaching/);
		expect(again.rec.probed).toEqual([]);
		expect(generations(root)).toHaveLength(1);
		expect(readFileSync(path.join(root, '.localup', 'env'), 'utf8')).toBe(
			before,
		);

		await expect(start({mode: 'persistent'}, again.deps)).rejects.toThrow(
			/running in fresh mode/,
		);
	});

	it('attaches when the lock is kept live by its pid only, and warns about stray values there too', async () => {
		const root = makeRepo();
		await start({}, fakeDeps(root).deps);
		const values = envFile(root);
		writeFileSync(
			path.join(root, '.localup', 'lock.json'),
			JSON.stringify({
				session: values.DEV_SESSION,
				mode: 'fresh',
				ports: {},
				generation: generations(root)[0],
				pid: 777,
				startedAt: '',
			}),
		);
		const {deps, rec} = fakeDeps(root, {
			livePids: new Set([777]),
			env: {PORT_RPC: '8545'},
		});
		expect(await start({}, deps)).toBe(0);
		expect(rec.out.join('\n')).toMatch(/attaching/);
		expect(rec.err.join('\n')).toMatch(/PORT_RPC is set/);
		expect(generations(root)).toHaveLength(1);
	});

	it('refuses to attach while another start is still preparing the checkout', async () => {
		const root = makeRepo();
		mkdirSync(path.join(root, '.localup'));
		writeFileSync(
			path.join(root, '.localup', 'lock.json'),
			JSON.stringify({
				session: 's',
				mode: 'fresh',
				ports: {},
				generation: '',
				pid: 777,
				startedAt: '',
			}),
		);
		const {deps, rec} = fakeDeps(root, {livePids: new Set([777])});
		await expect(start({}, deps)).rejects.toThrow(
			/another `localup start` \(pid 777\) is preparing/,
		);
		expect(rec.runs).toEqual([]);
	});

	it('takes over a dead lock', async () => {
		const root = makeRepo();
		mkdirSync(path.join(root, '.localup'));
		writeFileSync(
			path.join(root, '.localup', 'lock.json'),
			JSON.stringify({
				session: 'gone',
				mode: 'fresh',
				ports: {},
				generation: 'x',
				pid: 99999,
				startedAt: '',
			}),
		);
		const {deps, rec} = fakeDeps(root);
		await start({}, deps);
		expect(rec.out.join('\n')).not.toMatch(/attaching/);
		expect(generations(root)).toHaveLength(1);
	});

	it('records when its own process started in the lock', async () => {
		const root = makeRepo();
		let lockDuringRun: unknown;
		const {deps} = fakeDeps(root, {
			pidStarts: new Map([[4242, {id: 'boot:1234', time: 0}]]),
			onRun: () => {
				lockDuringRun = JSON.parse(
					readFileSync(path.join(root, '.localup', 'lock.json'), 'utf8'),
				);
			},
		});
		await start({}, deps);
		expect(lockDuringRun).toMatchObject({pid: 4242, pidStart: 'boot:1234'});
	});

	it('takes over a lock whose pid now belongs to another process; attaches while it is the same one', async () => {
		const root = makeRepo();
		mkdirSync(path.join(root, '.localup'));
		const lockFile = path.join(root, '.localup', 'lock.json');
		const lock = {
			session: 'gone',
			mode: 'fresh',
			ports: {},
			generation: 'x',
			pid: 777,
			startedAt: '2026-12-01T08:00:00.000Z',
			pidStart: 'boot:100',
		};
		writeFileSync(lockFile, JSON.stringify(lock));
		// pid 777 is alive, but it is another process than the one the lock recorded, though it
		// started before startedAt: the identity decides, not the clock.
		const reused = fakeDeps(root, {
			livePids: new Set([777]),
			pidStarts: new Map([
				[777, {id: 'boot:99', time: Date.UTC(2026, 11, 1, 7, 0, 0)}],
			]),
		});
		expect(status(reused.deps)).toBe(0);
		expect(reused.rec.out.join('\n')).toMatch(/lock: pid 777 .*stale/);
		await start({}, reused.deps);
		expect(reused.rec.out.join('\n')).not.toMatch(/attaching/);
		expect(generations(root)).toHaveLength(1);

		// The recorded process, though the wall clock now puts its start after startedAt (a clock
		// step): the identity decides, so start attaches.
		writeFileSync(
			lockFile,
			JSON.stringify({...lock, generation: generations(root)[0]}),
		);
		const own = fakeDeps(root, {
			livePids: new Set([777]),
			pidStarts: new Map([
				[777, {id: 'boot:100', time: Date.UTC(2026, 11, 1, 9, 0, 0)}],
			]),
		});
		await start({}, own.deps);
		expect(own.rec.out.join('\n')).toMatch(/attaching/);
	});

	it('matches a lock without pidStart (localup 0.1.1) on its startedAt', async () => {
		const root = makeRepo();
		mkdirSync(path.join(root, '.localup'));
		const lockFile = path.join(root, '.localup', 'lock.json');
		const lock = {
			session: 'gone',
			mode: 'fresh',
			ports: {},
			generation: 'x',
			pid: 777,
			startedAt: '2026-12-01T08:00:00.000Z',
		};
		writeFileSync(lockFile, JSON.stringify(lock));
		// pid 777 is alive, but its process started an hour after the lock was taken.
		const reused = fakeDeps(root, {
			livePids: new Set([777]),
			pidStarts: new Map([
				[777, {id: 'b:1', time: Date.UTC(2026, 11, 1, 9, 0, 0)}],
			]),
		});
		await start({}, reused.deps);
		expect(reused.rec.out.join('\n')).not.toMatch(/attaching/);

		writeFileSync(
			lockFile,
			JSON.stringify({...lock, generation: generations(root)[0]}),
		);
		const own = fakeDeps(root, {
			livePids: new Set([777]),
			pidStarts: new Map([
				[777, {id: 'b:1', time: Date.UTC(2026, 11, 1, 7, 59, 0)}],
			]),
		});
		await start({}, own.deps);
		expect(own.rec.out.join('\n')).toMatch(/attaching/);
	});

	it('reuses the stored ports while free and moves them when one is taken', async () => {
		const root = makeRepo();
		await start({}, fakeDeps(root).deps);
		const base = Number(envFile(root).PORT_RPC);
		await start({}, fakeDeps(root).deps);
		expect(Number(envFile(root).PORT_RPC)).toBe(base);

		const {deps, rec} = fakeDeps(root, {taken: new Set([base + 1])});
		await start({}, deps);
		expect(Number(envFile(root).PORT_RPC)).toBe(base + 2);
		expect(rec.out.join('\n')).toMatch(
			new RegExp(`ports moved from ${base} to ${base + 2}`),
		);
	});

	it('probes only the injected range', async () => {
		const root = makeRepo();
		const {deps, rec} = fakeDeps(root, {range: {min: 8620, max: 8629}});
		await start({}, deps);
		expect(rec.probed.every((p) => p >= 8620 && p <= 8629)).toBe(true);
		expect(Number(envFile(root).PORT_RPC)).toBeGreaterThanOrEqual(8620);
	});

	it('refuses a checkout path that a dotenv file cannot hold', async () => {
		const root = makeRepo({folder: 'we#ird'});
		await expect(start({}, fakeDeps(root).deps)).rejects.toThrow(
			/cannot be written as STATE_DIR/,
		);
	});
});

describe('generations', () => {
	it('--fresh creates a new generation on every start', async () => {
		const root = makeRepo();
		await start({mode: 'fresh'}, fakeDeps(root).deps);
		const firstDir = envFile(root).STATE_DIR;
		await start(
			{mode: 'fresh'},
			fakeDeps(root, {startTime: Date.UTC(2026, 11, 1, 9)}).deps,
		);
		expect(generations(root)).toEqual(['20261201T083557Z', '20261201T090000Z']);
		expect(envFile(root).STATE_DIR).not.toBe(firstDir);
		expect(
			readFileSync(path.join(envFile(root).STATE_DIR, 'mode'), 'utf8').trim(),
		).toBe('fresh');
	});

	it('suffixes a same-second generation name', async () => {
		const root = makeRepo();
		await start({}, fakeDeps(root).deps);
		await start({}, fakeDeps(root).deps);
		expect(generations(root)).toEqual([
			'20261201T083557Z',
			'20261201T083557Z-2',
		]);
	});

	it('runs the generation command once per generation, with STATE_DIR and LOCALUP_MODE given to it only', async () => {
		const root = makeRepo({config: PRESET_LIKE});
		const processEnv = {PATH: '/bin'};
		const {deps, rec} = fakeDeps(root, {env: processEnv});
		await start({mode: 'fresh'}, deps);
		expect(rec.captures).toHaveLength(1);
		const gen = rec.captures[0];
		expect(gen.argv).toEqual(['dummy-gen']);
		expect(gen.cwd).toBe(root);
		expect(gen.env.STATE_DIR).toBe(envFile(root).STATE_DIR);
		expect(gen.env.LOCALUP_MODE).toBe('fresh');
		expect(processEnv).toEqual({PATH: '/bin'});
		expect(rec.runs[0].env).toEqual({PATH: '/bin'});

		const values = envFile(root);
		expect(values.ID).toBe('1');
		expect(values.LOCALUP_MODE).toBeUndefined();
		expect(
			readFileSync(path.join(values.STATE_DIR, 'generation.env'), 'utf8'),
		).toBe('ID=1\n');
	});

	it('puts the checkout node_modules/.bin in front of PATH for the generation command', async () => {
		const root = makeRepo({config: PRESET_LIKE});
		mkdirSync(path.join(root, 'node_modules', '.bin'), {recursive: true});
		const {deps, rec} = fakeDeps(root, {env: {PATH: '/bin'}});
		await start({}, deps);
		expect(rec.captures[0].env.PATH).toBe(
			[path.join(root, 'node_modules', '.bin'), '/bin'].join(path.delimiter),
		);
	});

	it('--persistent reuses the last persistent generation when its reuse file exists', async () => {
		const root = makeRepo({config: PRESET_LIKE});
		const first = fakeDeps(root);
		await start({mode: 'persistent'}, first.deps);
		const dir = envFile(root).STATE_DIR;
		writeFileSync(path.join(dir, 'node-state.json'), '{}');

		const second = fakeDeps(root, {startTime: Date.UTC(2026, 11, 2)});
		await start({mode: 'persistent'}, second.deps);
		expect(second.rec.captures).toHaveLength(0);
		expect(envFile(root).STATE_DIR).toBe(dir);
		expect(envFile(root).ID).toBe('1');
		expect(generations(root)).toHaveLength(1);
	});

	it('--persistent creates a new generation when the reuse file is missing', async () => {
		const root = makeRepo({config: PRESET_LIKE});
		await start({mode: 'persistent'}, fakeDeps(root).deps);
		const dir = envFile(root).STATE_DIR;
		const {deps, rec} = fakeDeps(root, {startTime: Date.UTC(2026, 11, 2)});
		await start({mode: 'persistent'}, deps);
		expect(envFile(root).STATE_DIR).not.toBe(dir);
		expect(rec.captures).toHaveLength(1);
		expect(rec.out.join('\n')).toMatch(/has no node-state\.json/);
	});

	it('--persistent without reuseIfExists reuses the generation as long as it exists', async () => {
		const root = makeRepo({config: {generation: {command: ['g']}}});
		await start({mode: 'persistent'}, fakeDeps(root).deps);
		const dir = envFile(root).STATE_DIR;
		await start(
			{mode: 'persistent'},
			fakeDeps(root, {startTime: Date.UTC(2026, 11, 3)}).deps,
		);
		expect(envFile(root).STATE_DIR).toBe(dir);
	});

	it('returns to the same persistent generation after a --fresh interlude', async () => {
		const root = makeRepo({config: PRESET_LIKE});
		await start({mode: 'persistent'}, fakeDeps(root).deps);
		const persistentDir = envFile(root).STATE_DIR;
		writeFileSync(path.join(persistentDir, 'node-state.json'), '{}');
		await start(
			{mode: 'fresh'},
			fakeDeps(root, {startTime: Date.UTC(2026, 11, 2)}).deps,
		);
		expect(envFile(root).STATE_DIR).not.toBe(persistentDir);
		await start(
			{mode: 'persistent'},
			fakeDeps(root, {startTime: Date.UTC(2026, 11, 3)}).deps,
		);
		expect(envFile(root).STATE_DIR).toBe(persistentDir);
		expect(envFile(root).ID).toBe('1');
	});

	it('remembers the mode in .localup/mode; the default is fresh', async () => {
		const root = makeRepo({config: {generation: {command: ['g']}}});
		await start({}, fakeDeps(root).deps);
		expect(
			readFileSync(path.join(root, '.localup', 'mode'), 'utf8').trim(),
		).toBe('fresh');
		await start(
			{mode: 'persistent'},
			fakeDeps(root, {startTime: Date.UTC(2026, 11, 2)}).deps,
		);
		const dir = envFile(root).STATE_DIR;
		await start({}, fakeDeps(root, {startTime: Date.UTC(2026, 11, 3)}).deps);
		expect(
			readFileSync(path.join(root, '.localup', 'mode'), 'utf8').trim(),
		).toBe('persistent');
		expect(envFile(root).STATE_DIR).toBe(dir);
	});

	it.each([
		[
			'a failing command',
			() => ({code: 3, stdout: 'ID=1\n'}),
			/exited with code 3/,
		],
		['a malformed line', () => ({code: 0, stdout: 'ID="1"\n'}), /no quotes/],
		['a port name', () => ({code: 0, stdout: 'PORT_RPC=1\n'}), /port name/],
		[
			'a core name',
			() => ({code: 0, stdout: 'STATE_DIR=/x\n'}),
			/set by localup itself/,
		],
		[
			'a mode variable',
			() => ({code: 0, stdout: 'DEV_NODE=x\n'}),
			/also a mode variable/,
		],
		[
			'LOCALUP_MODE',
			() => ({code: 0, stdout: 'LOCALUP_MODE=x\n'}),
			/is reserved/,
		],
		[
			'ENV_EXTRA_FILES',
			() => ({code: 0, stdout: 'ENV_EXTRA_FILES=x\n'}),
			/is reserved/,
		],
		[
			'LDENV_EXTRA_FILES',
			() => ({code: 0, stdout: 'LDENV_EXTRA_FILES=x\n'}),
			/is reserved/,
		],
	])(
		'%s aborts start and leaves no generation directory',
		async (_label, generate, error) => {
			const root = makeRepo({config: PRESET_LIKE});
			const {deps, rec} = fakeDeps(root, {generate});
			await expect(start({mode: 'persistent'}, deps)).rejects.toThrow(error);
			expect(generations(root)).toEqual([]);
			expect(existsSync(path.join(root, '.localup', 'env'))).toBe(false);
			expect(existsSync(path.join(root, '.localup', 'lock.json'))).toBe(false);
			expect(rec.runs).toEqual([]);
		},
	);

	it('ignores an incomplete generation (no mode file) for reuse', async () => {
		const root = makeRepo({config: {generation: {command: ['g']}}});
		await start({mode: 'persistent'}, fakeDeps(root).deps);
		mkdirSync(path.join(root, '.localup', 'state', '20991231T000000Z'));
		const {rec} = await (async () => {
			const f = fakeDeps(root, {startTime: Date.UTC(2026, 11, 2)});
			await start({mode: 'persistent'}, f.deps);
			return f;
		})();
		expect(rec.captures).toHaveLength(0);
		expect(path.basename(envFile(root).STATE_DIR)).toBe('20261201T083557Z');
	});
});

describe('the env file per mode', () => {
	it('carries the mode variables of the current mode only', async () => {
		const root = makeRepo({config: PRESET_LIKE});
		await start({mode: 'persistent'}, fakeDeps(root).deps);
		expect(envFile(root).DEV_NODE).toBe('other');
		await start(
			{mode: 'fresh'},
			fakeDeps(root, {startTime: Date.UTC(2026, 11, 2)}).deps,
		);
		expect(envFile(root).DEV_NODE).toBeUndefined();
		expect(Object.keys(envFile(root))).toEqual([
			'PORT_RPC',
			'PORT_NODE',
			'PORT_FAUCET',
			'DEV_SESSION',
			'STATE_DIR',
			'ID',
		]);
	});

	it('orders ports, DEV_SESSION, STATE_DIR, mode variables, generation variables', async () => {
		const root = makeRepo({config: PRESET_LIKE});
		await start({mode: 'persistent'}, fakeDeps(root).deps);
		expect(Object.keys(envFile(root))).toEqual([
			'PORT_RPC',
			'PORT_NODE',
			'PORT_FAUCET',
			'DEV_SESSION',
			'STATE_DIR',
			'DEV_NODE',
			'ID',
		]);
	});
});

describe('stray process values', () => {
	it('warns for a declared name set to another value, set but empty, but not set to the same value', async () => {
		const root = makeRepo({config: PRESET_LIKE});
		await start({}, fakeDeps(root).deps);
		const values = envFile(root);
		const {deps, rec} = fakeDeps(root, {
			env: {
				PORT_RPC: '8545',
				PORT_NODE: '',
				PORT_FAUCET: values.PORT_FAUCET,
				UNRELATED: 'x',
			},
		});
		expect(status(deps)).toBe(0);
		const text = rec.err.join('\n');
		expect(text).toMatch(
			new RegExp(
				`PORT_RPC is set in this process environment to "8545" while \\.localup/env has "${values.PORT_RPC}"`,
			),
		);
		expect(text).toMatch(/PORT_NODE is set in this process environment to ""/);
		expect(text).not.toMatch(/PORT_FAUCET/);
		expect(text).not.toMatch(/UNRELATED/);
	});

	it('start warns too, including for generation and session names, and does not unset them', async () => {
		const root = makeRepo({config: PRESET_LIKE});
		const strayEnv = {ID: 'stale', DEV_SESSION: 'other-project-main-0000'};
		const {deps, rec} = fakeDeps(root, {env: strayEnv});
		await start({}, deps);
		const text = rec.err.join('\n');
		expect(text).toMatch(/ID is set/);
		expect(text).toMatch(/DEV_SESSION is set/);
		expect(rec.runs[0].env).toEqual(strayEnv);
	});
});

describe('a command that dies of a signal', () => {
	it('start (as a child) releases the lock and reports the signal, so localup dies of it too', async () => {
		const root = makeRepo();
		const {deps} = fakeDeps(root, {
			onRun: () => ({code: 1, signal: 'SIGINT'}),
		});
		expect(await start({}, deps)).toBe('SIGINT');
		expect(existsSync(path.join(root, '.localup', 'lock.json'))).toBe(false);
	});

	it('run reports the signal its command died of', async () => {
		const root = makeRepo();
		await start({}, fakeDeps(root).deps);
		const {deps} = fakeDeps(root, {
			onRun: () => ({code: 1, signal: 'SIGTERM'}),
		});
		expect(await run(['x'], deps)).toBe('SIGTERM');
	});
});

describe('localup stop', () => {
	it('runs pnpm stop and releases the lock', async () => {
		const root = makeRepo();
		await start({}, fakeDeps(root).deps);
		writeFileSync(
			path.join(root, '.localup', 'lock.json'),
			JSON.stringify({
				session: envFile(root).DEV_SESSION,
				mode: 'fresh',
				ports: {},
				generation: '',
				pid: 1,
				startedAt: '',
			}),
		);
		const {deps, rec} = fakeDeps(root);
		expect(await stop(deps)).toBe(0);
		expect(rec.runs.map((r) => r.argv)).toEqual([['pnpm', 'stop']]);
		expect(rec.runs[0].env).toEqual(deps.env);
		expect(existsSync(path.join(root, '.localup', 'lock.json'))).toBe(false);
	});
});

describe('localup run and localup env', () => {
	it('run gives dev/ports.env then .localup/env to the command only; the process env still wins', async () => {
		const root = makeRepo({config: PRESET_LIKE});
		await start({}, fakeDeps(root).deps);
		const values = envFile(root);
		const processEnv = {PATH: '/bin', PORT_FAUCET: '1234'};
		const {deps, rec} = fakeDeps(path.join(root), {env: processEnv});
		expect(await run(['cast', 'block-number'], deps)).toBe(0);
		const child = rec.runs[0];
		expect(child.argv).toEqual(['cast', 'block-number']);
		expect(child.env.PORT_RPC).toBe(values.PORT_RPC);
		expect(child.env.STATE_DIR).toBe(values.STATE_DIR);
		expect(child.env.DEV_SESSION).toBe(values.DEV_SESSION);
		expect(child.env.ID).toBe('1');
		expect(child.env.PORT_FAUCET).toBe('1234');
		expect(processEnv).toEqual({PATH: '/bin', PORT_FAUCET: '1234'});
	});

	it('run uses the dev/ports.env defaults before any start', async () => {
		const root = makeRepo();
		const {deps, rec} = fakeDeps(root, {env: {}});
		await run(['x'], deps);
		expect(rec.runs[0].env).toEqual({
			PORT_RPC: '8545',
			PORT_NODE: '8546',
			PORT_FAUCET: '34010',
		});
	});

	it('run propagates the exit code and refuses an empty command', async () => {
		const root = makeRepo();
		const {deps} = fakeDeps(root, {onRun: () => 7});
		expect(await run(['false'], deps)).toBe(7);
		await expect(run([], deps)).rejects.toThrow(/usage/);
	});

	it('env prints the resolved values without export', async () => {
		const root = makeRepo({config: PRESET_LIKE});
		const before = fakeDeps(root);
		env(before.deps);
		expect(before.rec.out.join('\n')).toBe(
			'PORT_RPC=8545\nPORT_NODE=8546\nPORT_FAUCET=34010',
		);
		await start({}, fakeDeps(root).deps);
		const after = fakeDeps(root);
		env(after.deps);
		const text = after.rec.out.join('\n');
		expect(text).not.toMatch(/export/);
		expect(text).toMatch(/^PORT_RPC=\d+$/m);
		expect(text).toMatch(/^STATE_DIR=/m);
		expect(text).toMatch(/^ID=1$/m);
	});
});

describe('localup status', () => {
	it('reports mode, ports, session, generation and counts', async () => {
		const root = makeRepo({config: PRESET_LIKE});
		await start({mode: 'persistent'}, fakeDeps(root).deps);
		const values = envFile(root);
		const {deps, rec} = fakeDeps(root, {
			liveSessions: new Set([values.DEV_SESSION]),
		});
		status(deps);
		const text = rec.out.join('\n');
		expect(text).toMatch(/mode: persistent/);
		expect(text).toMatch(
			new RegExp(`session: ${values.DEV_SESSION} \\(running\\)`),
		);
		expect(text).toMatch(
			new RegExp(`PORT_RPC=${values.PORT_RPC} \\(default 8545\\)`),
		);
		expect(text).toMatch(/generation: 20261201T083557Z \(persistent\)/);
		expect(text).toMatch(/ID=1/);
		expect(text).toMatch(/DEV_NODE=other/);
		expect(text).toMatch(/generations: 1,/);
	});

	it('works before any start', () => {
		const root = makeRepo();
		const {deps, rec} = fakeDeps(root);
		expect(status(deps)).toBe(0);
		expect(rec.out.join('\n')).toMatch(/not started in this checkout yet/);
	});
});

describe('localup reset', () => {
	it('deletes the persistent generation after a confirmation; the next start makes a new one', async () => {
		const root = makeRepo({config: PRESET_LIKE});
		await start({mode: 'persistent'}, fakeDeps(root).deps);
		const dir = envFile(root).STATE_DIR;
		writeFileSync(path.join(dir, 'node-state.json'), '{}');

		const refused = fakeDeps(root, {confirmAnswer: false});
		expect(await reset({}, refused.deps)).toBe(1);
		expect(existsSync(dir)).toBe(true);
		expect(refused.rec.questions[0]).toMatch(
			/Delete the persistent generation/,
		);

		const ok = fakeDeps(root, {confirmAnswer: true});
		expect(await reset({}, ok.deps)).toBe(0);
		expect(existsSync(dir)).toBe(false);
		expect(ok.rec.out.join('\n')).toMatch(
			/run `localup start` before using the stack again/,
		);

		const next = fakeDeps(root, {startTime: Date.UTC(2026, 11, 5)});
		await start({}, next.deps);
		expect(envFile(root).STATE_DIR).not.toBe(dir);
		expect(envFile(root).ID).toBe('1');
		expect(next.rec.captures).toHaveLength(1);
	});

	it('--yes skips the question; a running stack on that generation is stopped first', async () => {
		const root = makeRepo({config: PRESET_LIKE});
		await start({mode: 'persistent'}, fakeDeps(root).deps);
		const values = envFile(root);
		const gen = path.basename(values.STATE_DIR);
		writeFileSync(
			path.join(root, '.localup', 'lock.json'),
			JSON.stringify({
				session: values.DEV_SESSION,
				mode: 'persistent',
				ports: {},
				generation: gen,
				pid: 1,
				startedAt: '',
			}),
		);
		const live = new Set([values.DEV_SESSION]);
		const {deps, rec} = fakeDeps(root, {
			liveSessions: live,
			onRun: () => void live.clear(),
		});
		expect(await reset({yes: true}, deps)).toBe(0);
		expect(rec.questions).toEqual([]);
		expect(rec.runs.map((r) => r.argv)).toEqual([['pnpm', 'stop']]);
		expect(existsSync(values.STATE_DIR)).toBe(false);
		expect(existsSync(path.join(root, '.localup', 'lock.json'))).toBe(false);
	});

	it('refuses to delete when the stack is still running after pnpm stop', async () => {
		const root = makeRepo({config: PRESET_LIKE});
		await start({mode: 'persistent'}, fakeDeps(root).deps);
		const values = envFile(root);
		writeFileSync(
			path.join(root, '.localup', 'lock.json'),
			JSON.stringify({
				session: values.DEV_SESSION,
				mode: 'persistent',
				ports: {},
				generation: path.basename(values.STATE_DIR),
				pid: 1,
				startedAt: '',
			}),
		);
		const {deps} = fakeDeps(root, {
			liveSessions: new Set([values.DEV_SESSION]),
		});
		await expect(reset({yes: true}, deps)).rejects.toThrow(/still running/);
		expect(existsSync(values.STATE_DIR)).toBe(true);
	});

	it('has nothing to do without a persistent generation', async () => {
		const root = makeRepo();
		await start({}, fakeDeps(root).deps);
		const {deps, rec} = fakeDeps(root, {confirmAnswer: true});
		expect(await reset({}, deps)).toBe(0);
		expect(rec.out.join('\n')).toMatch(/no persistent generation/);
		expect(generations(root)).toHaveLength(1);
	});
});

describe('localup clean', () => {
	it('keeps the current and the last persistent generation, deletes the rest', async () => {
		const root = makeRepo();
		await start(
			{mode: 'persistent'},
			fakeDeps(root, {startTime: Date.UTC(2026, 11, 1)}).deps,
		);
		const persistent = path.basename(envFile(root).STATE_DIR);
		await start(
			{mode: 'fresh'},
			fakeDeps(root, {startTime: Date.UTC(2026, 11, 2)}).deps,
		);
		await start(
			{mode: 'fresh'},
			fakeDeps(root, {startTime: Date.UTC(2026, 11, 3)}).deps,
		);
		const current = path.basename(envFile(root).STATE_DIR);
		mkdirSync(path.join(root, '.localup', 'state', '20200101T000000Z')); // incomplete leftover
		expect(generations(root)).toHaveLength(4);

		const {deps, rec} = fakeDeps(root);
		expect(await clean({}, deps)).toBe(0);
		expect(generations(root)).toEqual([persistent, current].sort());
		expect(rec.out.join('\n')).toMatch(/deleted 2 generations/);
	});

	it('--all deletes .localup/ after a confirmation, and refuses while the stack runs', async () => {
		const root = makeRepo();
		await start({}, fakeDeps(root).deps);
		const values = envFile(root);
		writeFileSync(
			path.join(root, '.localup', 'lock.json'),
			JSON.stringify({
				session: values.DEV_SESSION,
				mode: 'fresh',
				ports: {},
				generation: '',
				pid: 1,
				startedAt: '',
			}),
		);
		const running = fakeDeps(root, {
			liveSessions: new Set([values.DEV_SESSION]),
			confirmAnswer: true,
		});
		await expect(clean({all: true}, running.deps)).rejects.toThrow(
			/localup stop/,
		);
		expect(existsSync(path.join(root, '.localup'))).toBe(true);

		const no = fakeDeps(root, {confirmAnswer: false});
		expect(await clean({all: true}, no.deps)).toBe(1);
		expect(existsSync(path.join(root, '.localup'))).toBe(true);

		const yes = fakeDeps(root, {confirmAnswer: true});
		expect(await clean({all: true}, yes.deps)).toBe(0);
		expect(existsSync(path.join(root, '.localup'))).toBe(false);
	});
});

describe('never exported (decision 10)', () => {
	it('no verb other than run hands an allocated value to a child process', async () => {
		const root = makeRepo({config: PRESET_LIKE});
		const {deps, rec} = fakeDeps(root, {env: {PATH: '/bin'}});
		await start({mode: 'persistent'}, deps);
		await stop(deps);
		for (const r of rec.runs) {
			for (const name of ALLOCATED) expect(r.env[name]).toBeUndefined();
		}
	});
});
