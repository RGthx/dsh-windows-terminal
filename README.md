# dsh-windows-terminal

DeepSeek Harness 的独立持久终端插件：插件自己持有 PTY、维护屏幕、注册 `wt_*` 工具并实现控制权；Windows Terminal 作为 TUI 前端，DSH 侧栏提供管理与可读归属。

- 不依赖内置持久终端插件，不使用 `terminalController` / `typertGateway` 的会话、快照或控制权。
- 使用 DSH 核心能力：`ctx.subprocess.spawnTerminal`、`ctx.tools.register`、`ctx.webServer`，以及 `sessionTitle` / `subagents` / `sessions` 读取归属与标题；PID 取自 `spawnTerminal` 句柄并带本机进程表兜底。
- 仅支持 Windows 10/11；需要 DSH `0.4.0-rc.2`（`engines.dsh: ^0.4.0-rc.2`）、Node.js 18+、Windows Terminal。可选 shell：PowerShell 7、Windows PowerShell、cmd、Git Bash、WSL 发行版。

![Windows Terminal TUI 客户端（底部状态栏 + F1–F5）](docs/screenshot.png)

## 安装

### 直接从 GitHub 安装（不需要本地 clone 或构建）

本包是纯 JavaScript，没有构建步骤；DSH 插件管理器支持 git 安装 spec，pnpm 会自动拉取仓库并安装运行时依赖（`@xterm/headless`、`@xterm/addon-serialize`）：

```
plugin_manager install_bundle target "github:RGthx/dsh-windows-terminal#v0.6.3"
```

也可以固定到完整 40 位提交（`#<commit>`）或使用 `#main`；tag / 分支适合手动安装，DSH 的自动更新资格要求完整提交。安装完成后插件已选中启用，刷新/重启 DSH 使客户端模块生效。

注意：如果同一 profile 之前用本地 `link:` 安装过，从本地 link 切换到 GitHub 安装后请**重启 DSH**，让 Host 丢弃缓存的旧本地模块路径；运行中的 Host 可能继续从旧目录导入（旧目录删除后会报找不到依赖）。全新 profile 或新机器没有这个缓存，可直接安装使用。

随后注册 Windows Terminal 配置：在 DSH 侧栏「Windows 终端」面板点 **注册 WT 配置**，或运行已安装副本的 CLI（默认 desktop profile 路径如下，按实际 profile 调整）：

```bat
node "%USERPROFILE%\.dsh\profiles\desktop\node_modules\dsh-windows-terminal\bin\dsh-term.mjs" wt-profile install
```

Host 会优先使用最近连接的已安装 CLI 的实际脚本路径来写 fragment 与启动 Windows Terminal；本地仓库被删除不影响使用。卸载/更新由 DSH 插件管理器完成，不需要保留或编译本地源码。

### 从本地源码安装（开发时）

1. `git clone https://github.com/RGthx/dsh-windows-terminal.git && cd dsh-windows-terminal && npm install --omit=dev`
2. 在 DSH「插件 → Add plugin」选择该目录（或用 `plugin_manager install_bundle` 指向该目录绝对路径），刷新/重启 DSH 使客户端生效。
3. `bin\dsh-term.cmd wt-profile install` 注册 Windows Terminal 配置，**完全退出并重开** Windows Terminal 后才能在新标签菜单看到「DSH 终端」。

无需硬编码路径：fragment 动态写入本机 `node.exe`、CLI 与用户主目录；端点与令牌在 `~/.dsh/dsh-windows-terminal/endpoint.json`。每台机器独立运行、不联网。

## 组成

| 路径 | 作用 |
| --- | --- |
| `index.js` | Host 插件：PTY 与无头 xterm 屏幕、控制权、`wt_*` 工具、归属/隔离、可读标签与 PID、`/api/wt-term/*`、本机桥接端点、诊断 |
| `client.js` | DSH 客户端：右侧栏「Windows 终端」面板、会话标题栏入口按钮 |
| `lib/` | 纯逻辑模块：`cpr.mjs`（流式拦截 `ESC[6n`）、`input.mjs`（输入分类）、`wait.mjs`（提示符识别与等待判定）、`ownership.mjs`（访问策略）、`owner-label.mjs`（可读归属标签） |
| `bin/dsh-term.mjs` / `.cmd` | Windows Terminal 客户端（Node 18+，零额外依赖）：TUI attach、`list/read/open/close/doctor/wt-profile` |
| `test/` | `node:test` 单测（43 项） |
| `docs/screenshot.png` | TUI 截图 |
| `.github/workflows/test.yml` | CI：`windows-latest` 上 Node 18/22 运行 `npm test` |

