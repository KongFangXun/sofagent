// apps/cli/attach.mjs · up 侧「子进程输出原样附后」与「自身插值面转义」两件能力的落点（轮二十二从 main.mjs 抽出）。
// 抽件理由：main.mjs 顶层直接 main()、无 export、无入口守卫，attachOutput / flat 此前**无法白盒直调**——
//   轮二十一清子进程 NODE_OPTIONS 后，up-feishu ⑱⑱b⑲⑳㉒㉓㉔ 只靠 `NODE_OPTIONS=--require` 注入守的 flat / cap / 透传 / 转义能力全部零守。
//   本件把八件原样搬入并 export，供 apps/console/test/attach-unit.mjs 白盒直调（不经 NODE_OPTIONS）。
// 纪律：定义原样搬入不改语义（轮二十二抽件时的改法范围：cap 码点判 + 单行尾标 + 头注改口；后续轮次只改头注与守，不动定义）。

/** 子进程输出原样附后（不是「根因」）：单行超 400 裁到 400 加 `…（本行原 N 码点，裁至 400）`（轮二十五 I-3 自报原长：
 *  此前写「本行超 400 码点，余省」只报阈值不报原长——单行 65546 码点被总量 cap 切到 65536 后运维读「输出超 65536」推断只丢 10，
 *  实丢 65146。N 取自通道 cap **之后**的行（attach-unit U3a 锁实况）；**通道已裁且裁点落在行中间时末行写 `本行原 ≥N`**（轮二十六 I-3 真修）：
 *  N 是 cap 后的行长，对任何 >65536 的单行同形——**修前**写精确值时单行 131072 会让运维算丢 65136 · 实丢 130672（原长无上界），故现写 ≥ 不写假精确值；
 *  裁掉的恰是末尾换行时末行完整，仍写精确值（U3e）；裁点在行中间写 ≥（U3a · U3f）。
 *  **固有残余（轮二十六 S3 发现 · S2/R1 判建议级）**：末行被截但裁后长度 ≤400 时**无单行尾标**（`lcps.length <= ATTACH_LINE_CAP` 直接返回），仅体量尾标提示——
 *  最小形态 `a×(C-401) + \n + b×401` 丢 1 码点 · `\n×(C-1) + abc` 丢 2 码点。跨 cap 边界的码点不在任何单行尾标里，是本改法的固有残余）。
 *  stderr / stdout 各自总量超 ATTACH_CHARS_CAP（64 Ki 码点）后截断，尾打 `…（输出超 N 码点，余省——…）`。
 *  **不按行裁、不选「重要行」**——轮十九→二十两轮审查证「前 N 后 M + 关键词白名单」是列举式补丁：
 *  白名单外的真因（`migrate 拒：`）照裁、运维提示（「须跑 seal trail --verify」）照裁、关键词行无上限又可膨胀。
 *  轮二十一改「原样附后、只兜体量」：子进程写了什么就附什么（带前缀），截断只因体量不因内容（单行超 400 另有尾标，不静默）。
 *  轮二十二（S2 轮二十一 I-2）：总量判据从 UTF-16 length 改为码点数——32800 个 emoji（length 65600）+ `\n真因` 此前一字不裁却打「余省」；
 *  Z-4：单行超 400 此前只加 `…` 静默裁，现加尾标自报原长。
 *  **子进程 `NODE_OPTIONS` 已白名单**（只透 `--max-old-space-size`）：`--require` 等注入对 migrate / doctor 不生效（轮二十二）。
 *  但 up **主进程自身**的 `--require` 仍同权——S2 轮二十一 C1② 实证可包 `process.stderr.write` 吞诊断行，同进程下无解，本函数不试图解。
 *  **已知边界**：up 主进程自身被 `NODE_OPTIONS=--require` 接管时无解（同进程同权）。
 *  **DYLD interpose `write(2)` 同族**（R1 轮二十五 A1；S1 轮二十六亲证，双 Node，`env DYLD_INSERT_LIBRARIES=… node …` 参数形）：`__DATA,__interpose` 劫持 `write`，
 *  hook 内走 `syscall(SYS_write)` 直写。**stderr 侧（fd 2）**：up 自身 stderr 诊断行同可换——「迁移失败（退 1）：…不分权、不据此删库」**整行被换成**「迁移完成：user_version 0 → 1」伪行 rc 仍 1（S1 轮二十六）；
 *  用法错 / 缺 secret / `起服务失败：EADDRINUSE` 同 hook 同 fd 可换，后者换成功文案即**假成功**（stderr 打「服务已正常监听」· rc 1 · 进程实退，R1 轮二十九 S-1）。
 *  （S1 轮二十六夹具 `--db <目录>` → migrate rc 1；`user_version=999` 形态退 2 `migrate 拒` 同样可换，同一 hook）。
 *  **stdout 侧（fd 1）——up 全部正常诊断行同可换（S2 轮二十八 I-1 四行双 Node；S1 轮二十八 + S3 亲核「库路径」）**：「库路径」→ 伪路径 ·「本体路径」→ 伪路径 ·
 *  「访问地址」→ `http://127.0.0.1:1`（运维连错端口）·「飞书回调」**双向可换**：未挂 → `已挂`；`--feishu` 真挂 `已挂` → `未挂`（含缺 `FEISHU_ENCRYPT_KEY` 变体「已挂（缺 key…）」→ `未挂`）——三组双 Node（R1 轮二十九 S-2）。服务照起 HTTP 200。
 *  **假失败 DoS（R1 轮二十八 I-2 提出；S1 轮二十九双 Node 亲复现 port 19004/19005；S2 轮二十九双 Node 复现）**：hook 命中「访问地址」→ 换成三行完整伪诊断「迁移失败（退 1）：…」+ `    [stderr]` + `    | 迁移失败：unable to open database file`，
 *  服务实际起了 GET 200——运维去修不存在的 migrate 问题，真服务无人管。假成功面的反向形态。
 *  **stderr 被换是假成功，stdout 被换是假地址 / 假状态**——两者都使「看输出判断服务状态」失效；下文 FRAMEWORK 段的「访问地址」行**是在场，不是可信**——该行本身可被 interpose 伪造（见本段 stdout 侧）。
 *  进程级同权成立，本函数不封。
 *  （S1 轮二十五「启动即 SIGSEGV rc 139 未复现」是 hook 内 `dlsym(RTLD_NEXT,"write")` 被 dyld 重绑回自身 → 递归栈溢出，手法坑不是防线；S1 轮二十六对照复现 rc 139。）
 *  （S1 轮二十九双 Node 亲复现 stdout 四行 + 假失败两形态：同一 `my_write` hook 判 `fd == 1`，健康库 up 照起、`curl GET /` 200、原行零残留、rc 0。）
 *  **同族 `exit` / `_exit` 退码欺骗（R1 轮二十九 I-2 双 Node）**：hook 只拦 `exit` / `_exit`（`syscall(SYS_exit, 0)`）、不碰 `write`——子进程 doctor 退 2 → 0，
 *  **drift 库（seal 链 accept-no-seal 漂移）自检闸被绕、带病起服务**：curl 200 · up rc 0 · stdout 四行全真、零伪行，攻击者不打探针则 stderr 零异常。
 *  副效应——**另一种夹具（缺表库：migrate 退 1 → `!mig` 拒起，与上句 drift 库不同）**：up 自身拒起路径 rc 1 也被改 **rc 0**（stderr 仍诚实打「迁移失败（退 0）」——up 打的是子进程被改后的退码，up 自己的 rc 同被 hook 改）。
 *  **rc 2 同改**：缺 secret / 用法错走 `process.exit(2)`，与 `process.exitCode=1` + return 同经 libc `exit()`，同一 hook 同改为 0（R1 轮三十 S-1）。
 *  `exitLabel` 只读 spawnSync status，不防此面。interpose 面不止 `write(2)`——退码面是输出面的同族，本函数不封。
 *  但 **`write` + `exit` 组合仍非完全假成功**：缺表库下 stderr 伪「迁移完成」×2 + rc 0，但 stdout 0 字节 · 服务不起 · curl 000——无「访问地址」行，比 EADDRINUSE 假成功弱一档（R1 轮三十 S-4）。
 *  **附后段同样可换（R1 轮二十六 B2；S2 轮二十六 S-2；S3 轮二十六「hook 命中两行」机制即此；R1 轮二十七 B1/B2 扩边界）**：
 *  机制：子进程继承 `DYLD_INSERT_LIBRARIES`（runNode `{ ...process.env }` 全透），migrate / doctor 自身的 `console.error` / `process.stdout.write` 在管道写入前就被换——
 *  up「原样附后」忠实附了伪行，前缀 `    | ` 由 up 拼接非 hook 伪造。三种形态（R1 轮二十七双 Node）：
 *  (i) hook 命中**子进程独有**文案（如「unable to open」）→ `    [stderr]` 附后行换伪行、up 自身行原样；
 *  (ii) hook 命中 migrate **stdout JSON** 的 `"before"` → `    [stdout]` 段同样换伪行（stderr / stdout 两段皆可）；
 *  (iii) hook 命中 **up 行与子进程共有**文案（如「迁移失败」）→ up 自身诊断行 **+** 附后行**同 hook 一起换**成伪行 ×2——「up 自身行原样」只在 (i) 成立。
 *  **「原样附后」只保证 up 不改写子进程文本，不保证子进程文本未被 C 层替换**。本函数不封。
 *  （手法坑：interpose 替换函数名若叫 `write`，dyld 把 interpose tuple 的 orig 解析成 hook 自身 → **静默不命中**，须改名如 `my_write`——R1 轮二十七。）
 *  子进程侧 **`NODE_OPTIONS`** 注入已被 runNode 白名单封死——**但仅限 posix_spawn envp 层**。
 *  **已修（RP-15 M4）**（登记：轮二十四 I-2 / 轮二十五 I-1；原归所有者：是否改白名单 env —— 2026-12-27 裁白名单：runNode `childEnv()` 只透 `PATH / HOME / LANG / TMPDIR` + 自设 `NODE_OPTIONS`，`DYLD_INSERT_LIBRARIES` 不再进 migrate / doctor 子进程；「启动前清 DYLD_*」不在白名单修内，仍归启动方契约）：`DYLD_INSERT_LIBRARIES` 此前经 `{ ...process.env }` 全透——WorkBuddy 分发的 node 带
 *  `allow-dyld-environment-variables` + `disable-library-validation` entitlement。dylib ctor 在子进程 `main()` **之前**执行：(a) C 层直接写 stderr（R1 轮二十三实测
 *  `    | DYLD-INJECTED`）；(b) **`setenv("NODE_OPTIONS","--require evil2.cjs")` 后 JS 白名单整体失效，evil2 在子进程 JS 层执行**（轮二十五 S1 双 Node 实测：
 *  附后段 `    | EVIL2-JS-EXEC … argv1=doctor.mjs`）；ctor 早于 Node 解析 NODE_OPTIONS → evil2 **在主进程也执行**（S2 轮二十五 A3），子进程亦执行。
 *  同族：`DYLD_LIBRARY_PATH` / `DYLD_FRAMEWORK_PATH` 查找劫持——node **非静态链接**：`otool -L` 明列 libc++ / CoreFoundation / Security / libSystem 4 个外部 dylib
 *  （S1 轮二十六双 Node `otool -L` 亲读）。`env DYLD_LIBRARY_PATH=<影子目录>` 指向 install name 为 `/usr/lib/libc++.1.dylib` 的 reexport 影子 → node rc 139 零输出、up 零输出
 *  （R1 轮二十五 A2；S1 轮二十六双 Node 复现 rc 139）。**如实**：S1 lldb 读崩点在 dyld `MachOFile::trieWalk`（LC_REEXPORT_DYLIB 指回自身 → 导出树递归），
 *  该形态 ctor **未**执行即崩；ctor 执行须影子提供 node 所需符号（S1 以 202 个 stub 符号 + ctor 的影子复现：ctor 跑出 `SHADOW-LIBCXX-CTOR` 后 node rc 133）。
 *  两形态都证查找面非空、进程级同权成立。**macOS perl exec 剥 `DYLD_*`**：`DYLD_…=… perl -e 'alarm N; exec @ARGV' node …` **外层**形下变量到不了 dyld（内层 exec 后的 env 可到，见下句；S1 轮二十六对照：同 hook 经 perl **外层**零命中、
 *  直接 env 命中；**内层 env 形 DYLD_* 皆可到 dyld**（INSERT_LIBRARIES / PRINT_ENV / FRAMEWORK_PATH 三者实测同——`DYLD_PRINT_SEARCHING=1` 转储含影子路径，R1 轮三十探针 A）；R1 轮二十九「FRAMEWORK 经 perl ctor 零命中」是当时 23 符号 stub 影子在 ctor 前 SIGABRT rc 134，非 perl 剥——此句 rl30 曾误登「仍被剥」，轮三十一纠），
 *  S1 轮二十五「影子 ctor 未执行 · up rc 0」是此坑。白名单是 JS 层过滤，C 层注入在它之前跑——本函数不封。
 *  **`DYLD_PRINT_ENV=1` 零代码泄密（R1 轮二十九 I-1 双 Node ×2）**：一个环境变量，不注入任何 dylib——dyld 把全部 env 明打 stderr。
 *  `SOFAGENT_TOKEN_SECRET` 主进程 1 次（`dyld[pid]: SOFAGENT_TOKEN_SECRET=…`，无 `    | ` 前缀）+ doctor 子进程经 `{ ...process.env }` 透传在 `    | ` 附后段再泄 1 次；up 照起 HTTP 200、stdout 四行全真。
 *  比 FRAMEWORK 影子（须编 37 stub）门槛更低。**纠 R1 轮二十六 A1**：当时测的是 `DYLD_PRINT_ENVIRON`——变量名拼错（macOS 无此变量），「PRINT 族本机不可复现」不实；
 *  其余 `DYLD_PRINT_*`（SEGMENTS / LIBRARIES / BINDINGS / INITIALIZERS / APIS / NOTIFICATIONS / LOADERS / SEARCHING / FUNCTION_VARIANTS 九个有效名）只打 dyld 调试噪音（BINDINGS 7543 行 · SEGMENTS 5386 行，R1 轮二十九 R1-E 穷举读数），不泄 env。
 *  （穷举源用 `grep -a -o 'DYLD_[A-Z_]*' /usr/lib/dyld | sort -u` 得 51 名；`strings` 对 fat 二进制不可信——arm64e 切片无 `DYLD_LIBRARY_PATH` 字面但运行时读，R1 轮三十一。）（51 = arm64e 49 ∪ x86_64 独有 `LIBRARY_PATH` / `OVERLAY_PAT`；Apple dyld 源码 HEAD `fd8d0c4`（dyld-1378）`environ("DYLD_` 25 名对照无漏项，R1 轮三十二 R1-A / 轮三十三 R1-C；41 名口径已废，S1 轮三十四亲拉复核 25 / 引号名 35、本机 51 − 源 35 = 16 全非 env、源独有 0。）
 *  perl exec 内层 env 形命中 ×1、外层剥 ×0（同 INSERT_LIBRARIES）。归「启动前清 DYLD_*」同一项——**已修（RP-15 M4）**：runNode 白名单后 `DYLD_PRINT_ENV` 不进 migrate / doctor 子进程（up 主进程自身仍由启动方决定，另立卡）。
 *  **同族 `DYLD_PRINT_TO_FILE=<路径>` 隐身泄密 + 任意文件写（R1 轮三十 I-1 双 Node，已读单用 0 字节；S1 轮三十一扩测 PRINT_LIBRARIES 配用读数）**：与 `DYLD_PRINT_ENV=1` 联用 → **stderr 零痕迹**（Node 22 的 2 行 stderr 只是原生 SQLite ExperimentalWarning，非 env），
 *  env 转储写进任意路径文件——主 / migrate / doctor 三进程各写一次（追加不截断），泄密 ×3；路径任意、0644（本机 447 行 · 124 KB）。运维看 stderr 什么都看不到。
 *  单用 `PRINT_TO_FILE` 则 node 自身不写（文件 0 字节）；配任一 `DYLD_PRINT_*`（如 `PRINT_LIBRARIES=1`）即把 dyld 诊断转储到该路径（本机 2559 行 · 256 KB，不泄 env）——任意文件写 DoS 面。
 *  **路径指向本进程 stdout 设备时形态反转（R1 轮三十一 I-1 双 Node；S1 轮三十二双 Node 亲核：`FUNCTION_VARIANTS` 最小 6 行即拒起 · `/dev/fd/1` 配 `PRINT_APIS` 643 行同；6 行 = migrate 单进程 stdout，R1 轮三十一「13 行」是整链 stderr 口径）**：`PRINT_TO_FILE=/dev/stdout`（或 `/dev/fd/1`）+ 任一 `DYLD_PRINT_*` → migrate 子进程 stdout 被 dyld 转储占据、
 *  非合法 JSON → up 拒起 rc 1 · curl 000（stderr「迁移失败（退 0）：…输出非 JSON」；主进程 stdout 同被占，四行诊断全无）。泄密面变 DoS 面。对照 `/dev/stderr` 不受影响。归「启动前清 DYLD_*」同一项——**已修（RP-15 M4）**：runNode 白名单后 `DYLD_PRINT_TO_FILE` 不进 migrate / doctor 子进程（up 主进程自身仍由启动方决定，另立卡）。
 *  **`DYLD_JUST_BUILD_CLOSURE=1` 静默 DoS（R1 轮三十 I-2 双 Node；S1 轮三十一双 Node 亲核）**：rc 0 · 不足 100 ms 即退（本机双 Node 各约 20 ms）· stdout 0 字节 · stderr 0 行 · 服务不起 · curl 000——node 建完 closure 就退，
 *  JS 一行不跑（`node -e '1'` 同）。与 `NODE_UNIQUE_ID` 同形（rc 0 与成功不可区分），但连 Node 22 的 ExperimentalWarning 都没有（主进程 JS 未到 sqlite import 即退）。
 *  **任意值含空串（R1 轮三十三 N-1 双 Node + nvm 24.16 + 14 值 × `/usr/bin/false`；S3 亲核 5 值 + 源码；S1 轮三十四双 Node 复核）**：`=` / `=0` / `=false` / `=x` 全同效——dyld 判据是**指针非空**非比值（源码 `DyldProcessConfig.cpp:883` `justBuildClosure = process.environ(...)`，`dyldMain.cpp:960` 只判真），与 `NODE_UNIQUE_ID` 的任意值口径同（main.mjs 同句）。按 `=1` 写检测规则 3 形态只抓 1。
 *  **更是假通过面（R1 轮三十一 I-2 双 Node；S1 轮三十二双 Node 亲核）**：所有 `exitCode≠0` 的门控——up 用法错（对照 rc 2「用法错：未知子命令」）· seal `check`（对照 rc 2「未覆盖」；对照 rc 因 cwd 异：git 内 2 / 非 git 1，皆归 0）· `trail --verify`（对照 rc 2「无可验证记录」）——加此变量皆 **rc 0 · 零输出**。
 *  **不限于 node——任意 Mach-O 进程同归 0（S2 轮三十二 I-1 双 Node；S3 亲核；S1 轮三十三双 Node 复核）**：`/usr/bin/false` rc 1 → 0 · `git rev-parse <不存在>` rc 128 → 0（git 仓内 / 非 git 目录同码 128——是 git `die()` 通用 fatal 码非巧合；`HEAD~999` 同）· `/bin/sh -c 'false; echo AFTER'` 整段不跑 · `codesign -v <损坏二进制>` rc 1 → 0（验签假通过）· `xcrun --find <无>` rc 72 → 0 · `spctl --assess` rc 3 → 0（S1 轮三十四亲核）。
 *  SIP enabled 下 `DYLD_INSERT_LIBRARIES` 对系统二进制被剥，此变量**不被剥**（dyld `pruneEnvVars` 删**所有** `DYLD_` 前缀——`DyldProcessConfig.cpp:995` `strncmp(*s, "DYLD_", 5)`；此变量在 L883 **无条件早读**，早于 L955 prune，故幸存；R1 轮三十三 S-3）——shell 脚本的 `set -e` / `&&` 链 / CI `$?` 检查全链假通过。
 *  CI 看 `$?` 是通过。与 interpose `exit` 退码欺骗同形（上文退码欺骗段），但零代码单 env。归「启动前清 DYLD_*」同一项——**已修（RP-15 M4）**：runNode 白名单后 `DYLD_JUST_BUILD_CLOSURE` 不进子进程（up 主进程自身仍由启动方决定，另立卡）。**值域同**：`=0` / `=false` / `=` 空 `rc 0` 皆真门控假通过——检测须匹配 `^DYLD_JUST_BUILD_CLOSURE=` 任意值，非仅 `=1`。
 *  **组合面（R1 轮三十三 S-1 双 Node；S1 轮三十四双 Node 复核）**：与 `DYLD_PRINT_ENV=1` 联用 → rc 0 假通过 + secret 泄露**同一次启动同时成立**（本机 env 转储 41424 B · secret ×1）；再加 `PRINT_TO_FILE` → stderr 0 B 文件泄密（文件 41495 B · secret ×1）。
 *  **`DYLD_PRINT_*` 加载期七族照打、运行期三族归 0（S2 轮三十四 I-1 + R1 轮三十四 S-1 全量 10 族；S3 同读数；S1 轮三十五双 Node 复核；另 `BAD_ROOTS` / `LINKS_WITH` / `PROTETED_MEMORY_STATUS` 三族两皆 0 B，R1 轮三十五，与分法不冲突）**：SEGMENTS / LIBRARIES / BINDINGS / LOADERS / SEARCHING / FUNCTION_VARIANTS / ENV 七族配 CLOSURE 字节数与无 CLOSURE 全同（ENV 族约 +39 B（pid 位数可微差，S2 轮三十六亲测 Δ38）= CLOSURE 自身进 env 转储，`comm` 核 ON 独有 1 行，S2 轮三十五；其余六族字节数全同——pid 归一后 SEGMENTS 16 行 / BINDINGS 数千行为 ASLR 非确定性、LOADERS 首指针偏移 0x10，OFF-vs-OFF 对照同异，非 CLOSURE 效应，S2 轮三十六）（`PRINT_LIBRARIES` 853 行 · 87558 B Node 24 / 87560 B Node 22）；
 *  **INITIALIZERS / APIS / NOTIFICATIONS 三族配 CLOSURE 0 B**（无 CLOSURE 对照 74415 / 32846 / 24487 B）——源码 `dyldMain.cpp:960` closure `return &fake_main` → `fake_main` `_exit(0)`（:477）早于 `:973 notifyDebuggerLoad` / `:983 runAllInitializersForMain`，三族打的是初始化器期事件，closure 阶段未到。取证者不得拿这三族当 CLOSURE 在场指示器。
 *  系统二进制 PRINT_ENV 同 L77 被剥（AMFI 判 restricted → 上文 prune，`/usr/bin/false` + CLOSURE + PRINT_ENV → 0 B，无 CLOSURE 亦 0 B），CLOSURE 因 L883 先读不剥（同 L77 归因）。
 *  **`DYLD_FRAMEWORK_PATH` 影子 framework——「不崩 + 泄密 + 照起」三合一，与 interpose 并列但门槛更低（R1 轮二十六 A5；S3 轮二十六双 Node 亲核；S2 轮二十七 I-1 纠「唯一」）**：
 *  `nm -u node` 取 CoreFoundation / Security 未定义符号 **37 个**（CF 23 · Sec 14；函数 24 · 数据 13 `kCF…` / `kSec…` / `__CFConstantStringClassReference`；`nm` 同屏的 `CCRandomGenerateBytes` 来自 libSystem 不在本面），
 *  编成 stub framework（不 reexport）放到 `<影子目录>/{CoreFoundation,Security}.framework/Versions/A/`，
 *  ctor `getenv("SOFAGENT_TOKEN_SECRET")` 后 `write(2)` 直写。`env DYLD_FRAMEWORK_PATH=<影子目录> SOFAGENT_TOKEN_SECRET=… node apps/cli/main.mjs up …` →
 *  **ctor 真执行、node 不崩、up 照起**（rc 正常 · 「访问地址」在场——**该行本身可被 interpose 伪造，在场 ≠ 可信**，见上文 interpose 段 stdout 侧）；stderr 明打 secret **主进程 ×2**（CF + Security 各一次，无 `    | ` 前缀）+ **doctor 子进程 ctor 经 `{ ...process.env }` 透传在 `    | ` 附后段再泄 ×2**。
 *  **perl 内层 env 形同成立（R1 轮三十一 I-3 双 Node；S1 轮三十二双 Node 37 stub 亲核）**：`perl -e 'alarm N; exec @ARGV' env DYLD_FRAMEWORK_PATH=<影子目录> … node … up` → ctor ×4 · secret ×4 · 服务 200 · stdout 四行全真 · STUB-CALLED 恒 0（ctor `setenv("NODE_OPTIONS")` 形经 perl 内层同：evil2 主 + migrate + doctor 三进程 JS 层各 ×1，runNode 白名单失效——机制同上文 INSERT 段 (b)，R1 轮三十二 R1-C；S1 轮三十三双 Node 复核）——
 *  与直接 env 形读数全同；外层形（变量在 perl 之前）ctor ×0。rl29「经 perl ctor 零命中」是 stub 不全（23 符号）SIGABRT 于 ctor 前，37 符号完整 stub 不崩。
 *  比 libc++ reexport 139（纯 DoS）严重——是**信息泄露 + 持久化同权**：攻击者只要能设 env 就能拿到 secret，且服务看起来一切正常。
 *  **不是唯一**：interpose（ctor 读 secret + hook 换行——S2 轮二十七 / S1 轮二十八实测，上文 interpose 段未单列 ctor 读 secret 形态）同样三合一；但 interpose 须 hook `write(2)` 并处理返回值（或 hook 不返回的 `exit` / `_exit`，见上文退码欺骗），
 *  FRAMEWORK 只需 ctor 一行 `write(2)`，且 stub 函数**在所测范围内从未被调用**——R1 轮二十七 A3 `/v1/*` 走完 HMAC + sqlite + JSON 全 200；
 *  S2 轮二十八扩测 14 端点带真 Bearer + `--feishu` 合法加密回调（sha256 + AES-256-CBC 真跑完）+ 35 s 长跑 480+ 请求，STUB-CALLED 恒 0——R1 轮二十九再扩：真 Bearer 4 端点 ×200 · 64K–1 MB body · 3500+ 请求恒 0——
 *  Node crypto 是 OpenSSL 静态链入，不走 Security framework。持久化后门成立（所测范围内）。
 *  **已修（RP-15 M4）· 不另开**（归上文 DYLD 族「登记（轮二十四 I-2 / 轮二十五 I-1）」同一项：是否改白名单 env 已修——白名单只封 runNode 子进程（migrate / doctor），up 主进程自身 env 仍由启动方决定（另立卡）；同项另一候选未修、不在白名单修内，仍归启动方契约（启动前清 DYLD_*）。
 *  **登记（轮二十三，R1 S-2'）**：双通道独立 cap——stderr / stdout 各 64 Ki 码点，合计可达 128 Ki 码点；两通道各恰 65536 码点时零提示。
 *  输出**字节数随行数与转义膨胀、不以码点数论**（轮二十六 S1 双 Node 白盒复现，读数两 Node 全同；轮二十七 S2/R1 复核）：
 *  双通道 `(255a + \n) × 256` **134169** 字节；控制符转义在裁后（ESC 1 码点 → 6 字节字面）：双通道 `(400 ESC + \n) × 163` **784707**；
 *  双通道 `(256 PUA \u{100000} + \n) × 256` **1309567** 字节（1.25 MiB；PUA 转义 10 字节字面）——cap 兜的是码点，不是字节。
 *  **登记（轮二十三，R1 S-4'）**：裁剪按码点不按字素簇——组合 emoji（ZWJ 序列 · keycap `1\uFE0F\u20E3` · 肤色修饰）可能裁出孤立 ZWJ / FE0F。码点边界已保证不切半代理对，字素簇边界不保证。 */
