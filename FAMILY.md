# FAMILY

家族仓对照与命名的唯一源。任何文档、包、制品、tag 的命名以此为准；别处不一致，改别处。

## 1. 仓对照

六个仓一次列全：产品主仓一仓（兼门面）不入公式，其余五仓与公式词汇表逐词对应。列是域词角色、scope、制品、版本轨道、域内实现。

| 仓名 | 域词角色 | 包 scope | 制品名 | 版本轨道 | 域内实现 |
|---|---|---|---|---|---|
| `sofagent` | **产品主仓**（封装 + Console，兼门面；不占域词位） | — | — | `v1.0.0` 起 | 组织层十包（`apps/bridge` · `channel` · `channel-dsh` · `channel-feishu` · `console` · `db` · `cli` · `deploy` · `mcp` · `model-gateway`）；判据与造料在子仓 |
| `sofagent-s1a` | **S1A**（产品本体） | — | — | `v1.0.0` 起 | 任务账本 + 触发面 + 门控层 + 出口三命令 |
| `sofagent-seal` | **SEAL**（加数一） | — | — | `v1.0.0` 起 | 签章层：拦 + 记 |
| `sofagent-s1m` | **S1M**（加数二） | `@sofagent-s1m/*` | `sofa-v1-jepa`（HF / ModelScope · 一代一族） | `v1.0.0` 起 + **制品代数独立轨道** | 判定件全生命周期（后训练产线 + 发布面） |
| `sofagent-ratchet` | **RATCHET**（**驱动者**，不占加数位） | — | — | 独立轨道（不与四仓同时点打 tag） | **循环治理 runtime**（`tools/ratchet.mjs` 十命令：核心六 plan · run · status · loop · verify · replan + 登记扩展四 exit-check · reopen · report · ledger lint）+ 协议 + 反例语料；loop/CRAFT 归此 |
| `sofagent-fdeing` | **FDEing**（方法论） | — | — | `v1.0.0` 起 | 方法论 + 判据基准 + 本体套件与尺子 |

**公式一句话**：`S1A = S1M + SEAL`；FDEing 是方法论，RATCHET 是驱动者，两者都不占加数位。**域词仓 = 公式词汇表逐词对应**，公式里没有的域词不成仓；
产品主仓 `sofagent`（兼门面）不入公式，六仓 = 主仓一 + 域词仓五。

公式与域词由本文件定义，改动属产品定义变更，走 §5 第 2 条。公式词汇表封闭（五个域词），
故 §1 表行数有上限，属固定结构：域词仓五行 + 产品主仓一行。
本表是**承诺**：表内 scope · 制品 · 版本轨道为建仓时的约定。
实际与表不符时，改实际或改本表（人裁），不得两处并存。
**seal 的 scope 已裁**：改表不改实际——`seal` 在 npm 已被他人占用，本仓名为避让所选。

表中 `—` 表示不适用或无；`（待建）` 表示只有约定、仓内尚无实现，建成（该仓有 `README.md` 与 `AGENTS.md` 且过门禁）时删去这三个字。

**RATCHET 更正**：本表原写「纯文档仓」，与事实不符。仓内有 `tools/ratchet.mjs`（十命令 runtime：核心六 + 登记扩展四）、
`handbook/` 七篇、`corpus/` 反例语料一例一攻击、运行时五条保证（worktree 隔离 · 进程回收 · 基线三查 · 越界边界拦截（判据正本：tools/ratchet.mjs） · 宪法/尺子 hash）。
当前无 `package.json`，故 scope 与制品名仍为 `—`；插件化（挂 DSH）后补。

**布局**：仓集合平铺在同一父目录，不嵌套；跨仓相对路径依赖此结构。

## 2. 命名法则三条

三条法则管住全部命名，反例是常见错法。

