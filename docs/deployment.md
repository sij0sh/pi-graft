# Packaging and Publishing (`pi-graft`)

`pi-graft` is distributed as an npm package and GitHub repository consumed directly as a Pi coding-agent extension (`pi.extensions: ["./src/index.ts"]` plus `./ledger`, `./splice`, and `./schema` subpath exports). No build/transpile step is required before publishing; Node `>=22.19` and Pi `^1.7.0` execute the TypeScript files directly.

## Prerequisites

- **Runtime:** Node `22.19.0` (pinned in [mise.toml](../mise.toml)) and Python `3.11+` (stdlib-only for [remember_plugin.py](../remember_plugin.py)).
- **Published `retcon` dependency:** Local development links `"retcon": "file:../../retcon"` in [package.json](../package.json). A published npm release **must** replace that local `file:` specifier with a published `retcon` semver range before `npm publish`.
- **Credentials:** See [.agents/credentials.yaml](../.agents/credentials.yaml) for `NPM_TOKEN` (npm publish), `GITHUB_SSH_KEY` (git push/tags), and `PI_AUTH_JSON` (live Pi verification).

## Pre-Publish Verification

Run the full local suite and offline eval check:

```bash
mise exec -- npm run check
mise exec -- npm run eval
```

`npm run check` runs:
1. `npm run typecheck` (`tsc --noEmit`)
2. `npm run lint` (`python3 -m py_compile remember_plugin.py` + `npm run arch` boundary enforcement)
3. `npm run validate` (closed-schema external context, constraints, and env-var closure check)
4. `npm test` (`node --experimental-strip-types --no-warnings --test test/*.test.ts`)

## Live-Pi Verification Gate

Before tagging a public release, verify against a live credentialed Pi session (`~/.pi/agent/auth.json` via `/login`):

1. Run live evals against real Pi sessions:
   ```bash
   mise exec -- npm run eval:live
   ```
2. Complete the **Live-Pi auto-dispatch runbook** in [README.md](../README.md#live-pi-auto-dispatch-runbook) on Pi `>=1.7.0` to confirm `sendUserMessage("/splice --auto")` with `expandPromptTemplates: true` routes to the registered `splice` command rather than echoing command prose to the model.

## Release Steps

1. **Resolve `retcon` dependency:**
   - Update `dependencies.retcon` in [package.json](../package.json) from `"file:../../retcon"` to the target published semver range (e.g. `"^X.Y.Z"`).
   - Regenerate `package-lock.json` (`mise exec -- npm install`) and re-run `mise exec -- npm run check`.
2. **Verify package tarball contents:**
   ```bash
   npm pack --dry-run
   ```
   Confirm only the intended `files` (`src`, `schemas`, `remember_plugin.py`, `README.md`, `package.json`, and license/docs if added) are packed, and that `.env*`, `evals/results/`, and `.agents/` are absent.
3. **Publish & tag:**
   ```bash
   npm publish
   git tag -a "v$(node -p 'require(\"./package.json\").version')" -m "Release v..."
   git push origin main --follow-tags
   ```
4. **Verify consumer install:**
   In a clean directory with Pi installed, test `npm install pi-graft`, load `"pi-graft"`, `"pi-graft/ledger"`, and `"pi-graft/splice"` in Pi, and verify `README.md` install commands match current behavior.
