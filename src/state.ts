import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {MODES, type Mode} from './config.js';
import {
	LocalupError,
	parsePortsEnv,
	parseVarsEnv,
	type EnvEntry,
} from './envfile.js';
import type {StoredPorts} from './ports.js';

/** The files of a checkout that localup reads and writes. */
export class Checkout {
	readonly portsEnvFile: string;
	readonly configFile: string;
	readonly dir: string;
	readonly envFile: string;
	readonly portsFile: string;
	readonly modeFile: string;
	readonly lockFile: string;
	readonly stateDir: string;

	constructor(readonly root: string) {
		this.portsEnvFile = path.join(root, 'dev', 'ports.env');
		this.configFile = path.join(root, 'dev', 'localup.json');
		this.dir = path.join(root, '.localup');
		this.envFile = path.join(this.dir, 'env');
		this.portsFile = path.join(this.dir, 'ports.json');
		this.modeFile = path.join(this.dir, 'mode');
		this.lockFile = path.join(this.dir, 'lock.json');
		this.stateDir = path.join(this.dir, 'state');
	}

	readPorts(): {name: string; port: number}[] {
		if (!existsSync(this.portsEnvFile)) {
			throw new LocalupError(
				`${this.portsEnvFile} not found: this repository has not adopted the dev/ports.env convention`,
			);
		}
		return parsePortsEnv(
			readFileSync(this.portsEnvFile, 'utf8'),
			'dev/ports.env',
		);
	}

	readConfigJson(): unknown {
		if (!existsSync(this.configFile)) return undefined;
		const text = readFileSync(this.configFile, 'utf8');
		try {
			return JSON.parse(text);
		} catch (e) {
			throw new LocalupError(
				`dev/localup.json: invalid JSON (${(e as Error).message})`,
			);
		}
	}

	/** Creates `.localup/` with its own `.gitignore` of `*`, so no repo needs an ignore entry. */
	ensureDir(): void {
		mkdirSync(this.dir, {recursive: true});
		const ignore = path.join(this.dir, '.gitignore');
		if (!existsSync(ignore)) writeFileSync(ignore, '*\n');
	}

	readMode(): Mode | undefined {
		if (!existsSync(this.modeFile)) return undefined;
		const mode = readFileSync(this.modeFile, 'utf8').trim();
		return (MODES as readonly string[]).includes(mode)
			? (mode as Mode)
			: undefined;
	}

	writeMode(mode: Mode): void {
		writeAtomic(this.modeFile, mode + '\n');
	}

	readStoredPorts(): StoredPorts | undefined {
		const raw = readJson(this.portsFile);
		if (
			!raw ||
			typeof raw.base !== 'number' ||
			typeof raw.ports !== 'object' ||
			raw.ports === null
		) {
			return undefined;
		}
		return raw as StoredPorts;
	}

	writeStoredPorts(stored: StoredPorts): void {
		writeAtomic(this.portsFile, JSON.stringify(stored, null, 2) + '\n');
	}

	/** The entries of `.localup/env`, or undefined when it does not exist. */
	readEnv(): EnvEntry[] | undefined {
		if (!existsSync(this.envFile)) return undefined;
		return parseVarsEnv(readFileSync(this.envFile, 'utf8'), '.localup/env');
	}

	writeEnv(content: string): void {
		writeAtomic(this.envFile, content);
	}

	readLock(): Lock | undefined {
		const raw = readJson(this.lockFile);
		if (
			!raw ||
			typeof raw.pid !== 'number' ||
			typeof raw.session !== 'string' ||
			(raw.pidStart !== undefined && typeof raw.pidStart !== 'string')
		) {
			return undefined;
		}
		return raw as Lock;
	}

	/** Creates the lock file exclusively; false when it already exists. */
	createLock(lock: Lock): boolean {
		this.ensureDir();
		try {
			writeFileSync(this.lockFile, JSON.stringify(lock, null, 2) + '\n', {
				flag: 'wx',
			});
			return true;
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
			throw e;
		}
	}

	writeLock(lock: Lock): void {
		writeAtomic(this.lockFile, JSON.stringify(lock, null, 2) + '\n');
	}

	releaseLock(): void {
		rmSync(this.lockFile, {force: true});
	}

	generationDir(name: string): string {
		return path.join(this.stateDir, name);
	}