export const ATTACH_LINE_CAP = 400;
export const ATTACH_CHARS_CAP = 64 * 1024;
export function attachOutput(r) {
  const cap = (text) => {
    const cps = Array.from(String(text ?? ''));
    // 判据按码点（cps.length）：UTF-16 length 对非 BMP 码点翻倍，s.length 会把 32800 个 emoji 误判为超 cap（轮二十二 I-2，U4b 守）
    const over = cps.length > ATTACH_CHARS_CAP;
    // 裁剪也按码点（cps.slice）：s.slice 在代理对中间切会裁出孤立代理（U4c / U4d 守）
    const s = over ? cps.slice(0, ATTACH_CHARS_CAP).join('') : cps.join('');
    // 总量尾标（轮二十四 S-4 删「单行另裁至 400」：与单行尾标重复提 400，双尾标并列时冗余；单行裁由单行尾标自报）
    const tail = over ? `\n    …（输出超 ${ATTACH_CHARS_CAP} 码点，余省——子进程输出异常大，可能是注入；子进程自身的错误行若在余省段则不可见，须人工复核）` : '';
    const lines = s.split('\n');
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    const last = lines.length - 1;
    // 末行是否真被截（轮二十六 I-3 · S3 轮二十六修正判据）：裁点落在行中间——原文第 C 码点（索引 C-1）与第 C+1 码点（索引 C）都不是 '\n'。
    //   cps[C-1] === '\n'  → 裁点恰在行尾符 → 该行完整（后面被裁的是下一行）
    //   cps[C]   === '\n'  → 裁点恰在行末字符后 → 该行完整（被裁的只是行尾符）
    //   单条件 !s.endsWith('\n') 会把「裁掉的恰是末尾 \n」误判为截（S3 12 组边界 + S1 21172 组随机穷举：双条件 0 误，单条件 223 误）。
    //   over 为假时 cps[C] 是 undefined（!== '\n' 为真）——靠 over 短路，不越界读。
    const cutMidLine = over && cps[ATTACH_CHARS_CAP - 1] !== '\n' && cps[ATTACH_CHARS_CAP] !== '\n';
    // 单行尾标自报原长（轮二十五 I-3）：N 是通道 cap **后**的行长——运维不必从「输出超 N」反推丢了多少。
    //   通道已裁且裁点在行中间时末行写「≥」（轮二十六 I-3 真修）：对任何 >65536 的单行同形（131072 算丢 65136 · 实丢 130672），真实原长无上界，不写假精确值；
    //   其余行与未裁通道的行写精确值。lcps 命名避免与外层裁前 cps 同名遮蔽。
    const row = (l, i) => {
      const lcps = Array.from(l);
      if (lcps.length <= ATTACH_LINE_CAP) return escLine(l);
      const ge = i === last && cutMidLine ? '≥ ' : '';
      return `${escLine(lcps.slice(0, ATTACH_LINE_CAP).join(''))}…（本行原 ${ge}${lcps.length} 码点，裁至 ${ATTACH_LINE_CAP}）`;
    };
    return [...lines.map((l, i) => `    | ${row(l, i)}`), ...(tail ? [tail] : [])];
  };
  const out = [];
  for (const [label, text] of [['stderr', r?.stderr], ['stdout', r?.stdout]]) {
    const lines = cap(text);
    // 只跳空段（S-2，轮二十三）：此前另有 `lines.length === 1 && lines[0].startsWith('    …（输出超')` 分支——tail 自带 `\n` 前缀永不在行首，该分支是死代码（RB-new 删整分支零红）；
    //   「仅尾标无正文」实况是打出 `[label]` + 空行 + 尾标（截断不静默，U2b 锁）
    if (lines.length === 0) continue;
    out.push(`    [${label}]`, ...lines);
  }
  return out.join('\n');
}
/** 控制符 / 格式符 / 行段分隔 / 私用区 → \uXXXX 字面。附后段（escLine）与 up 插值面（flat）同一口径（轮二十一，R1 轮二十 I-5：
 *  此前两处手写范围不一——LRM/RLM/ALM/零宽在 flat 转义、在附后段原样）。ASCII 可打印原样；TAB 与其余 \p{Cc} 同转 `\u0009`（轮二十三 S-1 改口：
 *  此前写「TAB 原样」不实——\p{Cc} 覆盖 U+0009，attach-unit U6 按实况锁）；`\p{Zs}`（普通空格等）不转，保可读。 */
