# localup: notes for agents

`localup` is a small, generic Node CLI (bin `localup`) that gives a checkout per-checkout ports, a session name, a lock and state generations, written to `.localup/env` and never exported. Its specification is Part 2 of jolly-roger's `work/specs/proposed/local-dev-environment.md` (branch `work`), "The split" to "What the core does not do", with decisions 4 and 9 to 17. The Ethereum preset (`localup-ethereum`) is a separate package: nothing Ethereum-specific belongs here.

## Rules

- **No runtime dependencies.** Node built-ins only.
- **Windows-safe.** Never spawn through a shell; never use POSIX-only calls. Commands go through `src/exec.ts` (`resolveCommand`), which turns an npm/pnpm `.cmd` shim into `node <entry>`. Build paths with `node:path`.
- **Never export.** No verb may add a localup value to the environment of `pnpm start`, `pnpm stop` or a shell. `localup run -- <cmd>` and the generation command are the only scoped exceptions; tests pin this (`test/localup.test.ts`, `test/integration.test.ts`).
- **Tests never probe real ports outside 8620 to 8629.** Unit tests inject the port probe (`Deps.isPortFree`); the CLI integration test sets `LOCALUP_PORT_RANGE=8620-8629`.
- **Everything outside localup's own files is injected** through `Deps` (`src/localup.ts`): clock, port probe, session and pid liveness, command runners, confirmation, output.

## Checks

```
pnpm install
pnpm format:check
pnpm typecheck
pnpm test        # builds dist/ first: the integration test runs dist/cli.js
```

## Releases

Changesets: add a `.changeset/*.md` with the change; `release.yml` opens the Version PR on `main` and publishes on its merge (npm trusted publishing). Publishing and pushing need the maintainer's explicit go.
