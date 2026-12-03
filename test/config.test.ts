import {describe, expect, it} from 'vitest';
import {parseConfig} from '../src/config.js';

const PORTS = ['PORT_RPC', 'PORT_NODE'];

describe('dev/localup.json reader', () => {
	it('gives an empty configuration when the file is absent', () => {
		expect(parseConfig(undefined, PORTS)).toEqual({
			modes: {fresh: {}, persistent: {}},
		});
	});

	it('reads the template configuration', () => {
		const config = parseConfig(
			{
				generation: {
					command: ['localup-ethereum', 'chain-id'],
					reuseIfExists: 'anvil-state.json',
				},
				modes: {persistent: {env: {DEV_NODE: 'anvil'}}},
			},
			PORTS,
		);
		expect(config).toEqual({
			generation: {
				command: ['localup-ethereum', 'chain-id'],
				reuseIfExists: 'anvil-state.json',
			},
			modes: {fresh: {}, persistent: {DEV_NODE: 'anvil'}},
		});
	});

	it('accepts every field as optional', () => {
		expect(parseConfig({generation: {}}, PORTS).generation).toEqual({});
		expect(parseConfig({modes: {fresh: {}}}, PORTS).modes.fresh).toEqual({});
	});

	it.each([
		[[], /must be a JSON object/],
		[{extends: 'localup-ethereum'}, /unknown field extends/],
		[{generation: {cmd: ['x']}}, /unknown field generation\.cmd/],
		[{generation: {command: 'localup-ethereum chain-id'}}, /non-empty array/],
		[{generation: {command: []}}, /non-empty array/],
		[{generation: {command: ['x', '']}}, /non-empty array/],
		[{generation: {reuseIfExists: '/abs/file'}}, /relative/],
		[{generation: {reuseIfExists: 'C:\\file'}}, /relative/],
		[{generation: {reuseIfExists: '../file'}}, /relative/],
		[{modes: {staging: {env: {}}}}, /unknown field modes\.staging/],
		[
			{modes: {persistent: {vars: {}}}},
			/unknown field modes\.persistent\.vars/,
		],
		[
			{modes: {persistent: {env: {'DEV-NODE': 'anvil'}}}},
			/invalid variable name/,
		],
		[{modes: {persistent: {env: {DEV_NODE: 1}}}}, /must be a string/],
		[{modes: {persistent: {env: {DEV_NODE: '$X'}}}}, /no references/],
	])('refuses %j', (raw, error) => {
		expect(() => parseConfig(raw, PORTS)).toThrow(error);
	});

	it('refuses a mode variable colliding with a port name of dev/ports.env', () => {
		expect(() =>
			parseConfig({modes: {fresh: {env: {PORT_RPC: '1'}}}}, PORTS),
		).toThrow(/PORT_RPC is a port name of dev\/ports\.env/);
	});

	it.each([
		'LOCALUP_MODE',
		'ENV_EXTRA_FILES',
		'LDENV_EXTRA_FILES',
		'LDENV_BASE_FOLDER',
		'LDENV_ANYTHING',
	])('refuses the reserved name %s', (name) => {
		expect(() =>
			parseConfig({modes: {fresh: {env: {[name]: 'x'}}}}, PORTS),
		).toThrow(/is reserved/);
	});

	it.each(['DEV_SESSION', 'STATE_DIR'])(
		'refuses a mode variable colliding with the core name %s',
		(name) => {
			expect(() =>
				parseConfig({modes: {persistent: {env: {[name]: 'x'}}}}, PORTS),
			).toThrow(/is set by localup itself/);
		},
	);
});
