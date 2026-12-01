import {describe, expect, it} from 'vitest';
import {resolveCommand, shimTarget, withPathPrefix} from '../src/exec.js';
import {pathHash} from '../src/ports.js';
import {sessionName} from '../src/session.js';

describe('session naming', () => {
	it('is <package name>-<checkout folder>-<4 hex of the path hash>', () => {
		const root = '/home/me/dev/jolly-roger';
		const hex = pathHash(root).slice(0, 4);
		expect(sessionName('jolly-roger', root, 'main')).toBe(
			`jolly-roger-main-${hex}`,
		);
	});

	it('differs between two checkouts of one project', () => {
		expect(sessionName('p', '/a/main', 'main')).not.toBe(
			sessionName('p', '/b/main', 'main'),
		);
	});

	it('makes a scoped or odd package name safe and short', () => {
		const name = sessionName('@scope/My Package', '/x/y', 'feature branch');
		expect(name).toMatch(/^scope-My-Package-feature-branch-[0-9a-f]{4}$/);
		const long = sessionName('a'.repeat(100), '/x', 'b'.repeat(100));
		expect(long.length).toBeLessThanOrEqual(24 + 1 + 24 + 1 + 4);
	});

	it('works without a package name', () => {
		expect(sessionName(undefined, '/x/y', 'y')).toMatch(/^y-[0-9a-f]{4}$/);
	});
});

describe('running commands without a shell', () => {
	it('passes argv through unchanged off Windows', () => {
		expect(
			resolveCommand(['pnpm', 'start'], {env: {}, platform: 'linux'}),
		).toEqual({
			file: 'pnpm',
			args: ['start'],
		});
	});

	const PNPM_SHIM = [
		'@SETLOCAL',
		'@IF EXIST "%~dp0\\node.exe" (',
		'  "%~dp0\\node.exe"  "%~dp0\\..\\localup-ethereum\\dist\\cli.js" %*',
		') ELSE (',
		'  node  "%~dp0\\..\\localup-ethereum\\dist\\cli.js" %*',
		')',
	].join('\r\n');

	it('reads the JavaScript entry of a pnpm .cmd shim', () => {
		expect(
			shimTarget(
				'C:\\repo\\node_modules\\.bin\\localup-ethereum.cmd',
				PNPM_SHIM,
			),
		).toBe('C:\\repo\\node_modules\\localup-ethereum\\dist\\cli.js');
	});

	it('reads the entry of an older npm shim (%dp0% form)', () => {
		const npmShim =
			'@ECHO off\r\nSET dp0=%~dp0\r\n"%_prog%"  "%dp0%\\node_modules\\pnpm\\bin\\pnpm.cjs" %*\r\n';
		expect(shimTarget('C:\\npm\\pnpm.cmd', npmShim)).toBe(
			'C:\\npm\\node_modules\\pnpm\\bin\\pnpm.cjs',
		);
	});

	it('on Windows runs a .cmd shim as node <entry>, never through a shell', () => {
		const resolved = resolveCommand(['localup-ethereum', 'chain-id'], {
			env: {},
			platform: 'win32',
			which: () => 'C:\\repo\\node_modules\\.bin\\localup-ethereum.CMD',
			readFile: () => PNPM_SHIM,
		});
		expect(resolved).toEqual({
			file: process.execPath,
			args: [
				'C:\\repo\\node_modules\\localup-ethereum\\dist\\cli.js',
				'chain-id',
			],
		});
	});

	it('on Windows refuses a batch file that is not a shim', () => {
		expect(() =>
			resolveCommand(['tool'], {
				env: {},
				platform: 'win32',
				which: () => 'C:\\tools\\tool.bat',
				readFile: () => '@echo hello',
			}),
		).toThrow(/not an npm\/pnpm shim/);
	});

	it('on Windows runs an .exe directly', () => {
		expect(
			resolveCommand(['zellij', 'ls'], {
				env: {},
				platform: 'win32',
				which: () => 'C:\\z\\zellij.exe',
			}),
		).toEqual({file: 'C:\\z\\zellij.exe', args: ['ls']});
	});

	it('puts existing directories in front of PATH', () => {
		const env = withPathPrefix(
			{PATH: '/usr/bin'},
			[process.cwd(), '/does/not/exist'],
			'linux',
		);
		expect(env.PATH).toBe(`${process.cwd()}:/usr/bin`);
	});
});