运行时依赖：`@xterm/headless`、`@xterm/addon-serialize`（MIT）。

## Agent 工具

| 工具 | 作用 |
| --- | --- |
| `wt_shells()` | 列出本机可用 shell：`pwsh`、`powershell`、`cmd`、`git-bash`、`wsl:<发行版>` |
| `wt_open(title?, cwd?, cols?, rows?, shell?)` | 新建 Agent 终端（`control=agent`），记录归属；`shell` 省略时优先 PowerShell 7；返回终端 id、`ready: prompt \| quiet \| timeout` 与初始屏幕 |
| `wt_send(id, text, submit?, lines?, timeoutMs?)` | 写入（默认回车）并等待命令稳定，返回屏幕尾部与 `wait`；`timeoutMs` 默认 12000、最大 300000；仅创建者会话可写，`control=user` 或他人/用户终端拒绝 |
| `wt_wait(id, until?, timeoutMs?, lines?)` | 只读等待：`until=settled`（默认）当前安静/忙即返回；`until=prompt` 等识别到 shell 提示符（长命令用）；`timeoutMs` 默认 15000；不写、不改控制权，任何会话/用户终端可用 |
| `wt_read(id, lines?, offset?)` | 只读查看渲染屏幕（含回滚），`lines` 默认 80；任何控制状态与任何会话可用 |
| `wt_list()` | 列出全部终端：id、状态、控制者、来源、`owner=` 短 id、尺寸、标题、pid、cwd，以及一行可读 `归属:` |
| `wt_signal(id, signal)` | 向创建者自己的终端前台进程组发 `SIGINT/SIGTERM/SIGTSTP/SIGHUP`；用户控制、他人/用户终端拒绝 |
| `wt_close(id)` | 关闭创建者自己的终端并断开已接入客户端；他人/用户终端拒绝（用户用侧栏或 `dsh-term close`） |

### `wait` 结果

- `prompt`：识别到 shell 提示符返回，命令完成（也覆盖先安静、稍后出结果的命令）。
- `inferred_idle`：有额外输出并已安静但未识别到提示符，通常在等输入（`Read-Host`、`ssh` 等），请读屏幕。
- `busy`：前台仍在运行但输出暂时安静，例如等待浏览器授权的 `git push`。
- `no_output`：发出输入后宽限期内没有可见输出或回显。
- `timeout`：到达 `timeoutMs` 仍未稳定；用 `wt_wait(until='prompt')` 或 `wt_read` 继续。
- `session_exit`：终端进程已退出。

等待判定结合提示符识别、命令回显与额外输出区分、屏幕指纹变化、输出静默和 `inspectActivity()`；支持 PowerShell / cmd / Git Bash / WSL 默认提示符及常见符号主题（`❯ ➜ λ » $ # % >`）。不认识的自定义提示符会退回安静推断。

### 归属、隔离与可读标签

- 终端记录创建者 `exec.agent.id`（SessionId）：**同一 Agent 会话**可写/发信号/关闭自己的终端；其它 Agent 会话只读；用户终端（`origin=user`）对所有 Agent 只读。终端表本身全局可见。
- 可读归属在 `wt_open` 时采集，列表/侧栏读取时对仍存活会话刷新标题：
  - 对话标题来自 `sessionTitle` 投影；子智能体沿 `parentSession` 上溯到所属顶层对话。
  - 智能体名称来自 `subagents.namesOf()`：主智能体 `lead`；子智能体为用户命名或自动名（`agent-1` 等），并带父名称。
  - 子智能体层级按 `delegationDepth`：直接子代理显示 `子智能体`，更深显示 `二级子智能体`、`三级子智能体`…（缺字段时用名称路径段数兜底）。
  - 同级序号只统计**当前终端列表中拥有终端的同父子代理**，按父会话目录顺序显示 `1/3`、`2/3`、`3/3`；只有一个不显示，同一子代理多个终端只占一个序号。