| # | 法则 | 反例 |
|---|---|---|
| **N1** | 子仓前缀 `sofagent-<域>`，产品主仓名为 `sofagent`；制品名见 §1 | `seal-sofagent` / `s1a-seal` |
| **N2** | **域词必须对得上公式里的角色**；公式即命名法 | 造 `sofagent-agent`（公式里没有「agent」） |
| **N3** | **不造独立 brand 词根** | 把 `sofa` 当品牌；`sofa-v1-jepa` 是制品名，不是 brand |

域词 `ratchet` 全小写；仓目录按 N1 冠 `sofagent-` 前缀。

**新增仓的门槛**：先改公式（人裁），再改本表。**不得**先建仓、后补命名。

## 3. 版本口径

同一个版本号有三种写法，用错场合即不一致。

| 位置 | 写法 | 例 |
|---|---|---|
| 机器槽位 | 严格三段 | `1.0.0` / tag `v1.0.0` / `package.json` |
| 文档展示位 | 严格三段 | README badge · MD 版本头 · SKILL frontmatter |
| 叙述面 | 简化形 `V1`（**唯一允许的简写**） | release 标题、README 正文、对外沟通 |

- 判级：**X** = 破对外契约 / 纪元切换 / 仓角色变更；**Y** = 新增能力不破消费者；**Z** = 修复与内部改进。
- 两条纪律：**一版一事**；只预排 Y，不预排 Z。
- **版本轨道**：各仓首版为 `v1.0.0`，打 tag 时该仓「必」建类型须齐；安装链按固定 tag 名解析。

## 4. 命名检查

四条判据各给一条可跑命令，期望列写判绿的样子。

> **执行时点**：命令在仓根跑，路径用 `..`。块内 # 判据 N 注释分段对应上表 1–4；判据 2 需本机有 python3。

| # | 判据 | 期望 |
|---|---|---|
| 1 | 仓目录名与上表逐字一致 | 两侧都非空，且 diff 无输出；任一为空即判红（空对空的 diff 也返回 0） |
| 2 | scope 与所在仓一致 | scope **从 §1 表取，不按目录名硬推**：表里 `—` 则 name 不得带 `/`；表里 `@x/*` 则 name 须等于 `@x` 或以 `@x/` 开头；无 `package.json` 则输出 `<仓名> 无 package.json`；输出里须出现 `bad=0` |
| 3 | 无带 `v` 前缀的二段版本写法 | 0 命中（脚本退 0；退 1 有命中，退 2 工具失败）；node 启动失败（脚本缺失 / MODULE_NOT_FOUND）亦退 1，须看 stderr 区分；env 未设时 shell 展开拒绝退 127（非有命中）。裸二段与小数不可区分，本条不判，人工把关 |
| 4 | 仓名后缀都在公式内 | diff 无输出：输出恰为五个子仓名（豁免 `FAMILY.md`，`--exclude=FAMILY.md`，理由=N2 反例文本，批准人=项目所有者） |

```sh
ls -1 .. | grep '^sofagent' | sort
grep -oE '^\| `sofagent[a-z0-9-]*`' ../sofagent/FAMILY.md | tr -d '`| ' | sort
diff <(ls -1 .. | grep '^sofagent' | sort) \
     <(grep -oE '^\| `sofagent[a-z0-9-]*`' ../sofagent/FAMILY.md | tr -d '`| ' | sort)
