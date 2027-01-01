<p align="center">
  <img src="./sofagent.png" alt="sofagent logo" width="120" />
</p>

# sofagent

Bot operations on an org chart: every case walks the chart; where it stalls, who signed, one screen. [中文](README_CN.md)

## 1. What this is

The product main repository of the sofagent family: Console plus governance kernel (four ledgers, approvals, audit), and
the family's front door for naming, red lines and navigation. Around the S1A product body it consumes S1M judgement
items, records SEAL signatures, and does five things: read outside, identify the caller, open handoffs, record, present.
The Console shows the organisation its bot workforce: what runs, what is stuck, who signs, cost and outcome.

DSH (DeepSeek Harness Super Agent) is the first host and the only one with ledger flow-back. Any MCP client connects
directly to `127.0.0.1:13094/mcp` (`handbook/mcp-client-onboarding.md`); without DSH the ledgers, Console, MCP shell,
CLI and Feishu approval cards run on their own. Other-host bridges: out of scope (see `apps/channel-dsh/`).

## 2. Quickstart
> Full install (six-repo clone, DSH / Feishu / agent): [handbook/install-guide.en.md](handbook/install-guide.en.md).

From the repo root, Node >= 22:

```sh
export SOFAGENT_TOKEN_SECRET="$(openssl rand -hex 32)"
export SOFAGENT_SEAL_BIN="<path-to-sofagent-seal>/dist/cli.js"
npm run seed
npm run up
```

`npm run up` starts the Console in the foreground on `127.0.0.1:8787` (`--port <n>` changes it); Ctrl-C stops it.
Replace `<path-to-sofagent-seal>` with your local `sofagent-seal` checkout after `npm run build`; ledger, seal-cwd and
recovery details: [handbook/install-guide.en.md](handbook/install-guide.en.md) §3. Default shape: `ticket` fixture
ontology, gate `stub`, `mock` dispatch; runtime export via `--ontology <path>`. Real DSH (Team Bot): see
[handbook/air-station-dsh-config.md](handbook/air-station-dsh-config.md).

In a second terminal, with the same secret, issue a token and read the queue:

```sh
export SOFAGENT_TOKEN_SECRET="<same value as above>"
TOKEN="$(node apps/bridge/src/identity.mjs issue --db .sofagent/console.db --source manual --userid u1)"
curl -s -H "Authorization: Bearer $TOKEN" 'http://127.0.0.1:8787/v1/todo?org=u1'
```

- `npm test` — full regression (CLI runner `20/20 绿` + suites; set `SOFAGENT_SEAL_BIN` & `SOFAGENT_FDEING_EXPORT`)
  · `npm run doctor -- --db .sofagent/console.db` — checks the 14 tables.
- MCP clients and DSH onboarding: [handbook/mcp-client-onboarding.md](handbook/mcp-client-onboarding.md) ·
  [handbook/air-station-dsh-config.md](handbook/air-station-dsh-config.md).

## 3. Family

| Repository | Role | Entry |
|---|---|---|
| `sofagent` | product main repository (packaging + Console) and facade | [GitHub](https://github.com/KongFangXun/sofagent) |
| `sofagent-s1a` | S1A product body: task ledger, trigger plane, gate layer | [GitHub](https://github.com/KongFangXun/sofagent-s1a) |
| `sofagent-seal` | SEAL signing layer: intercept + record | [GitHub](https://github.com/KongFangXun/sofagent-seal) |
| `sofagent-s1m` | judgement item release | [GitHub](https://github.com/KongFangXun/sofagent-s1m) |
| `sofagent-ratchet` | loop governance protocol | [GitHub](https://github.com/KongFangXun/sofagent-ratchet) |
| `sofagent-fdeing` | methodology and criteria benchmark | [GitHub](https://github.com/KongFangXun/sofagent-fdeing) |

S1A = S1M + SEAL; FDEing is the methodology, RATCHET the driver — neither is a summand.
Names and scope: [`FAMILY.md`](FAMILY.md).

## 4. Next steps

- New here or an agent: [`AGENTS.md`](AGENTS.md) (protocol, demo fixture); capability owners: [`FAMILY.md`](FAMILY.md).
- Release notes: [`changelog/v1/v1.0.0.md`](changelog/v1/v1.0.0.md). Security: [`SECURITY.md`](SECURITY.md).
  Contributing: [`CONTRIBUTING.md`](CONTRIBUTING.md). Conduct: [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md).
  Skill: [skill/sofagent/SKILL.md](skill/sofagent/SKILL.md); templates: [templates/README.md](templates/README.md).

MITNC-1.1 licensed (source-available, not OSI open source); see `LICENSE` and `PATENTS`.

<!-- sync-probe: 2027-01-01T18:25:21Z -->
<!-- probe: verify station-sync restarts all three services (console+bridge+forward). Safe to revert. -->
