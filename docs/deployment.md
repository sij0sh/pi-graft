# Packaging and Publishing (`pi-graft`)

`pi-graft` is distributed as an npm package and GitHub repository consumed directly as a Pi coding-agent extension (`pi.extensions: ["./dist/index.js"]` plus the `./schema` subpath export). The published tarball ships prebuilt `dist/` (`prepack` runs `tsc -p tsconfig.build.json`), because Node refuses `--experimental-strip-types` under `node_modules/` for the detached worker and the `remember` Fact-Plugin subprocesses. Dev and tests still run `src/*.ts` directly; a local checkout needs one `npm run build` before Pi loads it.

## Prerequisites

- **Runtime:** Node `22.19.0` (pinned in [mise.toml](../mise.toml)). No Python: the `remember` Fact-Plugin is [src/remember-plugin.ts](../src/remember-plugin.ts).
- **`@retcon/core` dependency:** published semver range in [package.json](../package.json) (`"@retcon/core": "^0.1.30"`). `@retcon/core` ships prebuilt `dist/` in its tarball (no `prepare` build at consumer install). Bump the range when `@retcon/core` bumps; it is published via GitHub Actions OIDC Trusted Publishing (no `NPM_TOKEN`).
- **Credentials:** `NPM_TOKEN` (npm publish), `GITHUB_SSH_KEY` (git push/tags), and `~/.pi/agent/auth.json` via `/login` (live Pi verification).

CI needs no secrets: `@retcon/core` is public on npm and installs over HTTPS.

## Pre-Publish Verification

Run the full local suite and offline eval check:

```bash
mise exec -- npm run check
mise exec -- npm run eval
```

`npm run check` runs:

1. `npm run typecheck` (`tsc --noEmit`)
2. `npm run lint` (`biome check .` + `npm run arch` boundary enforcement)
3. `npm run knip` (unused files, dependencies, and exports)
4. `npm test` (`node --experimental-strip-types --no-warnings --test test/*.test.ts`)
5. `npm run test:dist` (build `dist/`, smoke-run `dist/remember-plugin.js`)

## Live-Pi Verification Gate

Before tagging a public release, verify against a live credentialed Pi session (`~/.pi/agent/auth.json` via `/login`):

1. Run live evals against real Pi sessions:

   ```bash
   mise exec -- npm run eval:live
   ```
2. Complete the **Live-Pi runbook** in [reference.md](reference.md#live-pi-runbook) on Pi `>=1.7.0` to confirm `sendUserMessage("/splice --auto")` with `expandPromptTemplates: true` routes to the registered `splice` command rather than echoing command prose to the model.

## Release Steps

1. **Pin the `@retcon/core` dependency:**
   - Set `dependencies["@retcon/core"]` in [package.json](../package.json) to the target semver range.
   - Regenerate `package-lock.json` (`mise exec -- npm install`) and re-run `mise exec -- npm run check`.
2. **Verify package tarball contents:**

   ```bash
   npm pack --dry-run
   ```

   Confirm only the intended `files` (`dist`, `schemas`, `README.md`, `package.json`, and license/docs if added) are packed, and that `.env*`, `evals/results/`, `src/`, and `.agents/` are absent. Also smoke-test the tarball from a clean dir: install it and run `node node_modules/pi-graft/dist/remember-plugin.js` plus an ESM import of `dist/index.js` (plain Node, no strip-types).
3. **Publish & tag:**

   ```bash
   npm publish
   git tag -a "v$(node -p 'require(\"./package.json\").version')" -m "Release v..."
   git push origin main --follow-tags
   ```
4. **Verify consumer install:**
   In a clean directory with Pi installed, test `npm install pi-graft`, load `"pi-graft"` in Pi, and verify `README.md` install commands match current behavior.