# 判据 2：scope 与所在仓一致
bad=0
# scope 期望值来自 §1 表（列 4）；表里 — 表示不要求 scope，不得按目录名硬推
scope_of() { awk -F'|' -v r="$1" '$2 ~ "^ *`?" r "`? *$" {gsub(/^[ \t]+|[ \t]+$/,"",$4); gsub(/`/,"",$4); print $4}' ../sofagent/FAMILY.md; }
for d in ../sofagent ../sofagent-*; do
  repo=$(basename "$d"); f="$d/package.json"; want=$(scope_of "$repo")
  [ -z "$want" ] && { echo "$repo 不在 §1 表内"; bad=$((bad+1)); continue; }
  [ -f "$f" ] || { echo "$repo 无 package.json"; continue; }
  name=$(python3 -c "import json,sys;print(json.load(open(sys.argv[1])).get('name',''))" "$f")
  if [ "$want" = "—" ]; then
    case "$name" in */*) echo "$name 不该带 scope"; bad=$((bad+1)) ;; *) echo "$name OK（无 scope）" ;; esac
  else
    pfx=${want%\/*}
    case "$name" in "$pfx"|"$pfx"/*) echo "$name OK" ;; *) echo "$name 期望 $pfx/*"; bad=$((bad+1)) ;; esac
  fi
done
echo "bad=$bad"
# 判据 3：无带 v 前缀的二段版本写法
node "${SOFAGENT_STANDARD_DIR:?set SOFAGENT_STANDARD_DIR}/check-version-prefix.mjs" --exclude=FAMILY.md ../sofagent*
# 判据 4：仓名后缀都在公式内
diff <(grep -rhoE 'sofagent-[a-z0-9]+' --include='*.md' --exclude=FAMILY.md --exclude-dir=.workbuddy ../sofagent* | sort -u) \
     <(printf '%s\n' sofagent-fdeing sofagent-seal sofagent-ratchet sofagent-s1a sofagent-s1m | sort)
```

判据 3 的 `check-version-prefix.mjs` 仓内不提供、执行方自备；`SOFAGENT_STANDARD_DIR` 指向该脚本所在标准件目录，
未设时脚本里的 `${...:?}` fail-closed 非零退出（即拒）。
判据 1/3/4 会扫 `../` 邻仓路径（按 §1 平铺布局执行，单仓 clone 或邻仓在途改动会影响判据结果）。

判据 1 先打两侧清单，再 diff：空对空的 diff 也返回 0，所以要看输出非空。判据 3 由
`check-version-prefix.mjs`（位于 `SOFAGENT_STANDARD_DIR`）执行，只抓带 `v`/`V` 前缀的二段串；裸二段与小数（如 `0.8`）不可区分，故不判。
豁免：① 内嵌标识符（如 `deepseek-v4.1-flash`）；② 大写标识符段续接（如 `v1.0-AST-03`）；③ 三段版本 `v1.0.0`；尾随 `-` 小写后缀（如 `v1.0-final`）不豁免。
`node_modules` / `.git` / `archive` / `dist` 等环境目录已在扫描面排除；裸二段与小数不可区分，本条不判，人工把关。

豁免 W1（2026-11-14）：文件 `FAMILY.md` §4 判据 3 与 4；匹配式 `.workbuddy/`；理由：私有台账不承诺对外命名；批准人：项目所有者；失效：该目录纳入扫描面时删本条。

豁免 W3（2026-12-10）：`FAMILY.md` §4 判据3，文件级豁免 `FAMILY.md`；理由：判据3 规则示例文本（`v1.0-final`）系文档说明，非真实版本前缀违例；
批准人：项目所有者（1210 残留清零授权，与判据4 N2 反例文本豁免同构）；失效：FAMILY.md 不再含判据3 规则示例时删本条。

## 5. 变更

七条变更规则，覆盖触发、审批、复核与同批改动。

1. 触发更新的四类事件：增删仓 · 仓角色变 · scope 或制品名变 · 版本轨道变。
2. 改公式 = 改产品定义，须人裁，记入该版 `changelog` 并判 `X`；本表随之同步。
3. 每次改动必须跑 §4 四条判据，全绿才算改完。
4. 改动记入该版 `changelog`；本表不写当前发布版本号（§1 版本轨道起点列除外），当前发布版本在 changelog 里。
5. 「人裁」= 项目所有者；未指定时即本仓维护者。
6. 本表不得写随规模变化的数字；§1 表本身就是清单。
7. 改本表须同批改引用本表的文档：两版 `README`（§2 上手路径 · §3 家族位 · §4 延伸指针）· `AGENTS.md`（§1 入口链 · §3 硬线 3 · §4 落点）·
   各仓 `AGENTS.md` 自述的文档规范 · `../sofagent-fdeing/` 的三份根文件。
