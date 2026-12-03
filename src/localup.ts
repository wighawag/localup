import {
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	rmSync,
} from 'node:fs';
import path from 'node:path';
import {
	assertNotReserved,
	CORE_NAMES,
	parseConfig,
	type LocalupConfig,
	type Mode,
} from './config.js';
import {
	formatEnv,
	invalidValueReason,
	LocalupError,
	parseVarsEnv,
	type EnvEntry,
} from './envfile.js';
import {withPathPrefix, type Env, type RunResult} from './exec.js';
import type {LockOwner} from './liveness.js';
import {allocatePorts, type PortProbe, type PortRange} from './ports.js';
import {sessionName} from './session.js';
import {
	Checkout,
	directorySize,
	formatSize,
	generationStamp,
	lastPersistent,
	writeAtomic,
	type Generation,
	type Lock,
} from './state.js';

/** Everything localup touches outside its own files, injected so tests control it. */
export type Deps = {
	cwd: string;
	/** The process environment localup was started with. Never modified. */
	env: Env;
	now: () => Date;
	pid: number;
	portRange: PortRange;
	isPortFree: PortProbe;
	sessionAlive: (session: string) => boolean;
	/**
	 * True while the process a lock names runs: its pid is alive and it is the same process (its
	 * start matches the lock's `pidStart`, or for an older lock did not come after `startedAt`), so
	 * a reused pid does not keep a dead lock alive.
	 */
	pidAlive: (lock: LockOwner) => boolean;
	/** An identity of when process `pid` started, written to the lock; undefined where unknown. */
	pidStart: (pid: number) => string | undefined;
	/** Runs a command attached to the terminal. */
	run: (
		argv: readonly string[],
		options: {cwd: string; env: Env},
	) => Promise<RunResult>;
	/**
	 * Hands the process over to a command for good (`pnpm start`, `run`'s
	 * command): replaces this process where the platform allows it (never
	 * returns then), else runs it like `run`.
	 */
	handOver: (
		argv: readonly string[],
		options: {cwd: string; env: Env},
	) => Promise<RunResult>;
	/** Runs a command and captures its stdout (the generation command). */
	capture: (
		argv: readonly string[],
		options: {cwd: string; env: Env},
	) => Promise<{code: number; stdout: string}>;
	confirm: (question: string) => Promise<boolean>;
	out: (line: string) => void;
	err: (line: string) => void;
};

/** A STATE_DIR above this size makes `status` warn. */
export const STATE_SIZE_WARNING = 512 * 1024 * 1024;

const ENV_HEADER = [
	'Written by `localup start`; rewritten on every start, do not edit.',
	'Loaded by ldenv through LDENV_EXTRA_FILES. Never export these values into a shell.',
].join('\n');

/**
 * The checkout root: the nearest directory, from `cwd` up, that has
 * `dev/ports.env`. The search stops at a repository root (a `.git` entry).
 */
export function findRoot(cwd: string): string {
	let dir = path.resolve(cwd);
	for (;;) {
		if (existsSync(path.join(dir, 'dev', 'ports.env'))) {
			// The real path: one checkout reached through a symlink keeps one hash.
			return realpathSync.native(dir);
		}
		const parent = path.dirname(dir);
		if (existsSync(path.join(dir, '.git')) || parent === dir) {
			throw new LocalupError(
				`no dev/ports.env found in ${path.resolve(cwd)} or above it (up to the repository root): this repository has not adopted the dev/ports.env convention`,
			);
		}
		dir = parent;
	}
}

type Loaded = {
	checkout: Checkout;
	ports: {name: string; port: number}[];
	portNames: string[];
	config: LocalupConfig;
};

function load(deps: Deps): Loaded {
	const checkout = new Checkout(findRoot(deps.cwd));
	const ports = checkout.readPorts();
	const portNames = ports.map((p) => p.name);
	const config = parseConfig(checkout.readConfigJson(), portNames);
	return {checkout, ports, portNames, config};
}

function packageName(root: string): string | undefined {
	try {
		const pkg = JSON.parse(
			readFileSync(path.join(root, 'package.json'), 'utf8'),
		);
		return typeof pkg.name === 'string' ? pkg.name : undefined;
	} catch {
		return undefined;
	}
}

