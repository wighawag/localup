/**
 * Readers and writers for the dotenv-format files localup handles.
 *
 * The rules are deliberately narrower than dotenv's, so localup's reader and
 * ldenv (dotenv + dotenv-expand) always agree on what a file means:
 * - `dev/ports.env`: only `NAME=<integer>` lines, blank lines and `#` comments;
 *   no quotes, no `export`, no references; a name appears once.
 * - variable files (a generation command's output, `.localup/env`): the same
 *   line shape, but a value may be any text without quotes, references (`$`),
 *   `#` (dotenv would cut the value there) or leading/trailing spaces (dotenv
 *   would trim them).
 */

export class LocalupError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'LocalupError';
	}
}

export type EnvEntry = {name: string; value: string};

const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function isValidName(name: string): boolean {
	return NAME_RE.test(name);
}

/** Returns why `value` cannot be written as a plain dotenv value, or undefined when it can. */
export function invalidValueReason(value: string): string | undefined {
	if (/[\r\n]/.test(value)) return 'a value cannot span lines';
	if (/["'`]/.test(value)) return 'no quotes';
	if (value.includes('$')) return 'no references ($)';
	if (value.includes('#')) return 'no # in a value (dotenv would cut it there)';
	if (value !== value.trim())
		return 'no leading or trailing spaces in a value (dotenv would trim them)';
	return undefined;
}

type LineRule = 'port' | 'value';

function parseLines(text: string, source: string, rule: LineRule): EnvEntry[] {
	const entries: EnvEntry[] = [];
	const seen = new Set<string>();
	const lines = text.split('\n');
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i].replace(/\r$/, '');
		const where = `${source}:${i + 1}`;
		const trimmed = line.trim();
		if (trimmed === '' || trimmed.startsWith('#')) continue;
		if (/^\s*export\s/.test(line)) {
			throw new LocalupError(`${where}: no "export" (format: NAME=VALUE)`);
		}
		const eq = line.indexOf('=');
		if (eq < 0) {
			throw new LocalupError(`${where}: expected NAME=VALUE, got "${line}"`);
		}
		const name = line.slice(0, eq);
		const value = line.slice(eq + 1);
		if (!isValidName(name)) {
			throw new LocalupError(
				`${where}: invalid name "${name}" (letters, digits and _, not starting with a digit, no spaces around =)`,
			);
		}
		if (seen.has(name)) {
			throw new LocalupError(`${where}: ${name} appears more than once`);
		}
		seen.add(name);
		if (rule === 'port') {
			if (/["'`]/.test(value)) throw new LocalupError(`${where}: no quotes`);
			if (value.includes('$'))
				throw new LocalupError(`${where}: no references ($)`);
			if (!/^[0-9]+$/.test(value)) {
				throw new LocalupError(
					`${where}: ${name} must be an integer port, got "${value}"`,
				);
			}
			const port = Number(value);
			if (port < 1 || port > 65535) {
				throw new LocalupError(
					`${where}: ${name}=${value} is not a port (1 to 65535)`,
				);
			}
		} else {
			const reason = invalidValueReason(value);
			if (reason) throw new LocalupError(`${where}: ${name}: ${reason}`);
		}
		entries.push({name, value});
	}
	return entries;
}

/** Parses `dev/ports.env`. Returns the names in file order with their default ports. */
export function parsePortsEnv(
	text: string,
	source = 'dev/ports.env',
): {name: string; port: number}[] {
	return parseLines(text, source, 'port').map((e) => ({
		name: e.name,
		port: Number(e.value),
	}));
}

/** Parses a `KEY=VALUE` variable file (a generation command's output, `.localup/env`). */
export function parseVarsEnv(text: string, source: string): EnvEntry[] {
	return parseLines(text, source, 'value');
}

/** Formats entries as dotenv lines (no `export`, no quotes). Values must be valid. */
export function formatEnv(entries: EnvEntry[], header?: string): string {
	const lines: string[] = [];
	if (header) for (const h of header.split('\n')) lines.push(`# ${h}`);
	for (const {name, value} of entries) {
		const reason = invalidValueReason(value);
		if (reason) {
			throw new LocalupError(`cannot write ${name}="${value}": ${reason}`);
		}
		lines.push(`${name}=${value}`);
	}
	return lines.join('\n') + '\n';
}
