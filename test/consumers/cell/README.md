# Cell test consumer

This workspace checks the public imports from the pinned cell snapshot and
verifies that cell and llamactl resolve the same Zod installation. It also builds
and runs a standalone Bun executable to exercise the imports and the compiled
helper dispatcher's exit codes.

Run with Bun 1.4.3 from the repository root.

```sh
bun install --frozen-lockfile
cd test/consumers/cell
bun run typecheck && bun run test
```

TypeScript follows the workspace imports into the snapshot. The pinned Bun types
reject the `proxy: false` fetch option in the vendored SDK, so the consumer
filters diagnostics whose paths resolve inside `vendor/cell/`. Diagnostics in
the consumer, including unresolved imports, fail the check.

To bump the pin, replace `vendor/cell/` with the new snapshot verbatim, update
`vendor/cell.pin.json` with its commit and tree digest, and run `bun install`
from the repository root. Run the drift check and consumer tests, then commit the
snapshot, pin, and regenerated lockfile together.
