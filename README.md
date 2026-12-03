# localup

Per-checkout local dev environments. `localup` gives each checkout of a repository its own block of ports, its own session name, a lock and a state directory, writes them to ONE generated env file, `.localup/env`, and starts the stack with `pnpm start`. Two projects, or two checkouts of one project, run side by side. It knows nothing about what the stack runs: anything specific (an Ethereum dev chain, for example) is configuration.

Without `localup` a repository that follows the convention below behaves exactly as before: its committed defaults apply.

## The convention

A repository adopts `localup` with one committed file, `dev/ports.env`, the single source of its port names and their defaults:

```
# dev/ports.env
PORT_RPC=8545
PORT_NODE=8546
PORT_FAUCET=34010
PORT_WEB=5173
```

Format rules (so `localup` and [ldenv](https://github.com/wighawag/ldenv) always agree): only `NAME=<integer>` lines, blank lines and `#` comments; no quotes, no `export`, no references (`$`), no inline comments; a name appears once. `localup` refuses a file that breaks them.

Each package loads both files through [ldenv](https://github.com/wighawag/ldenv) 0.8 or later, the generated one second so it overrides the committed defaults:

```
# <package>/.env
LDENV_EXTRA_FILES=../dev/ports.env,../.localup/env
```

(ldenv 0.7 named this declaration `ENV_EXTRA_FILES`; 0.8 refuses that name in a file.)

Without `localup`, `.localup/env` is missing and ignored, so `dev/ports.env`'s values apply. The root script that starts the session reads `DEV_SESSION` from `.localup/env` (falling back to the package name) without exporting anything.

## Verbs

| Verb                                      | What it does                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `localup start [--fresh \| --persistent]` | Reads `dev/ports.env` (required) and `dev/localup.json` (optional), allocates or rechecks the ports, chooses the state generation, writes `.localup/env` atomically, takes the lock and runs `pnpm start`. The mode is remembered in `.localup/mode`; the default is `--fresh`. While this checkout's stack runs, `start` only attaches (runs `pnpm start` again). |
| `localup stop`                            | Runs `pnpm stop` and releases the lock. A plain `pnpm stop` does the same, minus the lock (a dead lock is taken over by the next start).                                                                                                                                                                                                                           |
| `localup run -- <cmd> [args...]`          | Runs ONE command with `dev/ports.env` then `.localup/env` in its environment, for commands that do not go through ldenv. The values reach that command only, never your shell. A variable already set in the process environment still wins, as with ldenv.                                                                                                        |
| `localup env`                             | Prints the resolved values in dotenv form, without `export`.                                                                                                                                                                                                                                                                                                       |
| `localup status`                          | Mode, ports, session, lock, the current generation with its variables, `STATE_DIR` and its size (warns above 512 MB), the number and size of generations, and the stray-value warnings.                                                                                                                                                                            |
| `localup reset [--yes]`                   | Deletes the last persistent generation after a confirmation, stopping the stack first when it runs on it. The next persistent start creates a new one.                                                                                                                                                                                                             |
| `localup clean [--all] [--yes]`           | Deletes every generation except the current one and the last persistent one. `--all` removes `.localup/` entirely after a confirmation (refused while the stack runs).                                                                                                                                                                                             |

Every command is run without a shell (Windows included: an npm/pnpm `.cmd` shim is resolved to its JavaScript entry and run with Node).

`start` and `run` hand the process over to their command: on Linux and macOS (Node 22.15 or later) localup REPLACES itself with `pnpm start` or `run`'s command (`process.execve`, the same pid), so nothing of localup stays in memory while a stack runs, and signals reach the command directly. The lock then names that pid; once it has exited, the next `start` takes the dead lock over. On Windows (or an older Node) localup runs the command as a child, waits for it, and releases the lock when the session is gone. As a child it waits out what the terminal sends the whole group (Ctrl-C, and a hangup on Linux and macOS, Ctrl-Break on Windows), forwards SIGTERM to the command on Linux and macOS, and when the command dies of a signal localup dies of that same signal, so whatever started localup sees what the command saw. `stop` and `reset` run `pnpm stop` as a child too, and only wait for it.

## What it writes

`.localup/` at the checkout root, with its own `.gitignore` of `*`, so no repository needs an ignore entry:

| File                  | Content                                                                                                                                                                                                                                                                                |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `env`                 | dotenv lines, no references: one per name of `dev/ports.env` with its allocated port, `DEV_SESSION`, `STATE_DIR` (absolute), the current mode's variables, the current generation's variables                                                                                          |
| `ports.json`          | the allocation, reused while free                                                                                                                                                                                                                                                      |
| `mode`                | `fresh` or `persistent`                                                                                                                                                                                                                                                                |
| `state/<generation>/` | one directory per generation                                                                                                                                                                                                                                                           |
| `lock.json`           | `{session, mode, ports, generation, pid, startedAt, pidStart}` while a stack runs; on Linux and macOS it stays after the stack has stopped (localup became `pnpm start`), and the next start takes the dead lock over, even when the system has since given its pid to another process |

## Ports, session, lock

- **Ports**: one block of consecutive ports per checkout, one per name of `dev/ports.env` in file order. The block's start comes from a hash of the checkout's absolute path inside 20000 to 39999 and is stored in `ports.json`. Every start that is not an attach rechecks every port by binding it; if one is taken, the next free block is chosen, stored, and the move is printed. `LOCALUP_PORT_RANGE=MIN-MAX` overrides the range.
- **Session**: `<package name>-<checkout folder name>-<4 hex of the path hash>`, e.g. `jolly-roger-main-7068`.
- **Lock**: `lock.json`. A live lock (its zellij session runs, or its pid is alive and is still the process that took the lock) makes `start` attach and `clean --all` refuse; a dead one is taken over. So that a pid the system has given to an unrelated process does not hold a dead lock, the lock records when its process started (`pidStart`: the boot id and start ticks from `/proc` on Linux, the start time from `ps` on macOS), and a live pid counts only while that matches. A lock written by localup 0.1.1 has no `pidStart`: its pid counts only if that process did not start after the lock's `startedAt` (two seconds of slack). On Windows, or where the start cannot be read, the pid alone decides.

## Generations and `STATE_DIR`

A generation is a directory `.localup/state/<UTC time>/` (e.g. `20261201T083557Z`), exposed to the stack as `STATE_DIR`. Services key their state under it instead of wiping it on every start.

- `start --fresh` creates a new generation on every start.
- `start --persistent` reuses the last persistent generation (if `reuseIfExists` is configured, only when that file exists in it), otherwise creates a new persistent one. Switching to `--fresh` for a while and back returns to the same persistent generation.
- Old generations are garbage for `clean`.

## Configuration: `dev/localup.json` (optional)

```json
{
	"generation": {
		"command": ["localup-ethereum", "chain-id"],
		"reuseIfExists": "anvil-state.json"
	},
	"modes": {
		"persistent": {"env": {"DEV_NODE": "anvil"}}
	}
}
```

- `generation.command`: argv of a command run ONCE when a generation is created, in the checkout root, without a shell, with `<root>/node_modules/.bin` in front of `PATH` (so a command from a ROOT dependency is found; one installed only in a workspace package is not, since pnpm links a package's bins into that package's own `node_modules/.bin`), and with `STATE_DIR` and `LOCALUP_MODE` given to that command only. Its stdout must be `KEY=VALUE` lines (the `dev/ports.env` line rules; a value may be any text without quotes, `$`, `#` or leading/trailing spaces). The lines are stored in the generation's `generation.env` and written to `.localup/env`. A non-zero exit or a malformed line aborts `start` and deletes the new directory, so a generation never exists without its variables.
- `generation.reuseIfExists`: a file, relative to the generation directory, that must exist for a persistent generation to be reused.
- `modes.<fresh|persistent>.env`: variables written to `.localup/env` in that mode.

Every field is optional; unknown fields are refused. A configured or generated name may not be a port name of `dev/ports.env`, a name localup writes itself (`DEV_SESSION`, `STATE_DIR`), `LOCALUP_MODE` (given to the generation command only, never written to `.localup/env`) or one of ldenv's control variables (`LDENV_EXTRA_FILES` and every other `LDENV_*` name, and ldenv 0.7's `ENV_EXTRA_FILES`).

The checkout path is written as `STATE_DIR` without quotes, so `start` refuses a checkout whose path contains a quote, `$` or `#`.

## Environment rules

- **Never exported.** No verb sets the values in your shell or in `pnpm start`'s environment, and `localup env` prints no `export` lines: every value reaches every process through `.localup/env`, so a terminal opened later sees exactly what the stack saw, and starting project B from a terminal where project A was started never inherits A's ports. `localup run` (its command only) and the generation command (`STATE_DIR` and `LOCALUP_MODE` only) are the scoped exceptions.
- **Stray values are warned about.** `localup start` and `localup status` warn about every name localup writes that is set in the process environment (empty included) with a different value: a set process variable outranks every file, so the stack would use it. It is a warning, not a refusal, and localup does not unset it.

## License

[AGPL-3.0-only](LICENSE)
