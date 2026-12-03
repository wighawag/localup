/**
 * The built CLI against a scratch project, with a fake `pnpm` (and a fake
 * `zellij`) that record what they receive. The allocation range is redirected
 * to 8620 to 8629 with LOCALUP_PORT_RANGE, so the real 20000 to 39999 block is
 * never probed. The generation command is a dummy Node script.
 */
import {spawn, spawnSync} from 'node:child_process';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {beforeAll, describe, expect, it} from 'vitest';
import {parseVarsEnv} from '../src/envfile.js';
import {makeRepo, tempDir} from './helpers.js';

const CLI = path.join(
	path.dirname(fileURLToPath(import.meta.url)),
	'..',
	'dist',
	'cli.js',
);

/** localup exec-replaces itself with `pnpm start` and `run`'s command (Linux, macOS, Node >= 22.15). */
const EXEC_REPLACES =
	process.platform !== 'win32' && typeof process.execve === 'function';

const NEVER_EXPORTED = [
	'PORT_RPC',
	'PORT_NODE',
	'PORT_FAUCET',
	'DEV_SESSION',
	'STATE_DIR',
	'ENV_EXTRA_FILES',
	'LDENV_EXTRA_FILES',
	'LOCALUP_MODE',
	'ID',
];

/** A fake command: a Node script, plus a `.cmd` shim of the npm/pnpm form for Windows. */
function fakeCommand(bin: string, name: string, script: string): void {
	const js = path.join(bin, `${name}.mjs`);
	writeFileSync(js, script);
	const unix = path.join(bin, name);
	writeFileSync(
		unix,
		`#!/usr/bin/env node\nimport(${JSON.stringify('./' + name + '.mjs')});\n`,
	);
	chmodSync(unix, 0o755);
	writeFileSync(
		path.join(bin, `${name}.cmd`),
		`@node "%~dp0\\${name}.mjs" %*\r\n`,
	);
}

let root: string;
let bin: string;
let log: string;
let baseEnv: Record<string, string>;

function runCli(args: string[], cwd = root) {
	const result = spawnSync(process.execPath, [CLI, ...args], {
		cwd,
		env: baseEnv,
		encoding: 'utf8',
		timeout: 20000,
	});
	return {
		code: result.status,
		stdout: result.stdout,
		stderr: result.stderr,
		pid: result.pid,
	};
}

function pnpmCalls(): {
	argv: string[];
	cwd: string;
	env: Record<string, string>;
	pid: number;
}[] {
	if (!existsSync(log)) return [];
	return readFileSync(log, 'utf8')
		.trim()
		.split('\n')
		.map((l) => JSON.parse(l));
}

function envFile(): Record<string, string> {
	const entries = parseVarsEnv(
		readFileSync(path.join(root, '.localup', 'env'), 'utf8'),
		'env',
	);
	return Object.fromEntries(entries.map((e) => [e.name, e.value]));
}

beforeAll(() => {
	if (!existsSync(CLI))
		throw new Error(
			`${CLI} missing: run \`pnpm build\` first (\`pnpm test\` does)`,
		);
	root = makeRepo({
		name: 'fixture-project',
		folder: 'main',
		config: {
			generation: {command: ['node', 'dev/gen.mjs']},
			modes: {persistent: {env: {DEV_NODE: 'persistent-node'}}},
		},
	});
	mkdirSync(path.join(root, 'contracts'));
	// The dummy generation command: ID=<counter>, and a record of what it received.
	writeFileSync(
		path.join(root, 'dev', 'gen.mjs'),
		[
			"import {appendFileSync, existsSync, readFileSync, writeFileSync} from 'node:fs';",
			"const counter = existsSync('dev/.counter') ? Number(readFileSync('dev/.counter', 'utf8')) + 1 : 1;",
			"writeFileSync('dev/.counter', String(counter));",
			"appendFileSync('dev/.gen-log', JSON.stringify({STATE_DIR: process.env.STATE_DIR, LOCALUP_MODE: process.env.LOCALUP_MODE}) + '\\n');",
			'console.log(`ID=${counter}`);',
		].join('\n'),
	);
	writeFileSync(
		path.join(root, 'print-env.mjs'),
		'console.log(JSON.stringify(process.env));\n',
	);

	bin = tempDir('localup-bin-');
	log = path.join(bin, 'pnpm-calls.jsonl');
	fakeCommand(
		bin,
		'pnpm',
		[
			"import {appendFileSync} from 'node:fs';",
			'appendFileSync(process.env.FAKE_PNPM_LOG, JSON.stringify({argv: process.argv.slice(2), cwd: process.cwd(), env: process.env, pid: process.pid}) + "\\n");',
		].join('\n'),
	);
	fakeCommand(bin, 'zellij', '// no session is running\n');

	const env: Record<string, string> = {};
	for (const [k, v] of Object.entries(process.env)) {
		if (v !== undefined && !NEVER_EXPORTED.includes(k) && k !== 'DEV_NODE')
			env[k] = v;
	}
	const pathKey =
		Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
	env[pathKey] = [bin, path.dirname(process.execPath), env[pathKey] ?? ''].join(
		path.delimiter,
	);
	env.FAKE_PNPM_LOG = log;
	env.LOCALUP_PORT_RANGE = '8620-8629';
	baseEnv = env;
});

