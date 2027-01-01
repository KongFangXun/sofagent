# 非自证门控判据候选与回放校准

本目录定位：提供交接与出域门控的非自证判据候选、离线回放校准工具与 Ed25519/HMAC 验签部署脚本；只产待签核草案，绝不代老板签生产阈值。

## 1. 装什么（文件入口与路径）

本目录判据沿用现网 `s1a` 原有 JSON 键名，不附私有字段。固定映射 `action-*` 对应 `c-submit/c-reroute/c-reject.json`。

| 路径 | 装什么 | 怎么用 / 目标名 |
| --- | --- | --- |
| `criteria/action-submit.json` | 交付缺证据或含阻断错误风险判据 | 动作目录 `c-submit.json` |
| `criteria/action-reroute.json` | 改派目标错配或缺目标风险判据 | 动作目录 `c-reroute.json` |
| `criteria/action-reject.json` | 退回缺原因码或证据风险判据 | 动作目录 `c-reject.json` |
| `criteria/egress-risk.json` | 出域含秘密/敏感上下文判据 | 仅显式 `--only` 才写 `gate-noul.json` |
| `calibrate.mjs` | 离线回放、阈值搜索与草案/报告生成 | `node calibrate.mjs --cases <jsonl> --out <dir>` |
| `deploy-signed.mjs` | 默认 dry-run 的 Ed25519/HMAC 验签部署器 | 默认只读预览，人签名后 `--apply` |

测试入口：`node --test apps/channel-dsh/test/gate-calibration.test.mjs`。家族内其余脚本见上级 `station/` 目录。

## 2. 现网语义与 s1a 补丁协同（已核源码）

- `noul` 读数：`dist.noul = P(yes=满足)`；本包题面「满足=风险存在」，故风险分越高越该 ask。
- 旧口径盲区：原版 `top1Of` 取 `max(p,1-p)`（恒 ≥0.5 且抹掉极性），现网 `t1`（0..4=ask、5..9=local）恒落 `local` 全放。
- 极性补丁（`resolve-action.js`）：`noul` 且 `thresholdRef` 带 `t2-nonself-cert-` 前缀时 `top1=dist.noul`（其余照旧 `max(p,1-p)`）。
  - 极性补丁不看开关；风险方向十档表（低 `local` 高 `ask`）必须与极性补丁同批上线，禁止方向错配。
- `S1A_GATE_STATE_ENABLED`（默认关总开关）：非 `'1'` 时发 remote 的 `state` 恒为 `''`；仅 `'1'` 时透传 ≤800 字符并过 `guardEgress`。
- s1a 构造函数在 `src/gate/state-text.js`（`buildActionState` / `buildEgressState`），动作链与 EGRESS `judge → adapter` 链路已接好。
- 生命周期：`readStateRow` 先按 `(criterion_id, version)` 精确查，缺行回退 `is_current=1`；非 `derived` 或缺已复核阈值一律 `ask`。
- EGRESS 口径：Q1 `p>=0.5` 判含敏感、置信度 `<0.55` 转 `block`；Q1=no 且规则零命中落 `local`；Q1=yes 若 Q3 达标且 Q2 为 `local` 也落 `local`。

## 3. 离线校准怎么用（本地模拟不作生产证据）

- 用法：JSONL 每行含 `context`、`expectedLabel`（`pass/ask`）与可选 `criterionId`；`node calibrate.mjs --cases <jsonl> --out <dir>`。
- `--decider-cmd` 可注入隔离环境真实模型包装；默认零外呼本地模拟器标 `deciderMode:'local_mock_simulation'`。
- 边界声明：本地模拟校准仅验证阈值计算与流程逻辑，不作为生产阈值 ECE 证据；正式签核前须用真实判定模型在隔离环境跑回放。
- 产物：`replay-metrics.json`、`threshold-draft.json`（`signoff:null`）与 `CALIBRATION-REPORT.md`；`--cases` 不存在等错误干净退出码 `2`。
- 门禁字段是 `achievable`：样本不足 5（常量 `MIN_POSITIVE_SAMPLES`/`MIN_NEGATIVE_SAMPLES`）或读数恒等退化时 `achievable:false` 且 `fpr:null`。
- 搜索顺序：先最小化 FNR（目标 0）再最小化 FPR（默认上限 0.5，`--max-fpr` 可调），不可达则草案省略该行。
- Q3 `max_score`：草案 `max_score:null` 且 `requires_separate_q3_score_calibration:true`，`lifecycle` 闭锁使 s1a 双重拒读。

