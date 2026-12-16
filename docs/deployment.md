# Packaging and Publishing (`pi-graft`)

`pi-graft` is distributed as an npm package and GitHub repository consumed directly as a Pi coding-agent extension (`pi.extensions: ["./src/index.ts"]` plus the `./schema` subpath export). The published tarball ships `src/`, `schemas/`, and `README.md`; Pi loads `./src/index.ts` directly, so there is no build step.

## Prerequisites

- **Runtime:** Node `22.19.0` (pinned in [mise.toml](../mise.toml)).
- **`@retcon/core` dependency:** published semver range in [package.json](../package.json) (`"@retcon/core": "^0.1.39"`). `@retcon/core` ships prebuilt `dist/` in its tarball (no `prepare` build at consumer install). Bump the range when `@retcon/core` bumps; it is published via GitHub Actions OIDC Trusted Publishing (no `NPM_TOKEN`).
- **Credentials:** `NPM_TOKEN` (npm publish), `GITHUB_SSH_KEY` (git push/tags), and `~/.pi/agent/auth.json` via `/login` (live Pi verification).

CI needs no secrets: `@retcon/core` is public on npm and installs over HTTPS.

## Pre-Publish Verification

Run the full local suite:

```bash
mise exec -- npm run check
```

`npm run check` runs:

1. `npm run typecheck` (`tsc --noEmit`)
2. `npm run lint` (`biome check .` + `npm run arch` boundary enforcement)
3. `npm run knip` (unused files, dependencies, and exports)
4. `npm test` (`node --experimental-strip-types --no-warnings --test test/*.test.ts`)

## Live-Pi Verification Gate

Before tagging a public release, complete the **Live-Pi runbook** in [reference.md](reference.md#live-pi-runbook) on Pi `>=1.7.0` to confirm `sendUserMessage("/pi-graft-auto --auto")` with `expandPromptTemplates: true` routes to the registered `pi-graft-auto` command rather than echoing command prose to the model.

## Release Steps

1. **Pin the `@retcon/core` dependency:**
   - Set `dependencies["@retcon/core"]` in [package.json](../package.json) to the target semver range.
   - Regenerate `package-lock.json` (`mise exec -- npm install`) and re-run `mise exec -- npm run check`.
2. **Verify package tarball contents:**

   ```bash
   npm pack --dry-run
   ```

   Confirm only the intended `files` (`src`, `schemas`, `README.md`, `package.json`, and license/docs if added) are packed, with no `dist/` or `test/` files, and that `.env*` and `.agents/` are absent.
3. **Publish & tag:**

   ```bash
   npm publish
   git tag -a "v$(node -p 'require(\"./package.json\").version')" -m "Release v..."
   git push origin main --follow-tags
   ```
4. **Verify consumer install:**
   In a clean directory with Pi installed, test `npm install pi-graft`, load `"pi-graft"` in Pi, and verify `README.md` install commands match current behavior.