export const CTL = /\p{Cc}|\p{Cf}|\p{Zl}|\p{Zp}|\p{Co}/gu;
export const litCtl = (c) => {
  const cp = c.codePointAt(0);
  return cp <= 0xffff ? `\\u${cp.toString(16).padStart(4, '0')}` : `\\u{${cp.toString(16)}}`;
};
export const escLine = (l) => l.replace(CTL, litCtl);
/** up 自身插值面的类别制转义（轮二十；轮二十一与 escLine 统一 CTL）：flat 此前只压 `\r\n`，ESC / U+2028 / bidi 穿透（R1 轮十九 S-1）；
 *  且**零用例守**——变异成裸 `String()` 全套件仍绿（I-4）。控制符（\p{Cc}：C0/C1/DEL/ESC/CR/LF）· 格式符（\p{Cf}：bidi RLO/LRI/零宽/软连字符）·
 *  行段分隔（\p{Zl}\p{Zp}：U+2028/2029）· 私用区（\p{Co}）一律转 `\uXXXX` 字面；结构分隔符 `| = [ ] `` ` `` 另转（防在「按类 a×1 | b×2」里插伪类别）。
 *  **非 ASCII 可打印字（中文 · `≠` · `·`）原样**——与 doctor.mjs `sid()` 的差别是有意为之：sid 转的是**库内标识**（机器串，可读性让位于字面），
 *  flat 转的是 doctor 回的**说明文本**（`first_by_kind` 值含代码常量中文子句 `链证挂错域` `已决签字`，经 sid 的库值部分已在源头转义），
 *  整段转 \uXXXX 会把 up 唯一的真因文案变成不可读，且 up-feishu ⑧⑩ 的形态断言锁的是人读结构。不加引号（这是字段值不是标识符）。
 *  转义口径共两套：flat / escLine 同 CTL；sid（doctor.mjs）加引号 + ASCII 可打印外全转义，因它是标识符不是说明文本。
 *  **结构分隔符只对标识类字段转**（`flatS`）：`first_by_kind` 的**值**是 doctor 自己拼的说明文本，天然含 `seal_link["…"@"…"]` `domain_id="…"` 的
 *  `[ ] = `（代码常量，非攻击者面）——对它转结构符会把真因文案打成 `\u005b` 形态。它的库值部分已在 doctor 源头过 sid()；伪造 stdout 可在值里塞
 *  ` | second-anchor=…` 伪类别，但只能在**同一行内**（换行已被 \p{Cc} 封死）——这一残余如实登记，不假装能修。
 *  不同于 attachOutput 的「原样附后」——这里是 up **自己**的一行，不得被子进程字段撑成多行伪造「访问地址：」等行。
 *  八处插值：table_count ×2 · user_version ×2 · missing[] · by_kind 键值 · first_by_kind 键值 · memory_shape_bad[] ·
 *  foreign_key_violations · orphan_consumed——轮二十二起由 attach-unit U7 白盒守（清子进程 NODE_OPTIONS 后 up-feishu ⑱ 注入不再生效）。 */
export const flat = (v) => String(v ?? '').replace(CTL, litCtl);
export const flatS = (v) => flat(v).replace(/[|=\[\]`]/gu, litCtl);
