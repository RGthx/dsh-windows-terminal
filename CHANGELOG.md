# 更新日志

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