- 短 id（去掉 `session-` 后前 8 位）只作末尾兜底。示例：
  - `对话「…」 · 主智能体 lead · #444d047d`
  - `对话「…」 · 子智能体 2/3 sib-b（父 lead） · #12325bdb`
  - `用户终端（用户创建）`；无元数据老终端为 `Agent 终端 · #<short>`。
- 侧栏卡片、`dsh-term list`、`wt_list` 均显示 `归属: …`；`/api/wt-term/list` 的 `ownerInfo` 带结构化字段（`short`、`dialogueTitle`、`agentName`、`parentName`、`isSubagent`、`depth`、`levelLabel`、`siblingIndex`、`siblingCount`、`known`、`text`）。

## 控制权与 TUI

- Agent 终端初始 `control=agent`。**在 Windows Terminal 里真实键入或粘贴**即接管为 `control=user`；终端协议应答不会误触发接管。
- 接管后 Agent 的 `wt_send` / `wt_signal` 被拒绝，`wt_read` / `wt_wait` 仍可用。用户按 **F2** 交还；状态栏提示“交还确认”时再按一次 F2。密码等输入直接进入 PTY，不经过模型与会话日志（程序若回显到屏幕则仍可被 `wt_read` 读到）。
- 多个 Windows Terminal 客户端可同时接入同一终端；F3 分离或关闭客户端不杀终端，重新 `attach` 即恢复当前屏幕。
- TUI 底部常驻状态栏，由客户端截获功能键并处理：

| 按键 | 作用 |
| --- | --- |
| F1 | 显示/隐藏按键帮助 |
| F2 | 交还 Agent（提示确认时再按一次） |
| F3 | 分离（终端进程继续运行） |
| F5 | 重新接入并重绘 |

## CLI（Windows Terminal / 本包目录下）

```bat
bin\dsh-term.cmd new [--shell pwsh|powershell|cmd|git-bash|wsl:<发行版>]
bin\dsh-term.cmd attach [ID前缀]
bin\dsh-term.cmd list
bin\dsh-term.cmd read <ID前缀> [行数]
bin\dsh-term.cmd open <ID前缀>
bin\dsh-term.cmd close <ID前缀>
bin\dsh-term.cmd doctor
bin\dsh-term.cmd wt-profile [status|install|remove]
```

`attach` 不带 id 时列出终端供选择（仅一个直接接入）；`new` 创建用户终端并接入；`open` 由 Host 打开 Windows Terminal 窗口接入；`close` 可关闭任意终端（含用户终端）；`doctor` 见下。

## DSH 侧栏与 Windows Terminal 配置

- 右侧栏「Windows 终端」页每秒轮询 `/api/wt-term/list`（需要 DSH 登录态），显示状态、控制者、来源、可读归属、短 id/尺寸/shell/pid/cwd。
- 提供 **打开 Windows Terminal**、**新建终端**（shell 下拉，默认 PowerShell 7，创建用户终端）、**关闭**（二次确认，可关闭任意终端）、**注册/移除 WT 配置**。
- 会话标题栏右侧提供「Windows 终端」入口按钮。
- WT fragment 写入 `%LOCALAPPDATA%\Microsoft\Windows Terminal\Fragments\dsh-windows-terminal\dsh-windows-terminal.json`，profile 名「DSH 终端」，命令为 `"<node.exe>" "<本包>\bin\dsh-term.mjs" attach`。注册后需重启 Windows Terminal；`wt.exe -p "DSH 终端"` 可直接启动。也可直接开标签：

```bat
wt.exe new-tab --title "DSH 终端" -- node.exe "<本包目录>\bin\dsh-term.mjs" attach <ID前缀>
```

## 诊断

```bat
bin\dsh-term.cmd doctor
```

检查 Node 版本、平台、端点文件、桥接握手、Host pid/node/终端数、最近诊断事件与 WT 配置状态；基础连接失败退出码 1。

- 端点只绑 `127.0.0.1`，随机令牌写入 `~/.dsh/dsh-windows-terminal/endpoint.json`（临时文件 + 原子替换）；清理时仅删除令牌匹配的端点。
- 桥接单条消息上限 2MB；单 socket 发送积压超过 4MB 断开慢客户端（重新 `attach` 取得快照）。
- 内存保留最近 200 条诊断事件；设置 `DSH_WT_DEBUG=1` 时同时以 NDJSON 追加到 `~/.dsh/dsh-windows-terminal/debug.log`，`doctor` 显示最近 10 条。
- PID 解析顺序：`handle.pid` → `inspectForeground()` → Windows 进程表（查找本 Host 下新出现的匹配 shell 子进程，带认领与释放；DSH 0.4.0-rc.2 实测句柄 `pid=0`）。都失败时显示 `unknown`/`null`。

