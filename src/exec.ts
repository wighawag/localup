import {spawn, spawnSync} from 'node:child_process';
import {
	accessSync,
	constants,
	existsSync,
	readFileSync,
	statSync,
} from 'node:fs';
import {constants as osConstants} from 'node:os';
import path from 'node:path';
import {LocalupError} from './envfile.js';

export type Env = Record<string, string | undefined>;

export type ResolvedCommand = {file: string; args: string[]};

function pathKey(env: Env, platform: NodeJS.Platform): string {
	if (platform !== 'win32') return 'PATH';
	return Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'Path';
}

function isFile(p: string): boolean {
	try {
		return statSync(p).isFile();
	} catch {
		return false;
	}
}

function isExecutable(p: string): boolean {
	try {
		accessSync(p, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/** Searches PATH (and PATHEXT on Windows) for `command`; returns its full path. */
export function which(
	command: string,
	env: Env,
	platform: NodeJS.Platform = process.platform,
	cwd = process.cwd(),
): string | undefined {
	const pathMod = platform === 'win32' ? path.win32 : path.posix;
	const exts =
		platform === 'win32'
			? [
					'',
					...(env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean),
				]
			: [''];
	const hasDir =
		command.includes('/') || (platform === 'win32' && command.includes('\\'));
	const dirs = hasDir
		? [cwd]
		: (env[pathKey(env, platform)] ?? '')
				.split(pathMod.delimiter)
				.filter(Boolean);
	for (const dir of dirs) {
		const base = pathMod.resolve(dir, command);
		for (const ext of exts) {
			const candidate = base + ext;
			if (
				platform === 'win32' &&
				ext === '' &&
				!/\.[A-Za-z0-9]+$/.test(command)
			)
				continue;
			if (
				isFile(candidate) &&
				(platform === 'win32' || isExecutable(candidate))
			)
				return candidate;
		}
	}
	return undefined;
}

/**
 * Reads the JavaScript entry an npm or pnpm `.cmd` shim points at. Both
 * generators (cmd-shim) write the target as `"%~dp0\<relative path>"`.
 */
export function shimTarget(
	cmdFile: string,
	content: string,
): string | undefined {
	const m = /"%~?dp0%?\\?([^"%]+?\.[cm]?js)"/i.exec(content);
	if (!m) return undefined;
	return path.win32.resolve(path.win32.dirname(cmdFile), m[1]);
}

/**
 * Turns argv into something `spawn` can run WITHOUT a shell on every platform.
 * On Windows a `.cmd`/`.bat` shim cannot be spawned without a shell, so an npm
 * or pnpm shim is resolved to its JavaScript entry, run with this Node.
 */
export type ResolveOptions = {
	env: Env;
	platform?: NodeJS.Platform;
	cwd?: string;
	readFile?: (p: string) => string;
	which?: (command: string) => string | undefined;
};

export function resolveCommand(
	argv: readonly string[],
	options: ResolveOptions,
): ResolvedCommand {
	const platform = options.platform ?? process.platform;
	const cwd = options.cwd ?? process.cwd();
	const readFile = options.readFile ?? ((p: string) => readFileSync(p, 'utf8'));
	const find =
		options.which ?? ((c: string) => which(c, options.env, platform, cwd));
	const [command, ...args] = argv;
	if (!command) throw new LocalupError('no command given');
	if (platform !== 'win32') return {file: command, args};
	const found = find(command);
	if (!found) return {file: command, args};
	if (/\.(cmd|bat)$/i.test(found)) {
		const target = shimTarget(found, readFile(found));
		if (!target) {
			throw new LocalupError(
				`${found} is a batch file that is not an npm/pnpm shim; localup runs commands without a shell, so give it an executable or a Node script`,
			);
		}
		return {file: process.execPath, args: [target, ...args]};
	}
	if (/\.[cm]?js$/i.test(found)) {
		return {file: process.execPath, args: [found, ...args]};
	}
	return {file: found, args};
}

/** PATH with `dirs` in front. */
export function withPathPrefix(
	env: Env,
	dirs: string[],
	platform: NodeJS.Platform = process.platform,
): Env {
	const key = pathKey(env, platform);
	const delimiter = platform === 'win32' ? ';' : ':';
	const existing = dirs.filter((d) => existsSync(d));
	if (existing.length === 0) return env;
	const current = env[key];
	return {
		...env,
		[key]: [...existing, ...(current ? [current] : [])].join(delimiter),
	};
}

export type RunResult = {code: number; signal?: NodeJS.Signals};

/**
 * Runs a command attached to this terminal and resolves with its exit status (`pnpm stop`, from
 * `stop` and `reset`). Ctrl-C reaches the child from the terminal; localup only waits for it.
 */
export function runInherit(
	argv: readonly string[],
	options: {cwd: string; env: Env},
): Promise<RunResult> {
	const {file, args} = resolveCommand(argv, {
		env: options.env,
		cwd: options.cwd,
	});
	return new Promise((resolve, reject) => {
		const child = spawn(file, args, {
			cwd: options.cwd,
			env: options.env as NodeJS.ProcessEnv,
			stdio: 'inherit',
		});
		// The terminal delivers Ctrl-C to the whole foreground group, the child
		// included: localup only waits for the child to finish.
		const ignore = () => {};
		process.on('SIGINT', ignore);
		child.once('error', (err) => {
			process.off('SIGINT', ignore);
			const e = err as NodeJS.ErrnoException;
			reject(
				e.code === 'ENOENT'
					? new LocalupError(`command not found: ${argv[0]}`)
					: err,
			);
		});
		child.once('exit', (code, signal) => {
			process.off('SIGINT', ignore);
			resolve({code: code ?? 1, signal: signal ?? undefined});
		});
	});
}

/**
 * Runs a command as a child for {@link handOver} (Windows, or Node older than 22.15) and resolves
 * with its status. The child stays in this process group: the terminal delivers Ctrl-C (and, on
 * POSIX, a hangup; on Windows, Ctrl-Break) to the whole group, the child included, so localup only
 * waits those out; it forwards SIGTERM, which is sent to it alone. Its handlers are removed once
 * the child has exited, so {@link exitAs} can die of the child's signal.
 */
export function runAsChild(
	argv: readonly string[],
	options: {cwd: string; env: Env},
): Promise<RunResult> {
	const {file, args} = resolveCommand(argv, {
		env: options.env,
		cwd: options.cwd,
	});
	return new Promise((resolve, reject) => {
		const child = spawn(file, args, {
			cwd: options.cwd,
			env: options.env as NodeJS.ProcessEnv,
			stdio: 'inherit',
		});
		const wait = () => {};
		const forward = () => child.kill('SIGTERM');
		const waited: NodeJS.Signals[] =
			process.platform === 'win32'
				? ['SIGINT', 'SIGBREAK']
				: ['SIGINT', 'SIGHUP'];
		for (const s of waited) process.on(s, wait);
		if (process.platform !== 'win32') process.on('SIGTERM', forward);
		const cleanup = () => {
			for (const s of waited) process.off(s, wait);
			process.off('SIGTERM', forward);
		};
		child.once('error', (err) => {
			cleanup();
			const e = err as NodeJS.ErrnoException;
			reject(
				e.code === 'ENOENT'
					? new LocalupError(`command not found: ${argv[0]}`)
					: err,
			);
		});
		child.once('exit', (code, signal) => {
			cleanup();
			resolve({code: code ?? 1, signal: signal ?? undefined});
		});
	});
}

/**
 * Ends this process as a command it ran ended: with its exit code, or by the same signal when it
 * died of one (so a parent sees what the command saw), after removing every handler of that signal.
 */
export function exitAs(status: number | NodeJS.Signals): void {
	if (typeof status === 'number') {
		process.exitCode = status;
		return;
	}
	// Adding then removing a listener puts the signal back to its default disposition, even one
	// Node starts with ignored (SIGPIPE, SIGXFSZ). SIGKILL and SIGSTOP take no listener (and are
	// never ignored), so adding one throws.
	try {
		process.on(status, () => {});
	} catch {
		// Nothing to undo.
	}
	process.removeAllListeners(status);
	// Where the signal is not delivered at once, exit as a shell reports a death by signal.
	process.exitCode = 128 + (osConstants.signals[status] ?? 0);
	try {
		process.kill(process.pid, status);
	} catch {
		// Not a signal this platform can send: the exit code above stands.
	}
}

/** True where {@link handOver} replaces this process: Linux and macOS, Node >= 22.15. */
export function canReplaceProcess(): boolean {
	return process.platform !== 'win32' && typeof process.execve === 'function';
}

/** Waits until everything written to stdout and stderr so far is flushed. */
function flushOutput(): Promise<void> {
	const flush = (stream: NodeJS.WriteStream) =>
		new Promise<void>((resolve) => stream.write('', () => resolve()));
	return Promise.all([flush(process.stdout), flush(process.stderr)]).then(
		() => undefined,
	);
}

/**
 * Hands this process over to a command for good. Where the platform allows it
 * (see {@link canReplaceProcess}) the command REPLACES this Node process
 * (`process.execve`: same pid, nothing of localup left in memory, signals go
 * straight to the command) and this function never returns. Elsewhere
 * (Windows, older Node, a command not found on PATH) it runs the command as a
 * child with {@link runAsChild} and resolves with its status; the caller ends
 * with {@link exitAs}. `replace: false` forces the child path (tests).
 */
export async function handOver(
	argv: readonly string[],
	options: {cwd: string; env: Env},
	replace = canReplaceProcess(),
): Promise<RunResult> {
	const [command, ...args] = argv;
	if (!command) throw new LocalupError('no command given');
	if (replace) {
		// From the command's folder, so a relative PATH entry resolves as it will for the command.
		process.chdir(options.cwd);
		const file = which(command, options.env, process.platform, options.cwd);
		if (file) {
			await flushOutput();
			// Node puts a stdout or stderr PIPE in non-blocking mode once it has used it, and that flag
			// belongs to the open file, so it would survive execve: a command writing to a full pipe
			// would then get EAGAIN. Put both back to blocking (a terminal and a file already are).
			for (const stream of [process.stdout, process.stderr]) {
				(
					stream as unknown as {
						_handle?: {setBlocking?: (b: boolean) => unknown};
					}
				)._handle?.setBlocking?.(true);
			}
			// Node starts with SIGPIPE and SIGXFSZ ignored, and an ignored signal
			// stays ignored across execve: adding then removing a listener puts
			// them back to their default for the command.
			const noop = () => {};
			for (const signal of ['SIGPIPE', 'SIGXFSZ'] as const) {
				process.on(signal, noop);
				process.off(signal, noop);
			}
			const env: Record<string, string> = {};
			for (const [k, v] of Object.entries(options.env))
				if (v !== undefined) env[k] = v;
			process.execve!(file, [command, ...args], env);
		}
	}
	return runAsChild(argv, options);
}

/** Runs a command and captures its stdout; stderr goes to this terminal. */
export function runCapture(
	argv: readonly string[],
	options: {cwd: string; env: Env},
): Promise<{code: number; stdout: string}> {
	const {file, args} = resolveCommand(argv, {
		env: options.env,
		cwd: options.cwd,
	});
	return new Promise((resolve, reject) => {
		const child = spawn(file, args, {
			cwd: options.cwd,
			env: options.env as NodeJS.ProcessEnv,
			stdio: ['ignore', 'pipe', 'inherit'],
		});
		let stdout = '';
		child.stdout.setEncoding('utf8');
		child.stdout.on('data', (d: string) => (stdout += d));
		child.once('error', (err) => {
			const e = err as NodeJS.ErrnoException;
			reject(
				e.code === 'ENOENT'
					? new LocalupError(`command not found: ${argv[0]}`)
					: err,
			);
		});
		child.once('close', (code) => resolve({code: code ?? 1, stdout}));
	});
}

/** Lists the running (not exited) zellij sessions; empty when zellij is absent. */
export function zellijSessions(env: Env): string[] {
	let resolved: ResolvedCommand;
	try {
		resolved = resolveCommand(['zellij', 'list-sessions', '--no-formatting'], {
			env,
		});
	} catch {
		return [];
	}
	const result = spawnSync(resolved.file, resolved.args, {
		env: env as NodeJS.ProcessEnv,
		encoding: 'utf8',
		timeout: 10000,
		stdio: ['ignore', 'pipe', 'ignore'],
	});
	if (result.error || typeof result.stdout !== 'string') return [];
	return result.stdout
		.split('\n')
		.map((l) => l.trim())
		.filter((l) => l !== '' && !/EXITED/.test(l))
		.map((l) => l.split(/\s+/)[0]);
}
