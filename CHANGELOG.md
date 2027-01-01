# 更新日志

## 0.6.0 — 2027-01-02

### 可读归属标签（用户视角）

- `wt_open` 记录用户可读归属：对话标题（`ctx.get('sessionTitle').get(session)`；子智能体沿 `parentSession` 上溯到所属顶层对话）、智能体名称（`ctx.get('subagents').namesOf(agent)`：主智能体 `lead`、子智能体名字/路径）、父子名称、子代理层级（`session.header.origin` / `delegationDepth`；直接子代理显示“子智能体”，更深显示“二级/三级…子智能体”，缺字段时用名称路径段数兜底）。标题缺失显示 `对话（未命名）`，列表/侧栏对仍存活的归属会话刷新标题。
- **同父多子代理序号**：同一父智能体下、当前拥有终端的子代理按父会话目录顺序显示 `子智能体 1/3 sib-a（父 lead）`、`子智能体 2/3 sib-c（父 lead）`、`子智能体 3/3 sib-b（父 lead）`（只有一个时不显示序号；同一子代理开多个终端只占一个序号；历史已结束、没有终端的子代理不参与计数）。`wt_list`、桥接 `list`、HTTP `/api/wt-term/list` 读取时异步刷新（800ms 缓存）。
- `describe` / `/api/wt-term/list` 新增 `ownerInfo`（`short`、`dialogueTitle`、`agentName`、`parentName`、`isSubagent`、`depth`、`levelLabel`、`siblingIndex`、`siblingCount`、`known`、`text`）；短 id 只作末尾兜底，用户终端显示 `用户终端（用户创建）`，老终端/无元数据显示 `Agent 终端 · #<short>`。
- 侧栏每个终端卡片新增“归属：……”一行；`dsh-term list` 与 `wt_list` 在每个终端下显示 `归属: ……`。
- 新增 `lib/owner-label.mjs` 与 `test/owner-label.test.mjs`；单测增至 43 项。
- 真机验证：主会话 `wt-owner-root` 显示 `对话「开发 DSH 与 Windows Terminal 互通插件」 · 主智能体 lead · #444d047d`；同时创建三个同级子代理 `sib-a` / `sib-b` / `sib-c` 各开终端后显示 `子智能体 1/3 sib-a（父 lead）`、`2/3 sib-c（父 lead）`、`3/3 sib-b（父 lead）`，均指向同一顶层对话。

## 0.5.1 — 2027-01-02

### 修复

- `wt_list` 的 `owner` 列误显示为 `-`：工具直接遍历原始 term，读取了不存在的 `t.owner`；改为从 `t.ownerId` 现算 `ownerShort()`。修复后父会话 `wt_list` 正确显示 `owner=444d047d`。
- 终端 PID 拿不到：DSH 0.4.0-rc.2 的 `spawnTerminal()` 句柄实测 `pid=0`，`inspectForeground()` 也返回 `processGroupId=0`，因此之前侧栏与 `wt_list` 显示 `pid null/unknown`。现在按顺序解析：`handle.pid` → `inspectForeground()` → Windows 进程表（查本 Host 进程下新出现且名称匹配所启动 shell 的子进程，已认领的 PID 不重复使用）。真机 `wt_open` 返回 `pid: 6072`，`wt_list` 显示 `pid=6072`，shell 内 `$PID=6072`，系统进程表中 6072 为 Host（17496）的子进程 `pwsh.exe`；终端退出/关闭时释放认领。

### 验证

- 两个独立子代理会话真机复测跨会话权限（`iso-probe-3`：openrouter 路由；`iso-probe-4`：deepseek-account 路由）：对父终端 `wt_send("echo CHILD-HIJACK")` / `wt_signal(SIGINT)` / `wt_close` 全部被拒（报错 `belongs to another Agent session (owner=444d047d)`）；`wt_read` / `wt_wait` 成功，屏幕未出现 `CHILD-HIJACK`；子代理自己 `wt_open` 的终端 `wt_send` 成功并可 `wt_close`。复测同时暴露了上面的 `wt_list` owner 显示 bug。

## 0.5.0 — 2027-01-02

P1：多 Agent 隔离与诊断护栏。

### 多 Agent 归属与隔离

- `wt_open` 把调用方 `exec.agent.id`（SessionId）记为终端 `ownerId`；`wt_list` / `dsh-term list` 显示归属（去掉 `session-` 前缀后前 8 位；用户终端为 `-`）。
- 仅创建终端的 Agent 会话可 `wt_send` / `wt_signal` / `wt_close`；其它 Agent 会话与用户终端只读（`wt_read` / `wt_wait` / `wt_list`），越权时给出明确错误。
- 用户终端（`origin=user`）对所有 Agent 只读且不可关闭；新增 `dsh-term close <id>` 与桥接 `close` 操作供用户/CLI 关闭任意终端。
- 旧终端或无身份调用方保持可写（兼容）；策略抽到 `lib/ownership.mjs` 并新增 `test/ownership.test.mjs`。

