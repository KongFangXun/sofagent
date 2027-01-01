# sofagent Install Guide (Six Repositories · EN)

The complete path from zero to a reachable Console: prerequisites → six-repo pull → five-step install → DSH
onboarding → Feishu onboarding → WorkBuddy and other agents → acceptance commands.
Chinese counterpart: [install-guide.md](install-guide.md) (sections ①–⑦ correspond one-to-one).

## 1. Prerequisites

| Item | Requirement | Check |
|---|---|---|
| Node | >= 22 (`sofagent-s1a` compiles `better-sqlite3` natively; `sofagent-seal` declares `engines >=24` but its build uses devDependencies only and passes on Node 22 in practice) | `node -v` |
| git | Any recent version with access to `github.com` | `git --version` |
| npm | Bundled with Node; used only by `sofagent-seal` and `sofagent-s1a` | `npm -v` |
| DSH host | **Optional**. Affects section ④ only; without DSH the ledgers, Console, MCP shell, CLI and Feishu approval cards run on their own | — |
| Feishu app | **Optional**. Affects section ⑤ only; needs `FEISHU_APP_ID` / `FEISHU_APP_SECRET` | — |

When a remote is still an empty repository, `scripts/setup-family.mjs` creates the directory with no commit and
prints an `empty remote` notice; an existing local clone keeps working either way; after the release push,
`git pull` in each repo brings the full content.

The six repositories must sit **flat in one parent directory** (`FAMILY.md §1` layout rule: no nesting; cross-repo
relative paths depend on this shape):

```text
<parent>/
├── sofagent/            product main repo (Console + governance kernel, facade) — zero npm deps, no install
├── sofagent-s1a/        S1A product body: task ledger, trigger plane, gate layer — npm install (1 native dep)
├── sofagent-seal/       SEAL signing layer: intercept + record — npm install && npm run build
├── sofagent-s1m/        judgement item release — plain files, nothing to do
├── sofagent-ratchet/    loop governance protocol — plain files, nothing to do
└── sofagent-fdeing/     methodology and criteria benchmark — plain files, nothing to do
```

## 2. Six-repo Pull

Pick one of two routes.

**Route A · script (recommended)** — run from the main repo root; clones all six into the parent directory (flat)
and installs/builds seal and s1a:

```sh
node scripts/setup-family.mjs                 # full: clone + install + build
node scripts/setup-family.mjs --dry-run       # print the commands only, touch nothing
node scripts/setup-family.mjs --skip-build    # clone only, no install / build
```

Behaviour: a repository that already has a clone only runs `git fetch --all` (idempotent); a failed clone prints
`[skip] <repo>: <reason>` and the loop moves on without aborting;