describe('localup CLI on a scratch project with a fake pnpm', () => {
	it('start writes .localup/env and runs `pnpm start` without exporting a single value', () => {
		const result = runCli(['start']);
		expect(result.stderr).toBe('');
		expect(result.code).toBe(0);

		const calls = pnpmCalls();
		expect(calls).toHaveLength(1);
		expect(calls[0].argv).toEqual(['start']);
		expect(calls[0].cwd).toBe(root);
		for (const name of NEVER_EXPORTED)
			expect(calls[0].env[name]).toBeUndefined();

		const values = envFile();
		for (const name of ['PORT_RPC', 'PORT_NODE', 'PORT_FAUCET']) {
			const port = Number(values[name]);
			expect(port).toBeGreaterThanOrEqual(8620);
			expect(port).toBeLessThanOrEqual(8629);
		}
		expect(values.DEV_SESSION).toMatch(/^fixture-project-main-[0-9a-f]{4}$/);
		expect(values.ID).toBe('1');
		expect(values.DEV_NODE).toBeUndefined();

		const gen = readFileSync(path.join(root, 'dev', '.gen-log'), 'utf8')
			.trim()
			.split('\n')
			.map((l) => JSON.parse(l));
		expect(gen).toEqual([{STATE_DIR: values.STATE_DIR, LOCALUP_MODE: 'fresh'}]);
		const lockFile = path.join(root, '.localup', 'lock.json');
		if (EXEC_REPLACES) {
			// localup BECAME `pnpm start` (same pid, nothing of localup left in
			// memory): the lock names that pid, dead now, so the next start takes
			// it over.
			expect(calls[0].pid).toBe(result.pid);
			expect(JSON.parse(readFileSync(lockFile, 'utf8')).pid).toBe(result.pid);
		} else {
			// localup waited for pnpm start, then released the lock: the (fake)
			// session is not running after pnpm start returned.
			expect(existsSync(lockFile)).toBe(false);
		}
	});

	it('run replaces itself with its command where the platform allows it', () => {
		const result = runCli([
			'run',
			'--',
			'node',
			'-e',
			'console.log(process.pid)',
		]);
		expect(result.code).toBe(0);
		if (EXEC_REPLACES) expect(Number(result.stdout.trim())).toBe(result.pid);
		else expect(Number(result.stdout.trim())).not.toBe(result.pid);
	});

	it.skipIf(process.platform !== 'linux')(
		'a replaced command gets a blocking stdout, though localup used the pipe',
		() => {
			const result = runCli([
				'run',
				'--',
				'sh',
				'-c',
				'grep flags /proc/self/fdinfo/1',
			]);
			expect(result.code).toBe(0);
			const flags = parseInt(/flags:\s+(\d+)/.exec(result.stdout)![1], 8);
			expect(flags & 0o4000).toBe(0); // O_NONBLOCK
		},
	);

	it.skipIf(process.platform !== 'linux')(
		"a replaced command gets the default SIGPIPE and SIGXFSZ dispositions, not Node's ignored ones",
		() => {
			const result = runCli([
				'run',
				'--',
				'sh',
				'-c',
				'grep SigIgn /proc/self/status',
			]);
			expect(result.code).toBe(0);
			const mask = BigInt('0x' + result.stdout.trim().split(/\s+/)[1]);
			const bit = (signal: number) => (mask >> BigInt(signal - 1)) & 1n;
			expect(bit(13)).toBe(0n); // SIGPIPE
			expect(bit(25)).toBe(0n); // SIGXFSZ
		},
	);

	it('run hands the values to its command, from any folder of the checkout', () => {
		const values = envFile();
		const result = runCli(
			['run', '--', 'node', path.join(root, 'print-env.mjs')],
			path.join(root, 'contracts'),
		);
		expect(result.code).toBe(0);
		const childEnv = JSON.parse(result.stdout);
		for (const name of [
			'PORT_RPC',
			'PORT_NODE',
			'PORT_FAUCET',
			'DEV_SESSION',
			'STATE_DIR',
			'ID',
		]) {
			expect(childEnv[name]).toBe(values[name]);
		}
		expect(childEnv.ENV_EXTRA_FILES).toBeUndefined();
		expect(childEnv.LOCALUP_MODE).toBeUndefined();
	});

	it('run propagates the exit code of its command', () => {
		const result = runCli(['run', '--', 'node', '-e', 'process.exit(5)']);
		expect(result.code).toBe(5);
	});

	it('env prints the values in dotenv form, status reports them', () => {
		const env = runCli(['env']);
		expect(env.code).toBe(0);
		expect(env.stdout).toMatch(/^PORT_RPC=86[2-9]\d$/m);
		expect(env.stdout).not.toMatch(/export/);
		const status = runCli(['status']);
		expect(status.code).toBe(0);
		expect(status.stdout).toMatch(/mode: fresh/);
		expect(status.stdout).toMatch(/not running/);
	});

	it('status warns about a stray process value', () => {
		const result = spawnSync(process.execPath, [CLI, 'status'], {
			cwd: root,
			env: {...baseEnv, PORT_RPC: '8545'},
			encoding: 'utf8',
			timeout: 20000,
		});
		expect(result.status).toBe(0);
		expect(result.stderr).toMatch(
			/PORT_RPC is set in this process environment to "8545"/,
		);
	});

	it('a persistent start makes a persistent generation with its mode variables, still exporting nothing', () => {
		const result = runCli(['start', '--persistent']);
		expect(result.code).toBe(0);
		const values = envFile();
		expect(values.ID).toBe('2');
		expect(values.DEV_NODE).toBe('persistent-node');
		const calls = pnpmCalls();
		for (const name of [...NEVER_EXPORTED, 'DEV_NODE'])
			expect(calls[1].env[name]).toBeUndefined();
		const again = runCli(['start']);
		expect(again.code).toBe(0);
		expect(envFile().ID).toBe('2');
		expect(envFile().STATE_DIR).toBe(values.STATE_DIR);
	});

	it('stop runs `pnpm stop` without the values', () => {
		const before = pnpmCalls().length;
		const result = runCli(['stop']);
		expect(result.code).toBe(0);
		const call = pnpmCalls()[before];
		expect(call.argv).toEqual(['stop']);
		for (const name of NEVER_EXPORTED) expect(call.env[name]).toBeUndefined();
	});

	it.skipIf(process.platform !== 'linux')(
		'start takes over a lock whose pid now belongs to another process',
		() => {
			const lockFile = path.join(root, '.localup', 'lock.json');
			const sleeper = spawn(
				process.execPath,
				['-e', 'setTimeout(() => {}, 20000)'],
				{stdio: 'ignore'},
			);
			try {
				// A localup 0.1.1 lock (started before the sleeper), then a lock recording another process.
				for (const extra of [{}, {pidStart: 'another process'}]) {
					const generation = readdirSync(
						path.join(root, '.localup', 'state'),
					).sort()[0];
					writeFileSync(
						lockFile,
						JSON.stringify({
							session: envFile().DEV_SESSION,
							mode: 'fresh',
							ports: {},
							generation,
							pid: sleeper.pid,
							startedAt: new Date(Date.now() - 3_600_000).toISOString(),
							...extra,
						}),
					);
					const status = runCli(['status']);
					expect(status.stdout).toMatch(
						new RegExp(`lock: pid ${sleeper.pid} .*stale`),
					);
					const result = runCli(['start']);
					expect(result.code).toBe(0);
					expect(result.stdout).not.toMatch(/attaching/);
					expect(result.stdout).toMatch(/generation/);
					if (EXEC_REPLACES) {
						const lock = JSON.parse(readFileSync(lockFile, 'utf8'));
						expect(lock.pid).toBe(result.pid);
						expect(typeof lock.pidStart).toBe('string');
					} else {
						expect(existsSync(lockFile)).toBe(false);
					}
				}
			} finally {
				sleeper.kill('SIGKILL');
			}
		},
	);

	it('clean keeps the current and persistent generations; clean --all --yes removes .localup/', () => {
		expect(runCli(['clean']).code).toBe(0);
		expect(runCli(['clean', '--all']).code).toBe(1); // not a terminal, no --yes
		expect(existsSync(path.join(root, '.localup'))).toBe(true);
		expect(runCli(['clean', '--all', '--yes']).code).toBe(0);
		expect(existsSync(path.join(root, '.localup'))).toBe(false);
	});

	it('refuses an unknown verb or option', () => {
		expect(runCli(['launch']).code).toBe(1);
		expect(runCli(['start', '--forever']).stderr).toMatch(
			/unknown option --forever/,
		);
	});
});

