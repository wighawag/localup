import {createServer, type Server} from 'node:net';
import {afterEach, describe, expect, it} from 'vitest';
import {
	allocatePorts,
	bindProbe,
	DEFAULT_PORT_RANGE,
	findFreeBlock,
	hashedBase,
	parsePortRange,
} from '../src/ports.js';

const NAMES = ['PORT_RPC', 'PORT_NODE', 'PORT_FAUCET', 'PORT_WEB'];

function probe(taken: Set<number> = new Set(), probed: number[] = []) {
	return async (port: number) => {
		probed.push(port);
		return !taken.has(port);
	};
}

describe('port allocation', () => {
	it('derives the block start from a hash of the checkout path, inside 20000 to 39999', () => {
		const a = hashedBase('/home/me/dev/project', 4, DEFAULT_PORT_RANGE);
		expect(a).toBe(hashedBase('/home/me/dev/project', 4, DEFAULT_PORT_RANGE));
		expect(a).toBeGreaterThanOrEqual(20000);
		expect(a + 3).toBeLessThanOrEqual(39999);
		expect(
			hashedBase('/home/me/dev/project-2', 4, DEFAULT_PORT_RANGE),
		).not.toBe(a);
	});

	it('gives one port per name, consecutive, in dev/ports.env order', async () => {
		const probed: number[] = [];
		const {stored, moved} = await allocatePorts({
			root: '/home/me/dev/project',
			names: NAMES,
			range: DEFAULT_PORT_RANGE,
			isFree: probe(new Set(), probed),
		});
		const base = hashedBase('/home/me/dev/project', 4, DEFAULT_PORT_RANGE);
		expect(stored).toEqual({
			base,
			ports: {
				PORT_RPC: base,
				PORT_NODE: base + 1,
				PORT_FAUCET: base + 2,
				PORT_WEB: base + 3,
			},
		});
		expect(moved).toBeUndefined();
		expect(probed).toEqual([base, base + 1, base + 2, base + 3]);
	});

	it('reuses the stored block while every port of it is free', async () => {
		const previous = {base: 30000, ports: {}};
		const {stored, moved} = await allocatePorts({
			root: '/x',
			names: NAMES,
			previous,
			range: DEFAULT_PORT_RANGE,
			isFree: probe(),
		});
		expect(stored.base).toBe(30000);
		expect(stored.ports.PORT_WEB).toBe(30003);
		expect(moved).toBeUndefined();
	});

	it('moves the block past a taken port and reports the move', async () => {
		const {stored, moved} = await allocatePorts({
			root: '/x',
			names: NAMES,
			previous: {base: 30000, ports: {}},
			range: DEFAULT_PORT_RANGE,
			isFree: probe(new Set([30002])),
		});
		expect(stored.base).toBe(30003);
		expect(moved).toEqual({from: 30000, to: 30003});
	});

	it('wraps around to the start of the range', async () => {
		const range = {min: 100, max: 109};
		const base = await findFreeBlock(107, 3, range, probe(new Set([108])));
		// 107 is clamped to 107 (last possible base); 108 taken; wraps to 100.
		expect(base).toBe(100);
	});

	it('never probes a port outside the range, and fails when no block is free', async () => {
		const range = {min: 8620, max: 8629};
		const probed: number[] = [];
		const taken = new Set([8621, 8624, 8627]);
		await expect(
			findFreeBlock(8620, 3, range, probe(taken, probed)),
		).rejects.toThrow(/no block of 3 free ports/);
		expect(probed.every((p) => p >= 8620 && p <= 8629)).toBe(true);
	});

	it('refuses a block larger than the range', async () => {
		await expect(
			findFreeBlock(1, 5, {min: 1, max: 3}, probe()),
		).rejects.toThrow(/cannot fit/);
	});

	it('parses LOCALUP_PORT_RANGE', () => {
		expect(parsePortRange('8620-8629')).toEqual({min: 8620, max: 8629});
		expect(() => parsePortRange('8629-8620')).toThrow();
		expect(() => parsePortRange('abc')).toThrow();
	});
});

describe('the real bind probe (ports 8620 to 8629 only)', () => {
	let server: Server | undefined;
	afterEach(async () => {
		await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
		server = undefined;
	});

	it('sees a listening port as taken and a free one as free', async () => {
		server = createServer();
		await new Promise<void>((r) =>
			server!.listen({port: 8621, host: '127.0.0.1'}, r),
		);
		expect(await bindProbe(8621)).toBe(false);
		expect(await bindProbe(8622)).toBe(true);
	});
});