export function checkoutSession(root: string): string {
	return sessionName(packageName(root), root, path.basename(root));
}

function isLive(lock: Lock, deps: Deps): boolean {
	return deps.sessionAlive(lock.session) || deps.pidAlive(lock);
}

/** Warnings for every name localup writes that the process env sets to another value. */
export function strayWarnings(entries: EnvEntry[], env: Env): string[] {
	const warnings: string[] = [];
	for (const {name, value} of entries) {
		const current = env[name];
		if (current === undefined || current === value) continue;
		warnings.push(
			`warning: ${name} is set in this process environment to "${current}" while .localup/env has "${value}". ` +
				`A set process variable outranks every file, so commands started from this shell would use "${current}". ` +
				`Unset it (it is never set by localup) unless you set it on purpose.`,
		);
	}
	return warnings;
}

function checkGenerationVars(
	vars: EnvEntry[],
	loaded: Loaded,
	mode: Mode,
	where: string,
): void {
	const modeVars = loaded.config.modes[mode];
	for (const {name} of vars) {
		assertNotReserved(name, loaded.portNames, where);
		if (name in modeVars) {
			throw new LocalupError(
				`${where}: ${name} is also a mode variable of modes.${mode}.env in dev/localup.json`,
			);
		}
	}
}

async function createGeneration(
	loaded: Loaded,
	mode: Mode,
	deps: Deps,
): Promise<{generation: Generation; vars: EnvEntry[]}> {
	const {checkout, config} = loaded;
	mkdirSync(checkout.stateDir, {recursive: true});
	const stamp = generationStamp(deps.now());
	let name = stamp;
	for (let n = 2; ; n++) {
		try {
			mkdirSync(checkout.generationDir(name));
			break;
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
			name = `${stamp}-${n}`;
		}
	}
	const dir = checkout.generationDir(name);
	try {
		let vars: EnvEntry[] = [];
		const command = config.generation?.command;
		if (command) {
			const childEnv = withPathPrefix(
				{...deps.env, STATE_DIR: dir, LOCALUP_MODE: mode},
				[path.join(checkout.root, 'node_modules', '.bin')],
			);
			const result = await deps.capture(command, {
				cwd: checkout.root,
				env: childEnv,
			});
			if (result.code !== 0) {
				throw new LocalupError(
					`the generation command (${command.join(' ')}) exited with code ${result.code}; no generation was created`,
				);
			}
			vars = parseVarsEnv(result.stdout, 'the generation command output');
			checkGenerationVars(vars, loaded, mode, 'the generation command output');
		}
		writeAtomic(path.join(dir, 'generation.env'), formatEnv(vars));
		// Written last: a generation without its `mode` file is incomplete and never reused.
		writeAtomic(path.join(dir, 'mode'), mode + '\n');
		return {generation: checkout.readGeneration(name), vars};
	} catch (e) {
		rmSync(dir, {recursive: true, force: true});
		throw e;
	}
}

async function chooseGeneration(
	loaded: Loaded,
	mode: Mode,
	deps: Deps,
): Promise<{generation: Generation; vars: EnvEntry[]; created: boolean}> {
	const {checkout, config} = loaded;
	if (mode === 'persistent') {
		const last = lastPersistent(checkout.listGenerations());
		const reuseFile = config.generation?.reuseIfExists;
		if (last && (!reuseFile || existsSync(path.join(last.dir, reuseFile)))) {
			const vars = checkout.readGenerationVars(last.name);
			checkGenerationVars(vars, loaded, mode, `${last.name}/generation.env`);
			return {generation: last, vars, created: false};
		}
		if (last && reuseFile) {
			deps.out(
				`localup: persistent generation ${last.name} has no ${reuseFile}; starting a new persistent generation`,
			);
		}
	}
	return {...(await createGeneration(loaded, mode, deps)), created: true};
}

/** The entries of `.localup/env`, in the order they are written. */
export function envEntries(options: {
	ports: Record<string, number>;
	portNames: readonly string[];
	session: string;
	stateDir: string;
	modeVars: Record<string, string>;
	generationVars: EnvEntry[];
}): EnvEntry[] {
	return [
		...options.portNames.map((name) => ({
			name,
			value: String(options.ports[name]),
		})),
		{name: 'DEV_SESSION', value: options.session},
		{name: 'STATE_DIR', value: options.stateDir},
		...Object.entries(options.modeVars).map(([name, value]) => ({name, value})),
		...options.generationVars,
	];
}

