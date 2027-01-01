# 自用本体：组织层这套表用在自己身上是什么样

本目录不是模板。模板在 `templates/`（空表，给别人填）；本目录是同一套件填好的实例——被建模的对象是 `sofagent` 这个仓的组织层内核（`apps/db` 十四表 + `apps/bridge` 四件）。
判据正文在 `AGENTS.md` 与 `templates/data-model.md` §4，本目录只指向、不复制。本目录只装本仓自己这一个实例。

## 1. 三者分工

| 目录 | 是什么 | 给谁 |
|---|---|---|
| `templates/` | 空白件加虚构示例行 | 给别人填 |
| `ontology/` | 同一套件，填本仓真实数据 | 维护者自己看；读者看「作者自己也这么用」 |
| `apps/db/schema.sql` | 机读正本：十四表列定义 | 所有人 |

同名不同物：`objects` `actions` `verify` `bots` `graph` 在 `templates/` 是空表、在本目录是实例；`graph` 只在 `templates/` 与本目录设。

`ontology/export.json` 是本目录本体套件的导出样例（`tech-dev`/`legacy` 两对象）。
`apps/bridge/test/fixtures/export.json` 是 `up` 不带 `--ontology` 时内置 `FIXTURE_EXPORT` 的 `ticket` 单对象夹具运行态落点。
两者同名不同物，勿混作同一份默认本体。

让 `up` 加载运行时本体导出文件用 `--ontology <路径>`，例如 `npm run up -- --ontology ontology/export.json`。
该样例含 `tech-dev`/`legacy` 对象，与默认 `ticket` 种子对象不同。

改完本目录 `.md` 后生成运行时 JSON 分两步（导出器脚本仓内不提供、执行方自备）：
先设 `SOFAGENT_FDEING_EXPORT` 指向邻仓 fdeing 的 `tools/export.mjs` 导出本体 JSON 到临时文件，再用本仓 `toRuntime` 转换：

```sh
node "$SOFAGENT_FDEING_EXPORT" --root ontology --out /tmp/fdeing-export.json
node --input-type=module -e 'import fs from "node:fs"; import { toRuntime } from "./apps/bridge/src/ontology-map.mjs"; fs.writeFileSync("/tmp/runtime-ontology.json", JSON.stringify(toRuntime(JSON.parse(fs.readFileSync("/tmp/fdeing-export.json", "utf8")))));'
npm run up -- --ontology /tmp/runtime-ontology.json
```

导出器原输出缺运行时 `actions` 映射，不能直接喂 `--ontology`（会报 `$.actions` 缺失）。
须经 `apps/bridge/src/ontology-map.mjs` 的 `toRuntime` 转换后，再用 `npm run up -- --ontology ...` 加载。

## 2. 只存骨架，不存实质

| 层 | 例子 | 进不进 |
|---|---|---|
| 骨架 | 对象有几档状态、谁有权改、下一步缺什么 | 进 |
| 实质 | 某个 bot 的绩效、某次审批的金额、客户现场 | 不进 |

把实质塞进来，结果就是填表通过：表单全勾了，事情没做。

## 3. 用法：怎么读，怎么改

读：先看 `objects` 第 6 节「当前状态」，再看 `verify` 第 2 节第 1 问「这件对象现在卡在哪一档、该谁动」。

改：状态由 `actions` 的动作推进，不由手改；十四表列定义在 `apps/db/schema.sql`，本目录不动它。

判：七门由 `check-ontology` 判（rc=0 才算合规）。尺子住 `sofagent-fdeing` 仓，本仓不提供、执行方自备：
`SOFAGENT_FDEING_CHECK` 指向其 `tools/check-ontology.mjs`，未设或文件不存在即**不可判（fail-closed）**，不拿「没跑」当「合规」。

闭集只有两个判定名：跑了且有门红是 `gates_fail`；缺尺子没跑成是 `not-measured`，不作合规，人工核对不替代 `rc=0` 验收。

```sh
node "$SOFAGENT_FDEING_CHECK" --root ontology
```

「七门」第 7 门（本体结构门）同样由该仓外尺子判，本仓不提供。

## 4. 占位符

本目录不放空骨架：要空表去 `templates/`（每张表都有示例行，删掉即可）。本件回答的是「占位符在哪」，不是再给一份。
本实例不省列：七门读的正是这些列，省一列门就判 `gates_fail`（尺子为仓外件，缺尺子即 `not-measured`，见 §3）。

## 5. 反例

- **把本目录当模板抄**：示例是「本仓」，不是「你的仓」；要空表去 `templates/`。
- **把十四表列定义抄进来**：两处正本，改一处必漏一处；列定义只认 `apps/db/schema.sql`。
- **把实质写进来**：门过没过看证据，不看本目录里的一句话。
- **省列不登记**：模板允许省列，但省了要在本节逐条写明理由；本实例一列未省。

## 6. 边界

本目录不设判据、不设阈值、不替 `apps/db` 说话。它只有一个用处：让读者看见这套方法在作者自己身上跑成什么样；跑不成，说明这几件不够用。