const EXEC_JS = path.join(path.dirname(CLI), 'exec.js');

/** A Node script that runs a command through localup's child path, as on Windows or an older Node. */
function childRunner(dir: string, command: string[]): string {
	const runner = path.join(dir, 'runner.mjs');
	writeFileSync(
		runner,
		[
			`import {exitAs, handOver} from ${JSON.stringify(EXEC_JS)};`,
			`const r = await handOver(${JSON.stringify(command)}, {cwd: process.cwd(), env: process.env}, false);`,
			"process.stdout.write('done ' + JSON.stringify(r) + '\\n');",
			'exitAs(r.signal ?? r.code);',
		].join('\n'),
	);
	return runner;
}

function killGroup(pid: number): void {
	try {
		process.kill(-pid, 'SIGKILL');
	} catch {
		// Already gone.
	}
}

const until = async (pred: () => boolean) => {
	for (let i = 0; i < 100 && !pred(); i++)
		await new Promise((r) => setTimeout(r, 50));
};

describe.skipIf(process.platform === 'win32')(
	'the child path of `start` and `run` (Windows, older Node)',
	() => {
		it('waits out SIGHUP and SIGINT sent to localup, forwards SIGTERM, and dies of the signal its command died of', async () => {
			const dir = tempDir('localup-child-');
			const marker = path.join(dir, 'command-got');
			const command = path.join(dir, 'command.mjs');
			writeFileSync(
				command,
				[
					"import {writeFileSync} from 'node:fs';",
					`process.on('SIGTERM', () => { writeFileSync(${JSON.stringify(marker)}, 'SIGTERM'); process.kill(process.pid, 'SIGKILL'); });`,
					"process.stdout.write('ready\\n');",
					'setInterval(() => {}, 1000);',
				].join('\n'),
			);
			const runner = childRunner(dir, [process.execPath, command]);
			// Its own process group, so the cleanup below reaches the command too.
			const child = spawn(process.execPath, [runner], {
				cwd: dir,
				detached: true,
				stdio: ['ignore', 'pipe', 'inherit'],
			});
			let out = '';
			child.stdout.setEncoding('utf8');
			child.stdout.on('data', (d: string) => (out += d));
			const exited = new Promise<NodeJS.Signals | null>((resolve) =>
				child.once('exit', (_code, signal) => resolve(signal)),
			);
			try {
				await until(() => out.includes('ready'));
				child.kill('SIGHUP');
				child.kill('SIGINT');
				await new Promise((r) => setTimeout(r, 300));
				expect(child.exitCode).toBeNull();
				expect(child.signalCode).toBeNull();
				expect(existsSync(marker)).toBe(false);
				child.kill('SIGTERM');
				expect(await exited).toBe('SIGKILL');
				expect(readFileSync(marker, 'utf8')).toBe('SIGTERM');
				expect(out).toMatch(/done \{"code":1,"signal":"SIGKILL"\}/);
			} finally {
				killGroup(child.pid!);
			}
		});

		it('on Ctrl-C (SIGINT to the whole group) the command dies of it, and so does localup', async () => {
			const dir = tempDir('localup-child-');
			const command = path.join(dir, 'command.mjs');
			writeFileSync(
				command,
				"process.stdout.write('ready\\n');\nsetInterval(() => {}, 1000);\n",
			);
			const runner = childRunner(dir, [process.execPath, command]);
			const child = spawn(process.execPath, [runner], {
				cwd: dir,
				detached: true,
				stdio: ['ignore', 'pipe', 'inherit'],
			});
			let out = '';
			child.stdout.setEncoding('utf8');
			child.stdout.on('data', (d: string) => (out += d));
			const exited = new Promise<NodeJS.Signals | null>((resolve) =>
				child.once('exit', (_code, signal) => resolve(signal)),
			);
			try {
				await until(() => out.includes('ready'));
				process.kill(-child.pid!, 'SIGINT');
				expect(await exited).toBe('SIGINT');
				expect(out).toMatch(/done \{"code":1,"signal":"SIGINT"\}/);
			} finally {
				killGroup(child.pid!);
			}
		});

		it('dies of SIGPIPE too, though Node starts with it ignored', () => {
			const dir = tempDir('localup-child-');
			const runner = childRunner(dir, ['sh', '-c', 'kill -PIPE $$']);
			const result = spawnSync(process.execPath, [runner], {
				cwd: dir,
				encoding: 'utf8',
				timeout: 20000,
			});
			expect(result.stdout).toMatch(/done \{"code":1,"signal":"SIGPIPE"\}/);
			expect(result.signal).toBe('SIGPIPE');
		});

		it('exits with the exit code of its command', () => {
			const dir = tempDir('localup-child-');
			const runner = childRunner(dir, [
				process.execPath,
				'-e',
				'process.exit(3)',
			]);
			const result = spawnSync(process.execPath, [runner], {
				cwd: dir,
				encoding: 'utf8',
				timeout: 20000,
			});
			expect(result.status).toBe(3);
			expect(result.stdout).toMatch(/done \{"code":3\}/);
		});
	},
);