## 4. 审批单签名（生产推荐 Ed25519；兼容 HMAC 13 键）

- 为何升级：HMAC 对称密钥须放在服务器供 `--apply` 验签，能读到该 key 的服务器进程或 AI（root）即可自签老板审批单。
- Ed25519 非对称：服务器只放公钥（0644/0640），私钥只在老板本机，服务器 root 也无法代签。传 `--pubkey-file` 即锁死 Ed25519 拒退 HMAC。
- 载荷与密钥：Ed25519 为 14 键（原 13 键加 `alg='ed25519'`，`ED25519_CANONICAL_KEYS`）；`signoff` 为签名 base64url（恰 64 字节）。
  - 私钥 PKCS8 PEM、非软链、`0600/0400`、属主 euid/root；公钥 SPKI PEM 非 group/world 可写。
- 老板本机三步（`<KEY_DIR>` 须不存在或为空目录；`<D>`=目标 realpath、`<DB>`=s1a 库、`<DR>`=草案、`<S>`=s1a 仓根）：
  1. 生成密钥对：`node deploy-signed.mjs --gen-ed25519-keypair --out-dir <KEY_DIR>`
     （目录 `0700`、私钥 `0600`、公钥 `0644`；非空目录 rc=2 拒覆盖；stdout 仅公钥路径与 sha256 指纹，不打印私钥）。
  2. 私钥签名并核对十档预览（生成 `0600` `so.json`，stderr 列 `band_0..9`）：
     ```bash
     node deploy-signed.mjs --make-approval --target-dir <D> --signer boss-l1 \
       --ed25519-key-file <KEY_DIR>/ed25519-private.pem --db <DB> --threshold-draft <DR> \
       --ttl-seconds 1800 --approval-out so.json
     ```
  3. 公钥传服务器 `<PUBKEY_ON_SERVER>`（私钥永不上服务器），审批单传服务器后执行：
     ```bash
     node deploy-signed.mjs --apply --target-dir <D> --signoff-file so.json \
       --pubkey-file <PUBKEY_ON_SERVER> --db <DB> --s1a-src <S> --threshold-draft <DR>
     ```
- **跨机签署 `--offline-sign`（Mac 签 → Linux 服务器 apply）**：仅作用于 `--make-approval`/`--print-signing-payload`，不做本机 realpath，
  只做字符串规范化（须 `/` 开头绝对路径、无控制字符与 `..` 段、posix 归一去尾斜杠），stderr 打 `offline_sign=true ...` 供核对。
  `--threshold-draft` 与 `--ed25519-key-file` 仍是 Mac 本机文件；`--apply` 传 `--offline-sign` 直接 rc=2，服务器 realpath/公钥校验不减。
  ```bash
  # Mac 本机签服务器生产路径（草案 <DR> 须为覆盖全部所选动作 ref 的真实校准草案）：
  node deploy-signed.mjs --make-approval --offline-sign --target-dir /var/lib/sofagent/s1a/criteria \
    --db /var/lib/sofagent/s1a/s1a.db --tenant t-default --threshold-draft <DR> \
    --ed25519-key-file <KEY_DIR>/ed25519-private.pem --signer boss-l1 --ttl-seconds 1800 --approval-out so.json
  # 服务器执行（不带 --offline-sign；<S> 为服务器 s1a 仓根）：
  node deploy-signed.mjs --apply --target-dir /var/lib/sofagent/s1a/criteria \
    --signoff-file so.json --pubkey-file <PUBKEY_ON_SERVER> \
    --db /var/lib/sofagent/s1a/s1a.db --s1a-src <S> --threshold-draft <DR> --tenant t-default
  ```
  - env：私钥 `GATE_SIGNOFF_ED25519_PRIVKEY_FILE`、公钥 `GATE_SIGNOFF_ED25519_PUBKEY_FILE`。`--pubkey-file` 优先于 `--key-file`。
  - 两者都不传按原缺 key 规则拒（rc=2）。AI 在生产绝不代签、绝不代跑 `--make-approval`。