	/** Every directory under `.localup/state/`, oldest first. */
	listGenerations(): Generation[] {
		if (!existsSync(this.stateDir)) return [];
		const names = readdirSync(this.stateDir, {withFileTypes: true})
			.filter((d) => d.isDirectory())
			.map((d) => d.name)
			.sort(compareGenerationNames);
		return names.map((name) => this.readGeneration(name));
	}

	readGeneration(name: string): Generation {
		const dir = this.generationDir(name);
		const modeFile = path.join(dir, 'mode');
		let mode: Mode | undefined;
		if (existsSync(modeFile)) {
			const m = readFileSync(modeFile, 'utf8').trim();
			if ((MODES as readonly string[]).includes(m)) mode = m as Mode;
		}
		return {name, dir, mode, complete: mode !== undefined};
	}

	readGenerationVars(name: string): EnvEntry[] {
		const file = path.join(this.generationDir(name), 'generation.env');
		if (!existsSync(file)) return [];
		return parseVarsEnv(readFileSync(file, 'utf8'), `${name}/generation.env`);
	}

	/** The generation `.localup/env` points at (its STATE_DIR), when it still exists. */
	currentGenerationName(): string | undefined {
		let entries: EnvEntry[] | undefined;
		try {
			entries = this.readEnv();
		} catch {
			return undefined;
		}
		const stateDir = entries?.find((e) => e.name === 'STATE_DIR')?.value;
		if (!stateDir) return undefined;
		if (path.resolve(path.dirname(stateDir)) !== path.resolve(this.stateDir)) {
			return undefined;
		}
		const name = path.basename(stateDir);
		return existsSync(this.generationDir(name)) ? name : undefined;
	}
}

export type Generation = {
	name: string;
	dir: string;
	mode?: Mode;
	/** A generation is complete once its `mode` file is written, after its variables. */
	complete: boolean;
};

export type Lock = {
	session: string;
	mode: Mode;
	ports: Record<string, number>;
	generation: string;
	pid: number;
	startedAt: string;
	/**
	 * When the process `pid` names started (Linux: boot id and start ticks; macOS: `ps` start
	 * time), so a reused pid is told apart; absent on Windows and in a localup 0.1.1 lock.
	 */
	pidStart?: string;
};

/** Generation names are `YYYYMMDDTHHMMSSZ` with an optional `-<n>` suffix. */
export function compareGenerationNames(a: string, b: string): number {
	const [aBase, aN] = splitSuffix(a);
	const [bBase, bN] = splitSuffix(b);
	if (aBase !== bBase) return aBase < bBase ? -1 : 1;
	return aN - bN;
}

function splitSuffix(name: string): [string, number] {
	const m = /^(.*)-(\d+)$/.exec(name);
	return m ? [m[1], Number(m[2])] : [name, 1];
}

export function generationStamp(date: Date): string {
	return date
		.toISOString()
		.replace(/[-:]/g, '')
		.replace(/\.\d+Z$/, 'Z');
}

export function lastPersistent(
	generations: Generation[],
): Generation | undefined {
	return [...generations]
		.reverse()
		.find((g) => g.complete && g.mode === 'persistent');
}

/** Writes through a temporary file and a rename, so a reader never sees half a file. */
export function writeAtomic(file: string, content: string): void {
	mkdirSync(path.dirname(file), {recursive: true});
	const tmp = `${file}.${process.pid}.tmp`;
	writeFileSync(tmp, content);
	renameSync(tmp, file);
}

function readJson(file: string): Record<string, unknown> | undefined {
	if (!existsSync(file)) return undefined;
	try {
		const v = JSON.parse(readFileSync(file, 'utf8'));
		return typeof v === 'object' && v !== null ? v : undefined;
	} catch {
		return undefined;
	}
}

/** Total size in bytes of the files under `dir` (symbolic links not followed). */
export function directorySize(dir: string): number {
	let total = 0;
	let entries: string[];
	try {
		const st = lstatSync(dir);
		if (!st.isDirectory()) return st.size;
		entries = readdirSync(dir);
	} catch {
		return 0;
	}
	for (const e of entries) total += directorySize(path.join(dir, e));
	return total;
}

export function formatSize(bytes: number): string {
	const units = ['B', 'KB', 'MB', 'GB', 'TB'];
	let v = bytes;
	let i = 0;
	while (v >= 1024 && i < units.length - 1) {
		v /= 1024;
		i++;
	}
	return `${i === 0 ? v : v.toFixed(1)} ${units[i]}`;
}
