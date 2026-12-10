# Packaging and Publishing (`pi-graft`)

`pi-graft` is distributed as an npm package and GitHub repository consumed directly as a Pi coding-agent extension (`pi.extensions: ["./src/index.ts"]` plus the `./schema` subpath export). No build/transpile step is required before publishing; Node `>=22.19` and Pi `^1.7.0` execute the TypeScript files directly.

## Prerequisites

- **Runtime:** Node `22.19.0` (pinned in [mise.toml](../mise.toml)). No Python: the `remember` Fact-Plugin is [src/remember-plugin.ts](../src/remember-plugin.ts).
- **`retcon` dependency:** pinned to a git tag in [package.json](../package.json) (`"retcon": "git+ssh://git@github.com/sij0sh/retcon.git#vX.Y.Z"`). `retcon` ships only built `dist/` (gitignored), so npm runs its `prepare` script (`tsc -p tsconfig.build.json`) at install time; no prebuilt artifact is needed. Bump the tag when retcon bumps. Switch to a published `retcon` semver range once the name is available on npm.
- **Credentials:** `NPM_TOKEN` (npm publish), `GITHUB_SSH_KEY` (git push/tags), `RETCON_DEPLOY_KEY` (CI repository secret that lets Actions install the private `retcon` git dependency; GitHub forbids `GITHUB_`-prefixed secret names), and `~/.pi/agent/auth.json` via `/login` (live Pi verification).

### CI deploy key

CI installs `retcon` over SSH. Create a dedicated read-only deploy key for
`sij0sh/retcon` and store its private half as the `RETCON_DEPLOY_KEY` repository
secret on `sij0sh/pi-graft`:

```bash
ssh-keygen -t ed25519 -C pi-graft-ci -f ~/.ssh/pi-graft-ci -N ''
gh secret set RETCON_DEPLOY_KEY -R sij0sh/pi-graft < ~/.ssh/pi-graft-ci
```

Add `~/.ssh/pi-graft-ci.pub` to `retcon` → Settings → Deploy keys (read-only).
Without the secret, `mise run setup` fails at `npm install`.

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

## Live-Pi Verification Gate

Before tagging a public release, verify against a live credentialed Pi session (`~/.pi/agent/auth.json` via `/login`):

1. Run live evals against real Pi sessions:

   ```bash
   mise exec -- npm run eval:live
   ```
2. Complete the **Live-Pi runbook** in [reference.md](reference.md#live-pi-runbook) on Pi `>=1.7.0` to confirm `sendUserMessage("/splice --auto")` with `expandPromptTemplates: true` routes to the registered `splice` command rather than echoing command prose to the model.

## Release Steps

1. **Pin the `retcon` dependency:**
   - Set `dependencies.retcon` in [package.json](../package.json) to the target git tag (`git+ssh://git@github.com/sij0sh/retcon.git#vX.Y.Z`) or a published semver range.
   - Regenerate `package-lock.json` (`mise exec -- npm install`) and re-run `mise exec -- npm run check`.
2. **Verify package tarball contents:**

   ```bash
   npm pack --dry-run
   ```

   Confirm only the intended `files` (`src`, `schemas`, `README.md`, `package.json`, and license/docs if added) are packed, and that `.env*`, `evals/results/`, and `.agents/` are absent.
3. **Publish & tag:**

   ```bash
   npm publish
   git tag -a "v$(node -p 'require(\"./package.json\").version')" -m "Release v..."
   git push origin main --follow-tags
   ```
4. **Verify consumer install:**
   In a clean directory with Pi installed, test `npm install pi-graft`, load `"pi-graft"` in Pi, and verify `README.md` install commands match current behavior.
