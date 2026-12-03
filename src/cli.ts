#!/usr/bin/env node
import {createInterface} from 'node:readline/promises';
import {LocalupError} from './envfile.js';
import {handOver, runCapture, runInherit, zellijSessions} from './exec.js';
import * as localup from './localup.js';
import {bindProbe, DEFAULT_PORT_RANGE, parsePortRange} from './ports.js';

const USAGE = `usage: localup <verb> [options]

  start [--fresh | --persistent]  allocate ports, choose a state generation, write .localup/env, run \`pnpm start\`
                                  (attaches when this checkout's stack is already running)
  stop                            run \`pnpm stop\` and release the lock
  run -- <command> [args...]      run one command with dev/ports.env then .localup/env in its environment
  env                             print the resolved values (dotenv format, no export)
  status                          mode, ports, session, generation, STATE_DIR size, stray-value warnings
  reset [--yes]                   delete the persistent generation (the next persistent start makes a new one)
  clean [--all] [--yes]           delete old generations; --all deletes .localup/ entirely

The values are never exported into your shell: they reach processes through .localup/env.
Environment: LOCALUP_PORT_RANGE=MIN-MAX overrides the allocation range (default ${DEFAULT_PORT_RANGE.min}-${DEFAULT_PORT_RANGE.max}).`;

function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === 'EPERM';
	}
}

async function confirm(question: string): Promise<boolean> {
	if (!process.stdin.isTTY) {
		process.stderr.write(`${question}\nlocalup: not a terminal, cannot ask.\n`);
		return false;
	}
	const rl = createInterface({input: process.stdin, output: process.stdout});
	try {
		const answer = await rl.question(`${question} [y/N] `);
		return /^y(es)?$/i.test(answer.trim());
	} finally {
		rl.close();
	}
}

function realDeps(): localup.Deps {
	const env = {...process.env};
	return {
		cwd: process.cwd(),
		env,
		now: () => new Date(),
		pid: process.pid,
		portRange: env.LOCALUP_PORT_RANGE
			? parsePortRange(env.LOCALUP_PORT_RANGE)
			: DEFAULT_PORT_RANGE,
		isPortFree: bindProbe,
		sessionAlive: (session) => zellijSessions(env).includes(session),
		pidAlive,
		run: runInherit,
		handOver,
		capture: runCapture,
		confirm,
		out: (line) => process.stdout.write(line + '\n'),
		err: (line) => process.stderr.write(line + '\n'),
	};
}

function parseFlags(args: string[], allowed: string[]): Set<string> {
	const flags = new Set<string>();
	for (const a of args) {
		if (!allowed.includes(a)) {
			throw new LocalupError(`unknown option ${a}\n\n${USAGE}`);
		}
		flags.add(a);
	}
	return flags;
}

export async function main(argv: string[]): Promise<number> {
	const [verb, ...rest] = argv;
	if (!verb) {
		process.stderr.write(USAGE + '\n');
		return 1;
	}
	if (verb === '--help' || verb === '-h' || verb === 'help') {
		process.stdout.write(USAGE + '\n');
		return 0;
	}
	const deps = realDeps();
	switch (verb) {
		case 'start': {
			const flags = parseFlags(rest, ['--fresh', '--persistent']);
			if (flags.has('--fresh') && flags.has('--persistent')) {
				throw new LocalupError('choose one of --fresh and --persistent');
			}
			const mode = flags.has('--persistent')
				? 'persistent'
				: flags.has('--fresh')
					? 'fresh'
					: undefined;
			return localup.start({mode}, deps);
		}
		case 'stop':
			parseFlags(rest, []);
			return localup.stop(deps);
		case 'run': {
			const args = rest[0] === '--' ? rest.slice(1) : rest;
			return localup.run(args, deps);
		}
		case 'env':
			parseFlags(rest, []);
			return localup.env(deps);
		case 'status':
			parseFlags(rest, []);
			return localup.status(deps);
		case 'reset': {
			const flags = parseFlags(rest, ['--yes', '-y']);
			return localup.reset({yes: flags.has('--yes') || flags.has('-y')}, deps);
		}
		case 'clean': {
			const flags = parseFlags(rest, ['--all', '--yes', '-y']);
			return localup.clean(
				{all: flags.has('--all'), yes: flags.has('--yes') || flags.has('-y')},
				deps,
			);
		}
		default:
			throw new LocalupError(`unknown verb ${verb}\n\n${USAGE}`);
	}
}

main(process.argv.slice(2)).then(
	(code) => {
		process.exitCode = code;
	},
	(e) => {
		if (e instanceof LocalupError) {
			process.stderr.write(`localup: ${e.message}\n`);
		} else {
			process.stderr.write(`localup: ${(e as Error).stack ?? e}\n`);
		}
		process.exitCode = 1;
	},
);
