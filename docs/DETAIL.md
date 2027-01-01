# Windows Terminal 终端桥（独立持久终端）

这是一个**独立于内置持久终端插件**的持久终端实现：插件自己用 `ctx.subprocess.spawnTerminal` 持有 PTY、自己维护可读屏幕、自己注册 `wt_open / wt_shells / wt_send / wt_wait / wt_read / wt_list / wt_signal / wt_close` 工具、自己实现“打字即接管、交还 Agent”。Windows Terminal 通过 `dsh-term` 客户端作为显示与输入前端接入同一个 PTY；DSH 侧栏面板负责实时管理与一键打开。

## 在 DSH 里

- 让 Agent 调用 `wt_shells` 查看可用 shell，`wt_open` 打开一个 Agent 终端（`control=agent`，可指定 `shell`）。
- Agent 用 `wt_send` 写入命令并拿回屏幕尾部与 `wait` 结果（`prompt` 已完成 / `inferred_idle` 可能在等输入 / `busy` 前台仍在跑 / `no_output` / `timeout`）；用 `wt_wait` 只读等待（`until='settled'` 或 `'prompt'` 用于长命令）；用 `wt_read` 随时只读查看。
- Host 输出泵跨 PTY 数据块拦截并自应答 `ESC[6n` 光标查询；输入帧带 `typed` 标志，只有真实按键/粘贴才触发用户接管。

## 在 Windows Terminal 里

```bat
bin\dsh-term.cmd new [--shell pwsh|powershell|cmd|git-bash|wsl:<发行版>]   :: 新建用户终端并接入
bin\dsh-term.cmd attach [ID前缀]                                          :: 接入终端（省略时列出终端供选择）
bin\dsh-term.cmd open <ID前缀>                                            :: 由 Host 启动 WT 新标签并接入
bin\dsh-term.cmd wt-profile install|status|remove                          :: 注册/查看/移除「DSH 终端」WT 配置
```

- 键入即接管：一旦你在 Windows Terminal 里输入，`control` 变为 `user`，Agent 的 `wt_send`/`wt_signal` 被拒绝，`wt_read` 仍可用。
- 底部状态栏常驻：`F2` 交还 Agent（提示“交还确认”时再按一次 F2 确认），`F3` 分离（进程继续运行），`F5` 重新接入并重绘，`F1` 切换帮助。

## DSH 侧栏

右侧栏的「Windows 终端」页（会话标题栏也有入口按钮）实时显示终端状态、控制者、来源与 shell，可「打开 Windows Terminal」「新建终端（可选 shell）」「关闭」（二次确认），并可一键注册/移除 Windows Terminal 配置。面板通过同源 `/api/wt-term/*` 与 Host 通信。

## Windows Terminal 配置（fragment）

写入 `%LOCALAPPDATA%\Microsoft\Windows Terminal\Fragments\dsh-windows-terminal\dsh-windows-terminal.json`，profile 名「DSH 终端」，commandline 为 `"<node.exe>" "<本包>\bin\dsh-term.mjs" attach`。需完全退出并重开 Windows Terminal 后，新标签菜单里可见；`wt.exe -p "DSH 终端"` 可直接启动（无 id 的 attach 会列出插件终端供选择，仅一个时直接接入）。

## Shell 支持

插件自行探测：PowerShell 7（pwsh，经 `cmd /c where pwsh` 绕过 WindowsApps 别名的 stat EACCES）、Windows PowerShell、cmd、Git Bash、WSL 发行版（`wsl.exe -l -q`）。Agent 用 `wt_shells` 查看、`wt_open(shell=...)` 选择；侧栏新建下拉与 `dsh-term new --shell` 同样可选。

限制见包根目录 README.md（进程内持久、仅自应答光标位置查询 `ESC[6n`、依赖 DSH 0.4.0-rc.2 接口、WT fragment 需重启 WT、WSL 冷启动较慢等）。

## 测试

根目录 `npm test` 用 Node 内置 `node:test` 跑纯逻辑单测（CPR 任意分块、输入分类、提示符识别与等待状态机）；真机行为见 README「已验证」。