## 已知限制

- **进程内持久**：终端存活于 DSH Host 进程内（跨工具调用、页面刷新、Windows Terminal 分离）；Host 重启后不保留。
- **生命周期**：关闭或重启 DSH 时 Host 结束所有插件终端并关闭桥接，Windows Terminal 里的 `dsh-term` 客户端随连接断开退出；重启瞬间若侧栏先于插件后端就绪，会显示“插件后端尚未就绪”并自动重试，后端恢复后自动加载列表与 WT 配置状态，无需手动刷新。
- **等待依赖提示符识别与启发式**：Windows 上 `inspectActivity()` 仅在存在子进程时可靠返回 `busy`，空闲多为 `unknown`；自定义提示符可能识别不到，导致“只有回显”的命令等到 `timeout`，`until='prompt'` 也可能超时，请用 `wt_read`、显式 `timeoutMs` 或 `until='settled'`。F2 交还确认也受此影响，常需再按一次。
- **启动就绪是尽力而为**：`ready: quiet` 只说明屏幕已安静（可能是 WSL 警告横幅）；`ready: timeout` 表示 8 秒内未识别提示符也未等到安静，改用 `wt_read` / `wt_wait(until='prompt')`。
- **仅自应答 `ESC[6n`**：其它终端查询（设备属性、窗口尺寸、DEC 模式报告等）不模拟，个别全屏 TUI 可能异常。
- **WT fragment 需重启 Windows Terminal**；WSL 首次启动或警告横幅下可能较早返回，需后续读取或等待。
- **归属标签是创建时快照 + 存活会话刷新**：子代理结束、会话不再存活时不回查历史存储；拿不到 `sessionTitle`/`subagents` 或标题尚未生成时退化为 `对话（未命名）` / `Agent 终端 · #短ID`。同级序号只统计当前终端列表里拥有终端的子代理。
- **多 Agent 隔离边界**：`wt_list`/`wt_read`/`wt_wait` 对所有 Agent 与用户终端可见；写入/信号/关闭按归属限制，没有跨会话共享写入开关；旧终端或无身份调用方为兼容保持可写。
- **PID 兜底依赖 Windows PowerShell/CIM 进程表**（每次 `wt_open` 多几百毫秒）；CIM 不可用或找不到候选时 pid 为 `unknown`/`null`。
- **依赖 DSH 0.4.0-rc.2 接口**：`ctx.subprocess.spawnTerminal`、`ctx.tools.register` 原始格式、`ctx.webServer`、`sessionTitle` / `subagents` / `sessions` 与客户端 `sidebarRightTabs` / `slots` / `locale`；其它版本未验证，启动时会检查 `spawnTerminal` 并借助 `engines.dsh` 限制兼容范围。
- **本机信任模型**：端点令牌文件同用户进程可读即等同可控制终端；`/api/wt-term/*` 需要 DSH 登录态，本机桥接仅靠令牌保护。
- CLI 需要 Node 18+；`attach` / `new` 需在交互式 TTY（Windows Terminal / ConPTY）中运行。

## 开发与测试

```bat
npm test
```

43 个 `node:test` 用例，不需要 Windows Terminal 或真实 PTY，覆盖 `lib/` 纯逻辑（`ESC[6n` 任意分块与逐字节/随机拆分、输入分类、提示符识别与等待状态机、归属与访问策略、可读标签与同级序号）。CI 在 `windows-latest` Node 18/22 上运行。涉及真实 shell、ConPTY/Windows Terminal 回包、PID 进程表、归属与侧栏的行为需按本机环境人工验证。

## 许可

MIT，见 [LICENSE](LICENSE)。DeepSeek Harness 与 Windows Terminal 是各自所有者的产品，本插件为独立社区实现，与 DeepSeek / Microsoft 无隶属关系。运行时依赖 `@xterm/headless`、`@xterm/addon-serialize`（MIT，不随仓库分发）。