function takeLock(checkout: Checkout, lock: Lock, deps: Deps): Lock | 'live' {
	if (checkout.createLock(lock)) return lock;
	const existing = checkout.readLock();
	if (existing && isLive(existing, deps)) return 'live';
	// A dead lock (or an unreadable one) is taken over.
	checkout.releaseLock();
	if (checkout.createLock(lock)) return lock;
	return 'live';
}

export type StartOptions = {mode?: Mode};

/**
 * How a verb that handed the process over ends: an exit code, or the signal its command died of
 * (localup then dies of it too, see `exitAs` in `src/exec.ts`).
 */
export type ExitStatus = number | NodeJS.Signals;

function exitStatus(result: RunResult): ExitStatus {
	return result.signal ?? result.code;
}

export async function start(
	options: StartOptions,
	deps: Deps,
): Promise<ExitStatus> {
	const loaded = load(deps);
	const {checkout, portNames, config} = loaded;
	const session = checkoutSession(checkout.root);
	const mode = options.mode ?? checkout.readMode() ?? 'fresh';
	const pathProblem = invalidValueReason(checkout.root);
	if (pathProblem) {
		throw new LocalupError(
			`the checkout path ${checkout.root} cannot be written as STATE_DIR in a dotenv file: ${pathProblem}`,
		);
	}

	const provisional: Lock = {
		session,
		mode,
		ports: {},
		generation: '',
		pid: deps.pid,
		startedAt: deps.now().toISOString(),
		pidStart: deps.pidStart(deps.pid),
	};
	const taken = takeLock(checkout, provisional, deps);
	if (taken === 'live') {
		const running = checkout.readLock();
		if (running && running.generation === '') {
			throw new LocalupError(
				`another \`localup start\` (pid ${running.pid}) is preparing this checkout; wait for it, or remove ${checkout.lockFile} if it died`,
			);
		}
		if (running && options.mode && running.mode !== options.mode) {
			throw new LocalupError(
				`this checkout's stack is running in ${running.mode} mode (session ${running.session}); run \`localup stop\` before starting it in ${options.mode} mode`,
			);
		}
		let current: EnvEntry[] = [];
		try {
			current = checkout.readEnv() ?? [];
		} catch {
			// An unreadable .localup/env is reported by status; attaching does not need it.
		}
		for (const w of strayWarnings(current, deps.env)) deps.err(w);
		deps.out(
			`localup: this checkout's stack is running; attaching to session ${running?.session ?? session}`,
		);
		return exitStatus(
			await deps.handOver(['pnpm', 'start'], {
				cwd: checkout.root,
				env: deps.env,
			}),
		);
	}

	let lock: Lock;
	try {
		checkout.ensureDir();
		const allocation = await allocatePorts({
			root: checkout.root,
			names: portNames,
			previous: checkout.readStoredPorts(),
			range: deps.portRange,
			isFree: deps.isPortFree,
		});
		if (allocation.moved) {
			deps.out(
				`localup: a port of the stored block was taken; ports moved from ${allocation.moved.from} to ${allocation.moved.to}`,
			);
		}
		const {generation, vars, created} = await chooseGeneration(
			loaded,
			mode,
			deps,
		);
		const entries = envEntries({
			ports: allocation.stored.ports,
			portNames,
			session,
			stateDir: generation.dir,
			modeVars: config.modes[mode],
			generationVars: vars,
		});
		const content = formatEnv(entries, ENV_HEADER);
		checkout.writeStoredPorts(allocation.stored);
		checkout.writeEnv(content);
		checkout.writeMode(mode);
		lock = {
			...provisional,
			ports: allocation.stored.ports,
			generation: generation.name,
		};
		checkout.writeLock(lock);

		for (const w of strayWarnings(entries, deps.env)) deps.err(w);
		deps.out(
			`localup: ${mode} mode, ${created ? 'new' : 'reused'} generation ${generation.name}, session ${session}`,
		);
		for (const name of portNames)
			deps.out(`  ${name}=${allocation.stored.ports[name]}`);
	} catch (e) {
		checkout.releaseLock();
		throw e;
	}

	// The values reach the stack through .localup/env only: pnpm start gets
	// this process's environment unchanged (never exported, decision 10).
	// Where localup BECOMES pnpm start (Linux, macOS) the lock keeps naming this
	// pid, alive as long as pnpm start runs; once dead, the next start takes the
	// lock over. Elsewhere localup waits and releases it below.
	const result = await deps.handOver(['pnpm', 'start'], {
		cwd: checkout.root,
		env: deps.env,
	});
	if (!deps.sessionAlive(session)) {
		const current = checkout.readLock();
		if (current && current.pid === deps.pid) checkout.releaseLock();
	}
	return exitStatus(result);
}

