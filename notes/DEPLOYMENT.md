# Deploying shellbri

This guide covers, in order:

1. Testing everything locally before deploying.
2. Putting the code on GitHub with CI and supply-chain safeguards.
3. Deploying the Worker, D1, KV, Durable Object, and web console to Cloudflare.
4. Publishing the CLI (`@shellbri/cli`) to npm with trusted publishing.
5. Dependency and supply-chain monitoring.
6. Whether to use GitHub or Tangled.
7. Troubleshooting.

Replace `kshg9` / `shellbri` in URLs and package metadata with your actual GitHub
user and repository name if they differ.

---

## 0. What gets deployed where

| Piece | Location | Deployed to |
| --- | --- | --- |
| Worker + MCP endpoint + OAuth + JSON API | `packages/worker` | Cloudflare Workers |
| D1 database (`users`, `sessions`, `devices`, `pairing_codes`) | `packages/worker/migrations` | Cloudflare D1 |
| KV namespace (`OAUTH_KV`) | `packages/worker/wrangler.jsonc` | Cloudflare KV |
| `DeviceSession` Durable Object | `packages/worker/src/device-session.ts` | Cloudflare Durable Objects |
| Web console (SolidJS + Tailwind) | `packages/web` → `packages/web/dist` | Served by the Worker via the `ASSETS` binding |
| CLI / daemon | `packages/cli` | npm package `@shellbri/cli` |
| Shared schemas | `packages/protocol` | Private workspace package, bundled into `@shellbri/cli` at build time |

The Worker is the only Cloudflare deployment. The CLI runs on each machine you
pair and connects outbound to the Worker over WebSocket.

---

## 1. Test locally before deploying

### 1.1 Install, typecheck, test, build

From the repository root:

```sh
npm ci
npm run check     # typecheck + all tests (CLI + Worker)
npm run build     # protocol, CLI, web console
```

`npm run check` should report all test files passing. `npm run build` should
produce `packages/cli/dist`, `packages/protocol/dist`, and `packages/web/dist`.

### 1.2 Run the Worker locally

```sh
cd packages/worker
npx wrangler d1 migrations apply shellbri --local
npm run dev
```

Open <http://localhost:8787>. Use `localhost`, not `127.0.0.1`, because
`MCP_RESOURCE` in `packages/worker/wrangler.jsonc` must match the request origin.

For local GitHub sign-in, create a **development** GitHub OAuth app:

- Homepage URL: `http://localhost:8787`
- Authorization callback URL: `http://localhost:8787/auth/github/callback`

Put its credentials in `packages/worker/.dev.vars` (copy `.dev.vars.example`):

```sh
GITHUB_CLIENT_ID=...
GITHUB_CLIENT_SECRET=...
```

`.dev.vars` is gitignored. Never commit it.

### 1.3 Pair a device and exercise the tools

In another terminal:

```sh
node packages/cli/dist/index.js connect --url http://localhost:8787 --name "test laptop"
```

Approve the 8-character code in the browser. The daemon stays connected in that
terminal. Then:

- Open the console at <http://localhost:8787/console> and confirm the device is
  **online**.
- Add `http://localhost:8787/mcp` to an MCP client that supports remote MCP
  (for example MCP Inspector: `npx @modelcontextprotocol/inspector`), sign in,
  and call `ping`, `list_devices`, `read`, `exec`, etc.
- Test `shellbri status` and `shellbri logout` in another terminal.

To test with a web client that requires HTTPS (ChatGPT, Gemini, Claude web),
expose localhost through a tunnel (for example `cloudflared tunnel --url
http://localhost:8787`) and start the Worker with `MCP_RESOURCE` set to the
tunnel URL:

```sh
npx wrangler dev --var MCP_RESOURCE:https://<tunnel-host>/mcp
```

The tunnel host must match the `MCP_RESOURCE` origin exactly.

### 1.4 Validate deployment artifacts without deploying

```sh
# Worker bundle check (no upload)
cd packages/worker
npx wrangler deploy --dry-run

# Inspect what would be published to npm
cd ../..
pnpm --filter @shellbri/cli pack --dry-run
pnpm --filter @shellbri/cli publish --dry-run --access public
```