**兼容 HMAC（13 键，仅测试/隔离环境）**：`--key-file <K>`（0600/0400 非软链 ≥32 字符）或 env `GATE_SIGNOFF_KEY_FILE`；
13 键不含 `alg`（单参 `canonicalSigningPayload` 不变），`timingSafeEqual` 验签；命令同上将公钥参数换 `--key-file <K>`。

## 5. 部署安全边界、EGRESS 防误写与阈值入库

- OS 权限闸：`targetDir` 非软链、`mode&0o022===0`、uid∈{0,euid}；审批单同权限闸；不符或验签失败退出码 `2` 零副作用，dry-run 不写盘。
- **默认不含 EGRESS Q1**：默认只部署动作三件；`gate-noul.json` 不受 sqlite 保护，替换立即改变 4319 线上判定！
- 替换 EGRESS Q1 须：部署 `--only gate-noul.json` + 审批单 `files` 含它 + `allow_egress_replace===true`。
- `--allow-egress-replace` 只认显式旗标：不带旗标时 `--only gate-noul.json` 也签 `false`，apply 必拒；须显式加该旗标才签 `true`。

阈值与生命周期落库（`--db` + `--s1a-src` + `--threshold-draft`）：
- `--threshold-draft` 必传（签名与 apply 同文件）：格式 `thresholdsTable.rows` 或 `thresholds` 数组，覆盖所选动作 ref。
- 十档闭集：每档仅字符串 `'local'`/`'ask'`（拒 `'pass'`、`'local '`、数值——`verdictOf` 非 `ask` 即 `pass`），至少一档 `ask`，方向不倒置。
- 老板可见性：stdout 为纯 JSON 且含 `thresholds_preview`（十档对象），stderr 打印十档行；apply 日志打印 `threshold-plan` 与落库 `version`/`value`。
- 幂等与回读：仅最新已复核未退役行同值才跳过，否则新插版本；提交/rename 前 `readThreshold` 回读一致否则回滚（改阈值须重签）。

`--files-only`、`pin` 跨租户与原子回滚：
- `--files-only`：`--apply` 无 `--db` 部署动作判据默认拒（rc=2），须显式加 `--files-only`（只换文件不写库，判据可能全转 `ask`）。
- `pin` 跨租户：`is_current` 无租户维度，翻转会全局切版（无本阈值租户 fail-closed 转 `ask`），日志按 `criteria_state`/`criteria_set_pointer` 命名。
- 精确 `criterion_version` 行使 `readStateRow` 直中目标行，`pin` 后无 `candidate` 行使 `S1A_GRAY_PCT` 不介入选版。
- 原子顺序：`.tmp` 先登记路径再写并 `fsync`、`.bak` 备好 → SQLite 事务写库+回读 → 事务内 rename → 提交；失败全回滚。
- 新目录/空目录（含 0700）：目标不存在时原字节记 `null` 不抛 ENOENT；回滚删除新建文件、恢复原字节并清全部 `.tmp`/`.bak`。
- 文案区分：预检失败打印「预检/验签未通过（零写入）」；进入写入/事务后失败才打印「写入/事务失败，已回滚事务并恢复文件」。
