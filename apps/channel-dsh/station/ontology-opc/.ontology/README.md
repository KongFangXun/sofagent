# OPC 六仓研发本体正本目录

本目录五张表件（`objects.md` · `actions.md` · `bots.md` · `graph.md` · `verify.md`）为表格正本，表头与 `sofagent-fdeing/templates/` 逐字一致。
放在 `.ontology/` 隐藏子目录的原因：主仓 `STANDARD/docs-types.mjs` 的 `typeOf` 仅对仓根 `ontology/` 或 `templates/` 前缀归类 C2，
嵌套在 `apps/channel-dsh/station/ontology-opc/` 下的非 README `.md` 会判「未归类」；`collect` 跳过点目录，故五件正本收在此处，
同时保留官方 `check-ontology.mjs` 与 `export.mjs` 可读的完整目录结构。

验证与导出（在外层目录或任意工作目录执行，`--state-dir` 与 `--out` 均须在本目录之外）：

1. `node <sofagent-fdeing>/tools/check-ontology.mjs --root <本目录> --state-dir <仓外临时目录>` → 七门 + bots 全绿，rc=0。
2. `node <sofagent-fdeing>/tools/export.mjs --root <本目录> --out <仓外临时文件> --state-dir <仓外临时目录>` → 官方正本导出 JSON。
3. 外层 `export.json` 为供主仓 `loadOntology` 直接消费运行时契约（`object_id` / `actions[]` / `transitions[]` / `reject_reasons`）的编译产物：
   由外层 `build-runtime.mjs` 确定性生成（脚本内部调官方 `export.mjs` 到 `mktemp` 临时目录并固定 `--now`），叠加与现生产一致的四个共享运行时动作参数
   （`reroute`/`submit`/`reject`/`approve` 的 `when` 与 `to`，其中 `reject.from_states` 为 `["pending_sign"]`）及八码 `reject_reasons` 编译生成。
4. 防漂移：运行 `node build-runtime.mjs` 重新生成；`node build-runtime.mjs --check` 只比对不写盘（漂移退出码 1）；单测含字节一致校验。
