import {mkdirSync, mkdtempSync, realpathSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import type {Deps} from '../src/localup.js';
import type {Env, RunResult} from '../src/exec.js';
import {lockPidAlive, type ProcessStart} from '../src/liveness.js';

export function tempDir(prefix = 'localup-test-'): string {
	return realpathSync.native(mkdtempSync(path.join(tmpdir(), prefix)));
}

export const DEFAULT_PORTS =
	'PORT_RPC=8545\nPORT_NODE=8546\nPORT_FAUCET=34010\n';

/** A scratch checkout: a `.git` folder (so the root search stops there), dev/ports.env, package.json. */
export function makeRepo(
	options: {
		ports?: string | null;
		config?: unknown;
		name?: string;
		folder?: string;
	} = {},
): string {
	const parent = tempDir();
	const root = path.join(parent, options.folder ?? 'checkout');
	mkdirSync(path.join(root, '.git'), {recursive: true});
	mkdirSync(path.join(root, 'dev'), {recursive: true});
	if (options.ports !== null) {
		writeFileSync(
			path.join(root, 'dev', 'ports.env'),
			options.ports ?? DEFAULT_PORTS,
		);
	}
	if (options.config !== undefined) {
		writeFileSync(
			path.join(root, 'dev', 'localup.json'),
			typeof options.config === 'string'
				? options.config
				: JSON.stringify(options.config),
		);
	}
	writeFileSync(
		path.join(root, 'package.json'),
		JSON.stringify({name: options.name ?? 'my-project', private: true}),
	);
	return root;
}

export type Recorded = {
	runs: {argv: string[]; cwd: string; env: Env}[];
	captures: {argv: string[]; cwd: string; env: Env}[];
	out: string[];
	err: string[];
	probed: number[];
	questions: string[];
};

export type FakeOptions = {
	env?: Env;
	taken?: Set<number>;
	liveSessions?: Set<string>;
	livePids?: Set<number>;
	/** When each pid started; unknown when absent. */
	pidStarts?: Map<number, ProcessStart>;
	pid?: number;
	/** Generation command result; default prints ID=<n> with a counter. */
	generate?: (argv: string[], env: Env) => {code: number; stdout: string};
	confirmAnswer?: boolean;
	/** Called on each `run` (pnpm start, pnpm stop, ...). */
	onRun?: (argv: string[]) => number | RunResult | void;
	startTime?: number;
	range?: {min: number; max: number};
};

/** Deps whose every effect is recorded; nothing probes a real port or runs a real command. */
export function fakeDeps(
	cwd: string,
	options: FakeOptions = {},
): {deps: Deps; rec: Recorded} {
	const rec: Recorded = {
		runs: [],
		captures: [],
		out: [],
		err: [],
		probed: [],
		questions: [],
	};
	const clock = options.startTime ?? Date.UTC(2026, 11, 1, 8, 35, 57);
	let counter = 0;
	const taken = options.taken ?? new Set<number>();
	const env: Env = options.env ?? {PATH: process.env.PATH};
	const deps: Deps = {
		cwd,
		env,
		now: () => new Date(clock),
		pid: options.pid ?? 4242,
		portRange: options.range ?? {min: 20000, max: 39999},
		isPortFree: async (port) => {
			rec.probed.push(port);
			return !taken.has(port);
		},
		sessionAlive: (s) => options.liveSessions?.has(s) ?? false,
		pidAlive: (lock) =>
			lockPidAlive(lock, {
				alive: (q) => options.livePids?.has(q) ?? false,
				start: (q) => options.pidStarts?.get(q),
			}),
		pidStart: (q) => options.pidStarts?.get(q)?.id,
		run: async (argv, o) => {
			rec.runs.push({argv: [...argv], cwd: o.cwd, env: {...o.env}});
			const code = options.onRun?.([...argv]);
			if (typeof code === 'object') return code;
			return {code: typeof code === 'number' ? code : 0};
		},
		handOver: async (argv, o) => {
			rec.runs.push({argv: [...argv], cwd: o.cwd, env: {...o.env}});
			const result = options.onRun?.([...argv]);
			if (typeof result === 'object') return result;
			return {code: typeof result === 'number' ? result : 0};
		},
		capture: async (argv, o) => {
			rec.captures.push({argv: [...argv], cwd: o.cwd, env: {...o.env}});
			if (options.generate) return options.generate([...argv], o.env);
			counter++;
			return {code: 0, stdout: `ID=${counter}\n`};
		},
		confirm: async (q) => {
			rec.questions.push(q);
			return options.confirmAnswer ?? false;
		},
		out: (l) => rec.out.push(l),
		err: (l) => rec.err.push(l),
	};
	return {deps, rec};
}