### 连接与诊断健壮性

- 端点文件改为写临时文件后原子替换 `endpoint.json`；清理时仅在令牌匹配时删除。
- 桥接单条消息上限 2MB（超限报错并断开）；单 socket 发送积压超过 4MB 断开慢客户端；`send`/`socket`/`handle` 错误不再静默，写入诊断环形缓冲（最近 200 条）。
- 新增桥接 `diagnostics` 操作与 Host 诊断事件；设置 `DSH_WT_DEBUG=1` 可把诊断事件 NDJSON 追加到 `~/.dsh/dsh-windows-terminal/debug.log`。
- CLI `connect()` 处理连接错误与后续 socket error，给出“端点可能过期 / 用 doctor 诊断”的明确信息；顶层命令失败打印简洁错误而非堆栈。
- 新增 `dsh-term doctor`：检查 Node 版本、平台、端点文件、桥接握手、Host 信息与最近诊断事件、WT 配置状态；有基础连接问题时退出码 1。
- TUI 窗口 resize 加 150ms 防抖，避免拖动窗口时连续重发 attach。

### 兼容与测试

- `package.json` 增加 `engines.dsh: "^0.4.0-rc.2"`；Host 启动时检查 `ctx.subprocess.spawnTerminal` 是否存在并给出明确错误。
- 新增 `.github/workflows/test.yml`：`windows-latest` 上 Node 18/22 跑 `npm test`；单测增至 33 个。
- README / DETAIL 补充归属隔离、`doctor`、诊断、桥接上限与限制说明。

## 0.4.0 — 2027-01-02

P0：先修会让 Agent 误判或白跑一轮的问题。

### 可靠性

- Host 输出泵跨 PTY 数据块拦截 `ESC[6n`：新增 `lib/cpr.mjs`，保留最多 3 字节的查询前缀尾巴，避免查询恰好被拆到两个 chunk 时漏给 Windows Terminal（那会重新引发畸形回包与误接管）。
- 纯终端查询不再算屏幕活动；`wt_send` 的“是否见到新输出”改用屏幕可见内容 + 光标位置指纹判断，发送前的旧提示符不会被当成本次命令的结果。
- 输入分类移到 `lib/input.mjs`：补上 Shift+Tab、修饰键 F1–F4、Ctrl+Delete 等用户按键；仍不把带 `R` 结尾的光标位置报告误判为用户输入。

### 等待体验

- `wt_send` 等待逻辑重做：识别 shell 提示符（PowerShell / cmd / Git Bash / WSL 默认提示符与常见符号主题）；只看到命令回显时继续等提示符，不再在 1.2 秒后把 `Start-Sleep 2; echo done` 之类命令误报为空闲。
- `wait` 结果明确区分：`prompt`、`inferred_idle`、`busy`、`no_output`、`timeout`、`session_exit`；`wt_send` 的 `wait` 值会放在返回屏幕的尾注中。
- `wt_send` 新增可选 `timeoutMs`（默认 12000，最大 300000）。
- 新增工具 `wt_wait(id, until?, timeoutMs?, lines?)`：只读等待，`until='settled'`（默认）或 `'prompt'`（长命令等提示符）；`control=user` 时也可用。
- `wt_open` 的启动等待要求屏幕出现真实内容（不再被纯 ANSI 控制序列误导），返回 `ready: prompt | quiet | timeout`。
- 拿不到终端 pid 时显示 `unknown`，不再显示误导性的 `0`。

### 文案与文档

- 修正 `wt_open` / `wt_send` 工具描述与 `control=user` 报错里残留的 `Ctrl-b h`，统一为 Windows Terminal 客户端里的 **F2 交还**（需确认时再按一次 F2）。
- README 增加 `wait` 语义说明、P0 真机验证记录与已知限制更新；`docs/DETAIL.md` 同步。

### 测试

- 新增 `test/cpr.test.mjs`、`test/input.test.mjs`、`test/wait.test.mjs`，`npm test`（Node 18+ 内置 `node:test`）共 27 个用例，覆盖 CPR 任意拆分点/逐字节/随机分块、输入分类与等待状态机。

## 0.3.0

- 首个公开版本：独立持久终端插件（Windows Terminal TUI 前端 + 侧栏管理 + PowerShell 7 / cmd / Git Bash / WSL + typed 输入分类 + Host 自应答 `ESC[6n`）。
