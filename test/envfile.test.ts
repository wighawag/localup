import {describe, expect, it} from 'vitest';
import {formatEnv, parsePortsEnv, parseVarsEnv} from '../src/envfile.js';

describe('dev/ports.env reader', () => {
	it('reads NAME=<integer> lines in file order, skipping blank lines and comments', () => {
		const text =
			'# the ports\nPORT_RPC=8545\n\n  # indented comment\nPORT_FAUCET=34010\r\nPORT_WEB=5173';
		expect(parsePortsEnv(text)).toEqual([
			{name: 'PORT_RPC', port: 8545},
			{name: 'PORT_FAUCET', port: 34010},
			{name: 'PORT_WEB', port: 5173},
		]);
	});

	it('accepts an empty file', () => {
		expect(parsePortsEnv('')).toEqual([]);
	});

	it.each([
		['export PORT_RPC=8545', /no "export"/],
		['PORT_RPC="8545"', /no quotes/],
		["PORT_RPC='8545'", /no quotes/],
		['PORT_RPC=${BASE}', /no references/],
		['PORT_RPC=$BASE', /no references/],
		['PORT_RPC=85a5', /must be an integer/],
		['PORT_RPC=', /must be an integer/],
		['PORT_RPC=8545 # rpc', /must be an integer/],
		['PORT_RPC = 8545', /invalid name/],
		['PORT-RPC=8545', /invalid name/],
		['1PORT=8545', /invalid name/],
		['PORT_RPC', /expected NAME=VALUE/],
		['PORT_RPC=0', /not a port/],
		['PORT_RPC=65536', /not a port/],
	])('refuses %j', (line, error) => {
		expect(() => parsePortsEnv(`PORT_OK=1\n${line}\n`)).toThrow(error);
	});

	it('names the file and line in a refusal', () => {
		expect(() => parsePortsEnv('A=1\nB=x\n')).toThrow(/^dev\/ports\.env:2: /);
	});

	it('refuses a name that appears twice', () => {
		expect(() => parsePortsEnv('PORT_RPC=8545\nPORT_RPC=8546\n')).toThrow(
			/PORT_RPC appears more than once/,
		);
	});
});

describe('variable files (generation output, .localup/env)', () => {
	it('accepts any text without quotes, references or #', () => {
		expect(
			parseVarsEnv('ID=313370012345678\nNAME=a b/c:d\\e\nEMPTY=\n', 'x'),
		).toEqual([
			{name: 'ID', value: '313370012345678'},
			{name: 'NAME', value: 'a b/c:d\\e'},
			{name: 'EMPTY', value: ''},
		]);
	});

	it.each([
		['A="x"', /no quotes/],
		['A=`x`', /no quotes/],
		['A=${B}', /no references/],
		['A=x#y', /no #/],
		['A= x', /leading or trailing spaces/],
		['A=x ', /leading or trailing spaces/],
		['export A=x', /no "export"/],
		['A=1\nA=2', /more than once/],
	])('refuses %j', (text, error) => {
		expect(() => parseVarsEnv(text, 'out')).toThrow(error);
	});

	it('formats entries as plain lines with an optional comment header', () => {
		expect(
			formatEnv(
				[
					{name: 'A', value: '1'},
					{name: 'B', value: ''},
				],
				'line one\nline two',
			),
		).toBe('# line one\n# line two\nA=1\nB=\n');
	});

	it('refuses to write a value dotenv would read differently', () => {
		expect(() => formatEnv([{name: 'A', value: 'x$y'}])).toThrow(
			/no references/,
		);
	});
});