export async function stop(deps: Deps): Promise<number> {
	const {checkout} = load(deps);
	const lock = checkout.readLock();
	const result = await deps.run(['pnpm', 'stop'], {
		cwd: checkout.root,
		env: deps.env,
	});
	const session = lock?.session ?? checkoutSession(checkout.root);
	if (!deps.sessionAlive(session)) checkout.releaseLock();
	return result.code;
}

/** `dev/ports.env` then `.localup/env`, the later winning: what ldenv's LDENV_EXTRA_FILES gives a package. */
export function resolvedFileValues(loaded: Loaded): EnvEntry[] {
	const values = new Map<string, string>();
	for (const {name, port} of loaded.ports) values.set(name, String(port));
	for (const {name, value} of loaded.checkout.readEnv() ?? [])
		values.set(name, value);
	return [...values].map(([name, value]) => ({name, value}));
}

export async function run(
	argv: readonly string[],
	deps: Deps,
): Promise<ExitStatus> {
	if (argv.length === 0)
		throw new LocalupError('usage: localup run -- <command> [args...]');
	const loaded = load(deps);
	const fileEnv: Env = {};
	for (const {name, value} of resolvedFileValues(loaded)) fileEnv[name] = value;
	// The process env still ranks highest (present, even empty), as with ldenv.
	const env: Env = {...fileEnv, ...deps.env};
	return exitStatus(await deps.handOver(argv, {cwd: deps.cwd, env}));
}

export function env(deps: Deps): number {
	const loaded = load(deps);
	deps.out(formatEnv(resolvedFileValues(loaded)).trimEnd());
	return 0;
}

export function status(deps: Deps): number {
	const loaded = load(deps);
	const {checkout, ports} = loaded;
	const mode = checkout.readMode();
	const entries = checkout.readEnv();
	const lock = checkout.readLock();
	const session =
		entries?.find((e) => e.name === 'DEV_SESSION')?.value ??
		checkoutSession(checkout.root);
	const generations = checkout.listGenerations();
	const currentName = checkout.currentGenerationName();
	const out = deps.out;

	out(`checkout: ${checkout.root}`);
	out(`mode: ${mode ?? 'fresh (default, never started)'}`);
	out(
		`session: ${session} (${deps.sessionAlive(session) ? 'running' : 'not running'})`,
	);
	if (lock) {
		out(
			`lock: pid ${lock.pid} since ${lock.startedAt}, ${isLive(lock, deps) ? 'live' : 'stale (taken over by the next start)'}`,
		);
	} else {
		out('lock: none');
	}
	if (!entries) {
		out(
			'not started in this checkout yet (no .localup/env): dev/ports.env defaults apply',
		);
		for (const {name, port} of ports) out(`  ${name}=${port}`);
	} else {
		const values = new Map(entries.map((e) => [e.name, e.value]));
		out('ports:');
		for (const {name, port} of ports) {
			out(
				`  ${name}=${values.get(name) ?? '(not allocated: run localup start)'} (default ${port})`,
			);
		}
		const stateDir = values.get('STATE_DIR');
		if (currentName && stateDir) {
			const size = directorySize(stateDir);
			const gen = checkout.readGeneration(currentName);
			out(
				`generation: ${currentName} (${gen.mode ?? 'incomplete'}), STATE_DIR=${stateDir}, ${formatSize(size)}`,
			);
			if (size > STATE_SIZE_WARNING) {
				deps.err(
					`warning: STATE_DIR is ${formatSize(size)}; \`localup reset\` (persistent mode) or a fresh start gives an empty one`,
				);
			}
			const extra = entries.filter(
				(e) =>
					!loaded.portNames.includes(e.name) && !CORE_NAMES.includes(e.name),
			);
			for (const e of extra) out(`  ${e.name}=${e.value}`);
		} else {
			out(
				`generation: missing (STATE_DIR=${stateDir ?? ''}); the next start creates one`,
			);
		}
		for (const w of strayWarnings(entries, deps.env)) deps.err(w);
	}
	const total = generations.reduce((sum, g) => sum + directorySize(g.dir), 0);
	const persistent = lastPersistent(generations);
	out(
		`generations: ${generations.length}, ${formatSize(total)} in total` +
			(persistent ? `; last persistent: ${persistent.name}` : ''),
	);
	return 0;
}