`--root <dir>` overrides the parent directory (default: the main repo's parent), `--owner <owner>` overrides the
GitHub owner (default `KongFangXun`).
Last line reads `setup-family 完成：clone <n>/6 · fetch <m> · skip <k> · build ok <j>/2 · 失败 <f>` (the build segment is
marked "not executed" under `--dry-run`); exit code is always 0 under `--dry-run` (prints commands only, never
clones), and otherwise 0 if and only if the main repo is in place (first-time clone and idempotent fetch both count).

**Route B · by hand** — the six `git clone` lines and the build order live in
[install-quickstart.md](install-quickstart.md).

## 3. Five-step Install

Same sequence as the [README.md §2](../README.md) Quickstart, with the seal build and `SOFAGENT_SEAL_BIN` spelled out.

```sh
# 1) Build seal (the only repo with a build step)
cd sofagent-seal && npm install --no-audit --no-fund && npm run build      # expect no error; dist/cli.js appears

# 2) Export the seal entry point (absolute path)
export SOFAGENT_SEAL_BIN="$PWD/dist/cli.js"                                  # the dist/cli.js from step 1

# 3) Back to the main repo; mint the token secret (zero npm deps, no lockfile — skip npm install / npm ci; a bare npm ci fails EUSAGE)
cd ../sofagent && export SOFAGENT_TOKEN_SECRET="$(openssl rand -hex 32)"     # unset → up refuses to start; setting later does not backfill

# 4) Seed the demo database
npm run seed                                                                 # expect .sofagent/console.db

# 5) Start the Console
npm run up                                                                   # expect listening on 127.0.0.1:8787; Ctrl-C stops
```

`SOFAGENT_SEAL_CWD` is the seal subprocess working directory (default: the starting shell cwd; auto-created if
missing); the ledger lands at `<SOFAGENT_SEAL_CWD>/.seal/trail.jsonl`.
Without `SOFAGENT_SEAL_BIN`, signing a session-anchored item can return 200 with `seal.written:false` (broken
chain), and the next `up` rejects on `accept-no-seal` drift — re-run `npm run seed` to rebuild the demo database
(the sibling `export.json` is overwritten as well).

In a second terminal, with the same secret, issue a token and read the queue:

```sh
export SOFAGENT_TOKEN_SECRET="<same value as step 3>"
TOKEN="$(node apps/bridge/src/identity.mjs issue --db .sofagent/console.db --source manual --userid u1)"
curl -s -H "Authorization: Bearer $TOKEN" 'http://127.0.0.1:8787/v1/todo?org=u1'   # expect a JSON array
```

## 4. DSH Onboarding

With DSH attached the deployment becomes the Team Bot. Two artefacts in the main repo are involved:

- `plugin/cordis-plugin-sofagent-main/` — the Cordis tool-set forwarding plugin (seam `non-seam:tool-set`;
  `cordis.patch.yml` mounts `sofagent-main` via `- insert:`), forwarding the 5 MCP tools only.
- `apps/channel-dsh/source-agent/` — the agent-http dispatch surface (`index.mjs`, default port `13091`), deployed
  into a standalone plugin directory readable by DSH.

The four mount steps (deploy → resolve `zod` → `cordis.patch.yml` insert → reload and check `GET /healthz` returns
`ok:true`) and the `.strict()` two-key constraint (`port` / `tokens`, never `host`) live in
[handbook/air-station-dsh-config.md §3](air-station-dsh-config.md#3-dsh-源码约定与-cordis-挂载步骤) and are not duplicated here.

## 5. Feishu Onboarding

- Secrets come from environment variables only: `FEISHU_APP_ID` / `FEISHU_APP_SECRET`; never written to config files
  or committed.
- Whether the Feishu surface is mounted is decided by the start flag: `npm run up -- --feishu` (omit it and the
  surface stays off; ledgers and Console run as usual).
- Approval signing and rejection happen only when a human taps the nonce-bearing Feishu approval card; neither the
  MCP shell nor the Cordis plugin exposes `sign` / `reject`.
- Seal trail location: `<SOFAGENT_SEAL_CWD>/.seal/trail.jsonl` (the starting shell cwd when unset);
  `SOFAGENT_SEAL_BIN` must be set, otherwise Feishu-card signing returns `seal.written:false`.

## 6. WorkBuddy and Other Agents (No DSH Needed)

Without DSH, any MCP client can attach to the main repo's MCP surface directly: WorkBuddy / Codex go through the
one-shot script `apps/mcp/setup-client.mjs` (idempotent merge, automatic backup, post-write handshake, never prints
the token);

other clients go through the HTTP gateway or local stdio. Argument constraints, the manual WorkBuddy "trust" step,
token issuance and troubleshooting live in
[handbook/mcp-client-onboarding.md §4](mcp-client-onboarding.md#4-方式二一键脚本配置-workbuddy-与-codex) (one-shot script) and
§3 / §5 of the same document (gateway / stdio).

## 7. Acceptance Commands

Run from the main repo root (`npm test` needs `SOFAGENT_SEAL_BIN` and `SOFAGENT_FDEING_EXPORT`; the latter falls back to
`tools/export.mjs` in the sibling `sofagent-fdeing` clone when the default build is in place):

| Command | Expected |
|---|---|
| `npm test` | Summary line `20/20 绿` |
| Same run (`node --test` section) | `# pass 123` and `# fail 0`; rc=0 |
| `npm run doctor -- --db .sofagent/console.db` | `表数：14 / 期望 14` (all 14 tables); `判决：OK`; rc=0 |
| `curl -s -H "Authorization: Bearer $TOKEN" 'http://127.0.0.1:8787/v1/todo?org=u1'` | A JSON body (`up` running, token issued as in section ③) |