`pnpm --filter @shellbri/cli pack --dry-run` must show only `dist/` (including
the bundled `dist/index.js`), `LICENSE`, `package.json`, and `README.md` (if
present). It must never include `.dev.vars`, `.wrangler`, or source maps with
secrets. `@shellbri/protocol` is private and bundled into `dist/index.js`; it
does not appear in the packed package's `dependencies`.

To test the packed CLI tarball:

```sh
pnpm --filter @shellbri/cli pack
npx --yes ./shellbri-cli-0.1.3.tgz --help
rm ./shellbri-cli-0.1.3.tgz
```

### 1.5 Reset local state if needed

```sh
rm -rf packages/worker/.wrangler/state
cd packages/worker
npx wrangler d1 migrations apply shellbri --local
```

---

## 2. GitHub setup

### 2.1 Create the repository

```sh
git init
git add .
git commit -m "Initial shellbri"
git branch -M main
git remote add origin git@github.com:kshg9/shellbri.git
git push -u origin main
```

Make the repository **public** if you want npm provenance attestations (npm
does not generate provenance for private repositories).

Before the first push, confirm `.gitignore` excludes `node_modules/`, `dist/`,
`.wrangler/`, `.dev.vars`, and logs. Check `git status` and `git ls-files` to be
sure no secrets are staged.

### 2.2 CI

`.github/workflows/ci.yml` runs on pushes to `main` and on pull requests:

- `npm ci` (lockfile-exact install)
- installs `fd` and `ripgrep` via apt (Ubuntu names the fd binary `fdfind`, so
  CI symlinks it to `fd` on `PATH`); the search-tool tests fail without them,
  by design
- `npm run check` (typecheck + tests)
- `npm run build`
- `pnpm --filter @shellbri/cli pack --dry-run` (the only publishable package;
  `@shellbri/protocol` is private and bundled into the CLI)

All actions are referenced by major version tag (`actions/checkout@v7`, etc.),
which Dependabot keeps updated via weekly PRs. `permissions: contents: read` and
`persist-credentials: false` keep the workflow token minimal.

### 2.3 Branch protection and repository settings

In GitHub → Settings:

- **Actions → General**: set workflow permissions to **Read repository
  contents** by default. Do not allow GitHub Actions to create/approve pull
  requests.
- **Branches → main**: require a pull request before merging, require the `CI /
  check` status check, disallow force pushes, and consider requiring linear
  history.
- **Tags**: protect release tags (`v*`) so only maintainers can create them.
- **Environments**: create an environment named `npm` (used by the publish
  workflow). Optionally add required reviewers so a release needs approval.
- **Dependabot**: `.github/dependabot.yml` opens weekly PRs for npm and GitHub
  Actions updates. Review them; do not auto-merge dependency bumps blindly.

### 2.4 Supply-chain hygiene

- Direct dependencies are pinned to exact versions; keep them that way.
- Commit `package-lock.json` and use `npm ci` in CI.
- Review lockfile changes in dependency PRs. A new transitive package or a new
  install script is a reason to look closer.
- `npm ci` runs install scripts for `esbuild` and `workerd` (needed for tests).
  Do not add dependencies with install scripts without reviewing them.
- Never store npm tokens in GitHub secrets. Use npm trusted publishing (below).
- Never commit `.dev.vars` or Cloudflare API tokens.
- Keep GitHub Actions on version tags (`@vX`); Dependabot will propose updates.

---

## 3. Deploy to Cloudflare

### 3.1 Log in and create resources

```sh
cd packages/worker
npx wrangler login
npx wrangler d1 create shellbri
npx wrangler kv namespace create OAUTH_KV
```

Copy the returned `database_id` and KV `id` into
`packages/worker/wrangler.jsonc`:

```jsonc
"kv_namespaces": [
  { "binding": "OAUTH_KV", "id": "<your-kv-id>" }
],
"d1_databases": [
  {
    "binding": "DB",
    "database_name": "shellbri",
    "database_id": "<your-d1-id>",
    "migrations_dir": "migrations"
  }
]
```

