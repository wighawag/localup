import {createHash} from 'node:crypto';
import {createServer} from 'node:net';
import {LocalupError} from './envfile.js';

export type PortRange = {min: number; max: number};

/** The range a checkout's block of ports is taken from. */
export const DEFAULT_PORT_RANGE: PortRange = {min: 20000, max: 39999};

/** Answers whether a port can be bound right now. Injected so tests never probe real ports. */
export type PortProbe = (port: number) => Promise<boolean>;

/** The stored allocation, `.localup/ports.json`. */
export type StoredPorts = {base: number; ports: Record<string, number>};

export function pathHash(absolutePath: string): string {
	// Windows paths are case-insensitive: the same checkout must hash the same.
	const key =
		process.platform === 'win32' ? absolutePath.toLowerCase() : absolutePath;
	return createHash('sha256').update(key).digest('hex');
}

/** The first port of the block the hash of `absolutePath` points to. */
export function hashedBase(
	absolutePath: string,
	count: number,
	range: PortRange,
): number {
	const slots = range.max - range.min + 1 - count + 1;
	if (count < 1 || slots < 1) {
		throw new LocalupError(
			`cannot fit ${count} ports in ${range.min} to ${range.max}`,
		);
	}
	const n = parseInt(pathHash(absolutePath).slice(0, 12), 16);
	return range.min + (n % slots);
}

export function parsePortRange(text: string): PortRange {
	const m = /^\s*(\d+)\s*-\s*(\d+)\s*$/.exec(text);
	if (!m)
		throw new LocalupError(`invalid port range "${text}" (expected MIN-MAX)`);
	const range = {min: Number(m[1]), max: Number(m[2])};
	if (range.min < 1 || range.max > 65535 || range.min > range.max) {
		throw new LocalupError(`invalid port range "${text}"`);
	}
	return range;
}

/**
 * Finds a block of `count` consecutive free ports, starting the search at
 * `start` and wrapping inside `range`. Returns the block's first port.
 */
export async function findFreeBlock(
	start: number,
	count: number,
	range: PortRange,
	isFree: PortProbe,
): Promise<number> {
	const lastBase = range.max - count + 1;
	if (lastBase < range.min) {
		throw new LocalupError(
			`cannot fit ${count} ports in ${range.min} to ${range.max}`,
		);
	}
	const first = Math.min(Math.max(start, range.min), lastBase);
	let base = first;
	let wrapped = false;
	while (!(wrapped && base >= first)) {
		let takenAt = -1;
		for (let p = base; p < base + count; p++) {
			if (!(await isFree(p))) {
				takenAt = p;
				break;
			}
		}
		if (takenAt < 0) return base;
		// Skip past the taken port: no block containing it can be free.
		const next = takenAt + 1;
		if (next > lastBase) {
			if (wrapped) break;
			wrapped = true;
			base = range.min;
		} else {
			base = next;
		}
	}
	throw new LocalupError(
		`no block of ${count} free ports in ${range.min} to ${range.max}`,
	);
}

export type Allocation = {
	stored: StoredPorts;
	/** Set when a previous allocation existed and the block moved. */
	moved?: {from: number; to: number};
};

/**
 * Allocates (first start) or rechecks (later starts) the checkout's block:
 * the stored block is reused while every port of it is free, otherwise the
 * next free block is chosen. `names` are the names of `dev/ports.env`, in file
 * order; port i of the block goes to name i.
 */
export async function allocatePorts(options: {
	root: string;
	names: readonly string[];
	previous?: StoredPorts;
	range: PortRange;
	isFree: PortProbe;
}): Promise<Allocation> {
	const {root, names, previous, range, isFree} = options;
	const count = names.length;
	if (count === 0) {
		return {stored: {base: range.min, ports: {}}};
	}
	const lastBase = range.max - count + 1;
	const start =
		previous && previous.base >= range.min && previous.base <= lastBase
			? previous.base
			: hashedBase(root, count, range);
	const base = await findFreeBlock(start, count, range, isFree);
	const ports: Record<string, number> = {};
	names.forEach((name, i) => (ports[name] = base + i));
	const stored = {base, ports};
	if (previous && previous.base !== base) {
		return {stored, moved: {from: previous.base, to: base}};
	}
	return {stored};
}

function tryListen(port: number, host?: string): Promise<boolean> {
	return new Promise((resolve) => {
		const server = createServer();
		server.unref();
		server.once('error', () => resolve(false));
		server.listen({port, host, exclusive: true}, () => {
			server.close(() => resolve(true));
		});
	});
}

function tryListen6(port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const server = createServer();
		server.unref();
		server.once('error', (e: NodeJS.ErrnoException) =>
			// No IPv6 loopback on this machine: nothing can listen there either.
			resolve(e.code === 'EADDRNOTAVAIL' || e.code === 'EAFNOSUPPORT'),
		);
		server.listen({port, host: '::1', exclusive: true}, () => {
			server.close(() => resolve(true));
		});
	});
}

/**
 * The real probe: a port is free when it can be bound on the IPv4 loopback,
 * the IPv6 loopback and the unspecified address.
 */
export const bindProbe: PortProbe = async (port) => {
	if (!(await tryListen(port, '127.0.0.1'))) return false;
	if (!(await tryListen6(port))) return false;
	return tryListen(port);
};
