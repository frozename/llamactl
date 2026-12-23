---
description: Move llamactl to newly released @novaproto/* versions + verify the cross-repo fleet.
---

Use after Nova releases a `@novaproto/*` package to npm. llamactl,
sirius-gateway and embersynth all consume Nova only through exact npm
pins (the two siblings under `@nova/*` aliases).

Sequence:

1. **Confirm the release is live.** Every version you are about to
   pin must be on npm, and `@novaproto/mcp` / `@novaproto/mcp-shared`
   must pin the same `@novaproto/contracts` version llamactl will:

   ```bash
   npm view @novaproto/contracts versions
   npm view @novaproto/mcp@<version> dependencies
   npm view @novaproto/mcp-shared@<version> dependencies
   ```

2. **Bump the pins.** Exact versions, no `^`/`~`, in every package
   that declares them:

   ```bash
   grep -n '"@novaproto/' packages/*/package.json
   ```

3. **Refresh and verify llamactl:**

   ```bash
   bun install
   bun run typecheck
   bun test
   ```

4. **Move the other consumers** (sirius-gateway, embersynth) when
   the Nova change also matters to them. They pin `@novaproto/*`
   exactly in their own repos, under `@nova/*` aliases
   (`"@nova/contracts": "npm:@novaproto/contracts@<version>"`), so
   the release reaches them only through a pin bump there. Testing a
   consumer before its bump only re-tests the release it already
   pins. First bump every alias pin to the new version, exact, in
   every package that declares one:

   ```bash
   (cd ../<consumer> && git grep -n '"npm:@novaproto/' -- '*package.json')
   ```

   Then refresh and verify:

   ```bash
   (cd ../<consumer> && bun install && bun test)
   ```

5. **Report** per-repo test counts and any drift (failing tests,
   type errors, unexpected schema breaks). If anything's red, STOP
   and surface it — don't auto-fix consumer bugs under a nova sync.

6. **Commit per repo.** In llamactl: the pins, `bun.lock` and any
   adaptation in one commit.
