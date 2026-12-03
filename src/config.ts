import {invalidValueReason, isValidName, LocalupError} from './envfile.js';

export type Mode = 'fresh' | 'persistent';
export const MODES: readonly Mode[] = ['fresh', 'persistent'];

/** Names the core itself writes to `.localup/env`. */
export const CORE_NAMES: readonly string[] = ['DEV_SESSION', 'STATE_DIR'];

/**
 * Names a configured or generated variable may not use either: LOCALUP_MODE is
 * given to the generation command only and never written to `.localup/env`;
 * LDENV_EXTRA_FILES (ldenv 0.8+), every other `LDENV_*` name and
 * ENV_EXTRA_FILES (ldenv 0.7) are ldenv's own control variables.
 */
export const RESERVED_NAMES: readonly string[] = [
	'LOCALUP_MODE',
	'LDENV_EXTRA_FILES',
	'ENV_EXTRA_FILES',
];

/** Every name with this prefix is ldenv's. */
export const RESERVED_PREFIX = 'LDENV_';

export function isReservedName(name: string): boolean {
	return RESERVED_NAMES.includes(name) || name.startsWith(RESERVED_PREFIX);
}

export type LocalupConfig = {
	generation?: {
		/** argv of the generation command, run once per new generation. */
		command?: string[];
		/** A file that must exist in a persistent generation for it to be reused. */
		reuseIfExists?: string;
	};
	modes: Record<Mode, Record<string, string>>;
};

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function refuseUnknownKeys(
	obj: Record<string, unknown>,
	allowed: string[],
	where: string,
	source: string,
): void {
	for (const key of Object.keys(obj)) {
		if (!allowed.includes(key)) {
			throw new LocalupError(
				`${source}: unknown field ${where}${key} (allowed: ${allowed.join(', ')})`,
			);
		}
	}
}

/**
 * Validates the content of `dev/localup.json` (already JSON-parsed). `portNames`
 * are the names of `dev/ports.env`: a mode variable may not reuse one of them
 * nor a core name.
 */
export function parseConfig(
	raw: unknown,
	portNames: readonly string[],
	source = 'dev/localup.json',
): LocalupConfig {
	const config: LocalupConfig = {modes: {fresh: {}, persistent: {}}};
	if (raw === undefined) return config;
	if (!isPlainObject(raw)) {
		throw new LocalupError(`${source}: must be a JSON object`);
	}
	refuseUnknownKeys(raw, ['$schema', 'generation', 'modes'], '', source);

	if (raw.generation !== undefined) {
		const g = raw.generation;
		if (!isPlainObject(g)) {
			throw new LocalupError(`${source}: generation must be an object`);
		}
		refuseUnknownKeys(g, ['command', 'reuseIfExists'], 'generation.', source);
		config.generation = {};
		if (g.command !== undefined) {
			if (
				!Array.isArray(g.command) ||
				g.command.length === 0 ||
				!g.command.every((a) => typeof a === 'string' && a !== '')
			) {
				throw new LocalupError(
					`${source}: generation.command must be a non-empty array of non-empty strings (argv, run without a shell)`,
				);
			}
			config.generation.command = g.command as string[];
		}
		if (g.reuseIfExists !== undefined) {
			const r = g.reuseIfExists;
			if (
				typeof r !== 'string' ||
				r === '' ||
				r.startsWith('/') ||
				r.startsWith('\\') ||
				/^[A-Za-z]:/.test(r) ||
				r.split(/[\\/]/).includes('..')
			) {
				throw new LocalupError(
					`${source}: generation.reuseIfExists must be a path relative to the generation directory, without ".."`,
				);
			}
			config.generation.reuseIfExists = r;
		}
	}

	if (raw.modes !== undefined) {
		if (!isPlainObject(raw.modes)) {
			throw new LocalupError(`${source}: modes must be an object`);
		}
		refuseUnknownKeys(raw.modes, [...MODES], 'modes.', source);
		for (const mode of MODES) {
			const m = raw.modes[mode];
			if (m === undefined) continue;
			if (!isPlainObject(m)) {
				throw new LocalupError(`${source}: modes.${mode} must be an object`);
			}
			refuseUnknownKeys(m, ['env'], `modes.${mode}.`, source);
			if (m.env === undefined) continue;
			if (!isPlainObject(m.env)) {
				throw new LocalupError(
					`${source}: modes.${mode}.env must be an object of string values`,
				);
			}
			for (const [name, value] of Object.entries(m.env)) {
				const where = `${source}: modes.${mode}.env.${name}`;
				if (!isValidName(name)) {
					throw new LocalupError(`${where}: invalid variable name`);
				}
				if (typeof value !== 'string') {
					throw new LocalupError(`${where}: must be a string`);
				}
				const reason = invalidValueReason(value);
				if (reason) throw new LocalupError(`${where}: ${reason}`);
				assertNotReserved(name, portNames, where);
				config.modes[mode][name] = value;
			}
		}
	}
	return config;
}

/** Refuses a configured variable that would shadow a port of `dev/ports.env` or a core name. */
export function assertNotReserved(
	name: string,
	portNames: readonly string[],
	where: string,
): void {
	if (portNames.includes(name)) {
		throw new LocalupError(
			`${where}: ${name} is a port name of dev/ports.env; a configured variable cannot set it`,
		);
	}
	if (CORE_NAMES.includes(name)) {
		throw new LocalupError(
			`${where}: ${name} is set by localup itself; a configured variable cannot set it`,
		);
	}
	if (isReservedName(name)) {
		throw new LocalupError(
			`${where}: ${name} is reserved (LOCALUP_MODE is never written to .localup/env; LDENV_* names and ENV_EXTRA_FILES are ldenv's); a configured variable cannot set it`,
		);
	}
}
