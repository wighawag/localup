# localup

## 0.1.1

### Patch Changes

- b45586c: ldenv 0.8 names: the README and the `.localup/env` header say `LDENV_EXTRA_FILES`; `LDENV_EXTRA_FILES` and every `LDENV_*` name are reserved (a configured or generated variable cannot set them), `ENV_EXTRA_FILES` stays reserved. `start` and `run` now hand the process over to their command: on Linux and macOS (Node 22.15 or later) localup replaces itself with `pnpm start` or the command (`process.execve`, same pid, with SIGPIPE and SIGXFSZ back to their default), so nothing of localup stays in memory while a stack runs; the lock then names that pid and a dead one is taken over by the next start. Windows and older Node keep running the command as a child.

## 0.1.0

### Minor Changes

- 4585fe2: First release of the generic core: per-checkout ports from `dev/ports.env`, the session name, the lock, state generations exposed as `STATE_DIR`, `--fresh` and `--persistent`, the optional `dev/localup.json` (generation command, reuse file, mode variables), the verbs `start`, `stop`, `run`, `env`, `status`, `reset` and `clean`, and the environment rules (never exported, stray values warned about).