export type ConfirmOptions = {yes?: boolean};

async function confirmed(
	question: string,
	options: ConfirmOptions,
	deps: Deps,
): Promise<boolean> {
	if (options.yes) return true;
	return deps.confirm(question);
}

export async function reset(
	options: ConfirmOptions,
	deps: Deps,
): Promise<number> {
	const {checkout} = load(deps);
	const target = lastPersistent(checkout.listGenerations());
	if (!target) {
		deps.out(
			'localup: no persistent generation to reset (reset is for persistent mode; in fresh mode every start already makes a new generation)',
		);
		return 0;
	}
	const lock = checkout.readLock();
	const usedByStack =
		!!lock && lock.generation === target.name && isLive(lock, deps);
	const question =
		`Delete the persistent generation ${target.name} (${target.dir})` +
		(usedByStack ? ', stopping the running stack first' : '') +
		'? The next persistent start creates a new one.';
	if (!(await confirmed(question, options, deps))) {
		deps.err('localup: reset cancelled (pass --yes to skip the question)');
		return 1;
	}
	if (usedByStack) {
		await deps.run(['pnpm', 'stop'], {cwd: checkout.root, env: deps.env});
		if (isLive(lock!, deps)) {
			throw new LocalupError(
				`the stack is still running (session ${lock!.session}); stop it, then run localup reset again`,
			);
		}
		checkout.releaseLock();
	}
	const wasCurrent = checkout.currentGenerationName() === target.name;
	rmSync(target.dir, {recursive: true, force: true});
	deps.out(`localup: deleted persistent generation ${target.name}`);
	if (wasCurrent) {
		deps.out(
			'localup: .localup/env still names the deleted STATE_DIR; run `localup start` before using the stack again',
		);
	}
	return 0;
}

export async function clean(
	options: ConfirmOptions & {all?: boolean},
	deps: Deps,
): Promise<number> {
	const {checkout} = load(deps);
	if (options.all) {
		const lock = checkout.readLock();
		if (lock && isLive(lock, deps)) {
			throw new LocalupError(
				`this checkout's stack is running (session ${lock.session}); run \`localup stop\` first`,
			);
		}
		if (!existsSync(checkout.dir)) {
			deps.out('localup: nothing to clean (no .localup/)');
			return 0;
		}
		const question = `Delete ${checkout.dir} entirely (ports, session, every generation and its state)?`;
		if (!(await confirmed(question, options, deps))) {
			deps.err(
				'localup: clean --all cancelled (pass --yes to skip the question)',
			);
			return 1;
		}
		rmSync(checkout.dir, {recursive: true, force: true});
		deps.out(`localup: deleted ${checkout.dir}`);
		return 0;
	}
	const generations = checkout.listGenerations();
	const keep = new Set<string>();
	const current = checkout.currentGenerationName();
	if (current) keep.add(current);
	const persistent = lastPersistent(generations);
	if (persistent) keep.add(persistent.name);
	const lock = checkout.readLock();
	if (lock && lock.generation && isLive(lock, deps)) keep.add(lock.generation);
	let freed = 0;
	let count = 0;
	for (const g of generations) {
		if (keep.has(g.name)) continue;
		freed += directorySize(g.dir);
		rmSync(g.dir, {recursive: true, force: true});
		count++;
	}
	deps.out(
		`localup: deleted ${count} generation${count === 1 ? '' : 's'} (${formatSize(freed)}); kept ${[...keep].join(', ') || 'none'}`,
	);
	return 0;
}