The `DeviceSession` Durable Object binding and its `v1` migration are already in
`wrangler.jsonc`. Do not remove them. If you later rename or add a Durable
Object class, add a new migration tag instead of editing `v1`.

### 3.2 Choose the public origin

Pick the URL users and MCP clients will use, for example
`https://mcp.example.com` or `https://shellbri.<your-subdomain>.workers.dev`.

Set `MCP_RESOURCE` in `packages/worker/wrangler.jsonc` to that origin plus
`/mcp`:

```jsonc
"vars": {
  "MCP_RESOURCE": "https://mcp.example.com/mcp"
}
```

The Worker rejects requests whose origin does not match `MCP_RESOURCE`, and
every OAuth token is bound to this exact URL. A custom domain is recommended
over `workers.dev` for a stable origin.

To attach a custom domain: Cloudflare dashboard → **Workers & Pages** →
`shellbri` → **Settings** → **Domains & Routes** → **Add** → **Custom Domain**.
TLS is automatic.

### 3.3 Apply D1 migrations remotely

```sh
npx wrangler d1 migrations apply shellbri --remote
```

This creates `users`, `console_sessions`, `devices`, and `pairing_codes`.

### 3.4 Set OAuth secrets

Create a **production** GitHub OAuth app (separate from the localhost dev app):

- Homepage URL: `https://mcp.example.com`
- Authorization callback URL: `https://mcp.example.com/auth/github/callback`

Then set the Worker secrets:

```sh
npx wrangler secret put GITHUB_CLIENT_ID
npx wrangler secret put GITHUB_CLIENT_SECRET
```

Optional Google sign-in (the button stays hidden until both are set):

```sh
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
```

For Google, add `https://mcp.example.com/auth/google/callback` as an authorized
redirect URI.

### 3.5 Build and deploy

From the repository root:

```sh
npm ci
npm run build
npm run deploy
```

`npm run deploy` runs the Worker's `predeploy` hook, which builds
`@shellbri/protocol` and `@shellbri/web` before `wrangler deploy`. The web
console is uploaded as static assets through the `ASSETS` binding.

If you deploy from `packages/worker` directly, run `npm run build` at the root
first so `packages/web/dist` exists.

### 3.6 Verify the deployment

```sh
curl -s https://mcp.example.com/api/session
# {"user":null,"providers":["github"],"mcpUrl":"https://mcp.example.com/mcp"}
```

Then:

1. Open `https://mcp.example.com` and sign in with GitHub.
2. On a machine with `fd` and `rg` installed, run:

   ```sh
   npx @shellbri/cli connect --url https://mcp.example.com --name "my laptop"
   ```

   Approve the code in the browser. The console should show the device online.
3. Add `https://mcp.example.com/mcp` to an MCP client, complete OAuth, and call
   `ping` / `list_devices` / `read`.
4. Watch logs if needed:

   ```sh
   cd packages/worker
   npx wrangler tail
   ```

### 3.7 Optional: deploy from GitHub Actions

The repository does not include a Cloudflare deploy workflow by default. If you
want one, create a Cloudflare API token with **Workers Scripts: Edit**, **D1:
Edit**, and **Workers KV Storage: Edit** permissions, add
`CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` as GitHub environment
secrets, and run `npm run deploy` in a workflow after CI passes. Keep the token
scoped to the account and rotate it if exposed.

---

## 4. Publish to npm

One package is published:

- `@shellbri/cli` — the CLI/daemon providing the `shellbri` binary. Its build
  bundles the shared schemas and wire types from `@shellbri/protocol`.

The Worker, web, and protocol packages are private and are not published.
`@shellbri/protocol` is built as a workspace dependency and bundled into
`packages/cli/dist/index.js` at build time.

### 4.1 npm account setup

1. Create an account at <https://www.npmjs.com/signup>.
2. Enable two-factor authentication (passkey/security key preferred, or TOTP).
3. Log in locally:

   ```sh
   npm login
   npm whoami
   ```

4. Create the `@shellbri` npm organization (free plan is fine for public
   packages) if you have not already, and confirm the name is available:

   ```sh
   npm view @shellbri/cli
   ```

   The `npm view` call should 404 (not taken yet). The `shellbri` binary name
   inside the package is unaffected by scoping.

5. Make sure `repository.url` in `packages/cli/package.json` matches your GitHub
   repository exactly. Trusted publishing and provenance require this.

### 4.2 First publish (manual, once)

Trusted publishing can only be configured after a package exists, so do the
first publish manually with 2FA:

```sh
pnpm run build
pnpm --filter @shellbri/cli publish --access public
```

npm prompts for your 2FA one-time password. Verify:

```sh
npm view @shellbri/cli version
```

### 4.3 Configure trusted publishing (OIDC)

Prerequisite: the workflow references an environment named `npm`, so create it
first. On GitHub: repository → **Settings** → **Environments** → **New
environment** → name `npm` → **Configure environment**. No protection rules are
required; optionally add yourself as a required reviewer so every release needs
a manual approval click. Commit and push the workflows first if you have not
(the environment page is enough for the OIDC claim to match).

Then, on the `@shellbri/cli` package page
(<https://www.npmjs.com/package/@shellbri/cli>), configure its trusted
publisher. (`@shellbri/protocol` is private and is bundled into the CLI, so it
needs no trusted publisher connection.)

1. Open the package page on npmjs.com → the **Settings** tab.
2. Under **Trusted Publisher**, click **Add Trusted Publisher connection for
   GitHub Actions**.
3. Fill in exactly (the provider and these fields are fixed once saved):
   - **Organization or user**: `kshg9`
   - **Repository**: `shellbri`
   - **Workflow filename**: `publish.yml`
   - **Environment name**: `npm`
   - **Allowed actions**: check **Allow npm publish** if you want releases to
     go out automatically (dist-tag management is not needed). Leaving it
     unchecked is npm's recommended maximum security — the workflow can only
     *stage* versions, and you approve each one on npmjs.com with 2FA before it
     goes live (staged publishing). Trade-off explained below.
4. Click **Set up new trusted publisher connection**.

Note the fine print npm shows while configuring: the connection cannot be
edited later — changing a field means deleting and recreating it. And the first
successful publish through it must happen within a time window (npm says 2
days) or the configuration expires and must be recreated.

Finish by hardening publishing access. On the same Settings tab, under
**Publishing access**, switch the radio to **Require two-factor authentication
and disallow bypass 2FA tokens** and click **Update Package Settings**.
Trusted publishing keeps working (it does not use tokens); granular access
tokens stop being able to publish.

npm-side details worth knowing (per npm's trusted-publishers docs):

- **Allowed actions**: `npm stage publish` is always allowed; `npm publish`
  must be checked explicitly, and configurations created after September 2026
  default to staging only. Leaving **Allow npm publish** unchecked keeps the
  connection stage-only: the workflow can stage a version
  (`npm stage publish`, npm CLI 11.15+), but a maintainer must approve it on
  npmjs.com with 2FA before it goes live. That is npm's recommended maximum
  security, at the cost of a manual approval per release; a solo maintainer
  who wants fully automatic releases checks the box instead. If a direct
  publish fails with an auth error despite matching fields, a missing
  **Allow npm publish** checkbox is the first suspect.
- **Validation is lazy**: npm does not verify the configuration when you save
  it. A wrong field only surfaces as a failed release. The fix is always
  delete-and-recreate — existing connections cannot be edited.
- **Expiry**: an unvalidated configuration expires 48 hours after creation
  (npm policy since October 2026). The first successful publish validates it
  permanently. So create the connections right before cutting a release, not
  days in advance.
- **Version floor**: publishing via OIDC requires npm CLI 11.5.1+ and Node
  22.14+. Node 24 (what the workflow uses) bundles npm 11.19.x, which
  qualifies; nothing extra needed.
- **Runners**: GitHub-hosted runners only; self-hosted runners are not
  supported by trusted publishing.
- **Limit**: up to 10 trusted publisher connections per package.

### 4.4 Release flow

The publish workflow (`.github/workflows/publish.yml`) runs when a `v*` tag is
pushed or on manual `workflow_dispatch`. It has two jobs:

`publish` (environment `npm`, permissions `contents: read` and
`id-token: write`):

- checks out the repo with `persist-credentials: false`,
- sets up pnpm and Node 24 with `registry-url` and no package-manager cache,
- runs `pnpm install --frozen-lockfile`,
- installs `fd` and `ripgrep` (the CLI search tests require them),
- runs `pnpm run check` and `pnpm run build`,
- publishes `@shellbri/cli` using OIDC, with automatic provenance:
  - a pushed tag `vX.Y.Z` verifies `packages/cli/package.json` matches `X.Y.Z`
    and publishes `@shellbri/cli`;
  - any other tag format fails with `Expected vX.Y.Z`;
  - `workflow_dispatch` (no tag) publishes `@shellbri/cli` without creating a
    GitHub Release.

`release` (`needs: publish`, only for `v*` tags, permissions `contents: write`):

- checks out the repo with `fetch-depth: 0` so git-cliff sees full tag history,
- generates release notes with `orhun/git-cliff-action@v4` using
  `cliff.toml` (`--latest --output release-notes.md`),
- creates the GitHub Release with `gh release create` and the generated notes,
  or updates it with `gh release edit` when the release already exists (for
  example, on a re-run).

`cliff.toml` configures git-cliff for Conventional Commits and groups entries
into Features, Bug Fixes, Refactor, Build & Packaging, CI, Documentation,
Maintenance, and Other, omitting version-bump commits.

`packages/cli/package.json` is the single version source of truth.
`@shellbri/protocol` stays private; the CLI build bundles it into
`packages/cli/dist/index.js`, so protocol changes ship by bumping the CLI
version and releasing a new CLI tag.

To release a new version:

```sh
pnpm -C packages/cli version patch -m "chore(cli): bump version to %s"
git push --follow-tags
```

`pnpm version` updates `packages/cli/package.json`, commits the bump, and
creates the `vX.Y.Z` tag. `git push --follow-tags` pushes both the commit and
the tag; the tag push triggers the Publish workflow. Use `minor` or `major`
instead of `patch` as needed.

The tag must be `vX.Y.Z` and match `packages/cli/package.json`; the workflow
fails before publishing if they differ or if the tag has any other format. You
can also run the **Publish** workflow manually from the Actions tab
(**workflow_dispatch**) to publish the current version without creating a
release.

Watch the workflow run (`gh run watch` or the Actions tab). A successful run
validates the trusted-publisher configuration end to end. If it fails with an
OIDC/trusted-publisher error, re-check §4.3 field by field — owner, repo,
workflow filename, environment name must match exactly. Do not publish the same
version twice; bump and re-release instead.

If the workflow fails before publishing (for example a test failure), fix the
workflow or code on `main`, then re-run it with
`gh workflow run publish.yml --ref main` (or re-run the failed job if the
workflow file itself did not change). The tag can stay where it is as long as
the version was never published. If the publish job succeeded but the release
job failed, re-run the failed release job or `git push` the tag again after
fixing; the release job edits an existing GitHub Release instead of failing.

Notes:

- Only `@shellbri/cli` is published. `@shellbri/protocol` is private and
  bundled into the CLI at build time; it does not appear in the packed CLI
  package's `dependencies`.
- The `publish` job verifies that the tag matches `packages/cli/package.json`
  before publishing; the `release` job runs only after publishing succeeds.
- Release notes come from `cliff.toml` and cover the commits since the previous
  `v*` tag; version-bump commits are skipped, and commits with an unrecognized
  prefix fall into Other.
- Provenance is generated automatically for public repositories (no
  `--provenance` flag needed) — it records, on the package page, that the
  tarball was built by `kshg9/shellbri`'s `publish.yml`. Your locally published
  0.1.0 has no provenance; every workflow-published version after it will.
- Never add an `NPM_TOKEN` secret. If a token is ever needed for a one-off
  operation, create a granular read-only token, use it, and revoke it.
- If the release fails with `ENEEDAUTH`/404, check in this order: `npm -v` in
  the job log (needs 11.5.1+), `id-token: write` present, then the §4.3 fields
  (owner, repo, `publish.yml`, environment `npm`), then the **Allow npm
  publish** checkbox on the npm connection.

---

## 5. Dependency and supply-chain monitoring

No CI step or secret is needed for this; the coverage comes from GitHub apps
and built-ins:

- **Dependabot** (already enabled via `.github/dependabot.yml`) opens weekly
  PRs for npm and GitHub Actions updates, and **Dependabot alerts** flag
  known CVEs in dependencies.
- **Socket** (<https://socket.dev>, free GitHub App, ~1,000 scans/month) is
  the chosen malware scanner: it catches *malicious* package behavior (install
  scripts, obfuscated code, credential theft) that CVE scanners miss. Install
  the Socket GitHub App on the repo; its free tier is enough.
- GitHub's built-in **secret scanning** is free on public repos — enable it in
  Settings → Advanced Security.
- Review lockfile changes in dependency PRs; a new transitive package or a new
  install script is a reason to look closer.

---

## 6. GitHub vs Tangled

Use **GitHub** for now. Reasons:

- npm trusted publishing (OIDC) is supported for GitHub Actions, GitLab, and
  CircleCI — not Tangled. Provenance and tokenless publishing are the main
  supply-chain wins here.
- GitHub Actions, branch protection, environments, Dependabot, and secret
  scanning are already wired up in this repo.
- Most contributors and MCP users expect GitHub issues/PRs.

Tangled (AT Protocol git forge) is worth mirroring to later for visibility, but
moving the primary repo there would mean giving up the npm trusted-publishing
integration and rebuilding CI. Keep GitHub as the source of truth for now.

---

## 7. Troubleshooting

| Symptom | Likely cause / fix |
| --- | --- |
| Worker returns 500 mentioning `MCP_RESOURCE` | `MCP_RESOURCE` origin does not match the request origin. Update `wrangler.jsonc` and redeploy. |
| GitHub sign-in redirects to `redirect_uri` mismatch | The GitHub OAuth app callback must be exactly `https://<origin>/auth/github/callback`. |
| Console loads but API calls 404 | `packages/web/dist` was not built before deploy, or the `ASSETS` binding is missing. Run `npm run build` and redeploy. |
| `find`/`grep` fail with "fd is required" / "rg is required" | Install `fd` and `ripgrep` on the paired machine (`brew install fd ripgrep`, `apt install fd-find ripgrep`). |
| Device shows offline | The daemon is not running or cannot reach the Worker. Run `shellbri daemon` and check `shellbri status`. |
| `wrangler d1 migrations apply` says no migrations | Run it from `packages/worker`; the `migrations_dir` is relative to that folder. |
| npm publish fails with `ENEEDAUTH` | Trusted publisher fields must match exactly: owner, repo, workflow filename `publish.yml`, environment `npm`; `id-token: write` must be set. |
| npm publish fails with provenance/repository error | `repository.url` in `package.json` must match the GitHub repo; the repo must be public for provenance. |
| `npm publish` says version already exists | Bump `packages/cli/package.json` before releasing; never publish the same version twice. |
| Local tests fail after changing `wrangler.jsonc` | Run `npx wrangler types --include-runtime=false src/env.d.ts` in `packages/worker` to refresh bindings. |

---

## 8. Post-deploy checklist

- [ ] `npm run check` and `npm run build` pass locally.
- [ ] `wrangler.jsonc` has real D1 and KV ids and the production `MCP_RESOURCE`.
- [ ] Remote D1 migrations applied.
- [ ] Production GitHub OAuth app callback matches the deployed origin.
- [ ] `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` set with `wrangler secret put`.
- [ ] Console loads, sign-in works, device pairs and shows online.
- [ ] MCP client completes OAuth and can call `ping` / `list_devices` / `read`.
- [ ] GitHub repo is public (for provenance), CI is green, branch protection on.
- [ ] Socket GitHub App installed on the repo; Dependabot alerts and secret scanning enabled.
- [ ] npm package published (`@shellbri/cli`).
- [ ] `npm` environment created on GitHub; trusted publisher configured for `@shellbri/cli` with **Allow npm publish** checked (or a deliberate stage-only choice).
- [ ] First workflow release succeeded (validates the trusted publisher; approve staged versions if stage-only); 2FA-disallow-tokens enabled on `@shellbri/cli`.
- [ ] `.dev.vars` and any local secrets are not committed.
