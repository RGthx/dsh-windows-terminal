# dsh-windows-terminal — 独立持久终端（Windows Terminal 前端）

一个**不依赖内置持久终端插件、也不使用它的终端控制器**的独立插件：插件自己持有 PTY 与屏幕，自己向 Agent 提供终端工具，用 Windows Terminal 作为显示与输入前端，自己实现“打字即接管、交还后 Agent 继续”。

![Windows Terminal TUI 客户端（底部状态栏 + F2/F3/F5/F1）](docs/screenshot.png)

- 不调用、不注册、不读取 `terminal_*` / `user_terminal_*` 那套内置持久终端；
- 不复用 `terminalController` / `typertGateway` 的会话、快照或控制权；
- 只使用 DSH 核心能力：`ctx.subprocess.spawnTerminal`（启动 ConPTY 进程）、`ctx.tools.register`（注册工具）、`ctx.workingDirectory`（默认目录）、`ctx.webServer`（给侧栏面板提供同源 `/api/wt-term/*` 接口）。

## 组成

| 文件 | 作用 |
| --- | --- |
| `index.js` | DSH Host 插件：`ctx.subprocess.spawnTerminal` 起 PTY；`@xterm/headless` + `@xterm/addon-serialize` 维护可读屏幕与快照；注册 `wt_*` 工具；自己实现控制权；在 `127.0.0.1` 开临时端口 + 随机令牌（写到 `~/.dsh/dsh-windows-terminal/endpoint.json`）供 Windows Terminal 客户端接入 |
| `client.js` | DSH Web/Desktop 客户端：右侧栏新增「Windows 终端」页（实时列出终端、状态、控制者，提供打开 / 新建 / 关闭操作和 shell 选择），会话标题栏加一个「Windows 终端」入口按钮，可一键注册/移除 Windows Terminal 配置 |
| `bin/dsh-term.mjs` / `bin/dsh-term.cmd` | Windows Terminal 侧客户端（Node 18+，零额外依赖）：alt-screen 渲染快照与实时输出、原始模式转发按键 |
| `lib/` | 纯逻辑模块（无 I/O，可单测）：`cpr.mjs` 流式拦截 `ESC[6n`、`input.mjs` 输入序列分类、`wait.mjs` 提示符识别与等待判定、`ownership.mjs` 终端归属与访问策略、`owner-label.mjs` 可读归属标签（标题、主/子智能体、同父序号、层级） |
| `test/` | `node:test` 自动化测试：CPR 任意分块、输入分类、等待状态机与提示符识别、归属与访问策略、可读归属标签（`npm test`，43 项） |
| `.github/workflows/test.yml` | GitHub Actions：`windows-latest` 上 Node 18/22 跑 `npm test` |
| Windows Terminal fragment | 由 `dsh-term wt-profile install` 或侧栏按钮写入 `%LOCALAPPDATA%\Microsoft\Windows Terminal\Fragments\dsh-windows-terminal\dsh-windows-terminal.json`：新标签菜单出现「DSH 终端」配置 |

运行时依赖 `@xterm/headless`、`@xterm/addon-serialize`（已在本目录 `node_modules` 安装）。

## Agent 工具（插件自己注册）

| 工具 | 作用 |
| --- | --- |
| `wt_shells()` | 列出本机可用 shell：PowerShell 7（`pwsh`）、Windows PowerShell（`powershell`）、cmd、Git Bash、WSL 发行版（`wsl:<发行版>`） |
| `wt_open(title?, cwd?, cols?, rows?, shell?)` | 新建一个属于调用方 Agent 会话的终端（`origin=agent`、`control=agent`），记录可读归属（对话标题、主/子智能体名称与父名称、层级、同父序号、会话短 id）；`shell` 取 `wt_shells` 的 id，省略则优先 PowerShell 7；返回终端 id、`ready`（`prompt` 识别到提示符 / `quiet` 输出已安静但提示符未识别 / `timeout` 仍在启动）与初始屏幕 |
| `wt_send(id, text, submit?, lines?, timeoutMs?)` | 向终端写入（默认回车），等待命令稳定后返回屏幕尾部与 `wait` 结果（见下）；`timeoutMs` 默认 12000、最大 300000；仅创建该终端的 Agent 会话可写；`control=user` 或其它会话的终端**拒绝** |
| `wt_wait(id, until?, timeoutMs?, lines?)` | 只读等待：`until=settled`（默认）在当前安静/忙即返回；`until=prompt` 用于长命令，等到识别到 shell 提示符返回（`wait=prompt`）或超时；不写入、不改控制权，`control=user`、用户终端和其它 Agent 会话的终端都可用 |
| `wt_read(id, lines?, offset?)` | 只读查看渲染屏幕（含回滚），任何控制状态、任何 Agent 会话都可用 |
| `wt_list()` | 列出本插件持有的全部终端：id、状态、控制者、来源、归属（`owner=` 创建者会话短 id，用户终端为 `-`）、尺寸、标题、pid、cwd；每个终端另附一行可读归属，例如 `归属: 对话「开发 DSH 与 Windows Terminal 互通插件」 · 主智能体 lead · #444d047d`、`子智能体 2/3 sib-b（父 lead） · #12325bdb` 或 `用户终端（用户创建）` |
| `wt_signal(id, signal)` | 向前台进程组发 SIGINT/SIGTERM/SIGTSTP/SIGHUP；`control=user`、用户终端或其它 Agent 会话的终端拒绝 |
| `wt_close(id)` | 关闭调用方 Agent 会话自己创建的终端并终止其进程范围，断开已接入的 Windows Terminal 客户端；其它 Agent 会话的终端和用户终端拒绝（用户可用侧栏或 `dsh-term close` 关闭） |

### `wait` 结果的含义

`wt_send` / `wt_wait` 的尾部会显示 `wait=<结果>`：

- `prompt`：识别到 shell 提示符已返回，命令完成（包括“先安静、几秒后才出结果”的命令，如 `Start-Sleep 2; echo done`）；
- `inferred_idle`：有额外输出并已安静，但没识别到提示符——通常是 `Read-Host`、`ssh`、`sudo`、`git` 之类在等输入，请读屏幕后决定下一步；
- `busy`：前台程序仍在跑（`inspectActivity()` 报 busy），但屏幕暂时安静，例如等待浏览器授权的 `git push`；
- `no_output`：发出输入后宽限期内没有任何可见输出或回显（如关闭回显的密码提示）；
- `timeout`：到达 `timeoutMs` 仍未稳定；可用 `wt_wait(id, until='prompt')` 继续等或用 `wt_read` 查看；
- `session_exit`：终端进程已经退出。

等待判定结合“提示符识别 + 是否只有命令回显 + 屏幕指纹变化 + 输出安静 + `inspectActivity()` 的 busy/idle/unknown”，不再用固定 1.2 秒判断“安静”。提示符识别支持 PowerShell / cmd / Git Bash / WSL 的默认提示符及常见符号型主题（`❯ ➜ λ » $ # % >`）；不认识的自定义提示符会退回安静推断，`until='prompt'` 可能超时（见已知限制）。

### 多 Agent 归属与隔离（v0.5）

- `wt_open` 会把调用它的 Agent 会话记为该终端的 `ownerId`（DSH `exec.agent.id`，即 SessionId；列表里去掉 `session-` 前缀后显示前 8 位，如 `owner=444d047d`）。
- **同一 Agent 会话**可 `wt_send` / `wt_signal` / `wt_close` 自己的终端；**其它 Agent 会话**只能 `wt_read` / `wt_wait` / `wt_list`，写、发信号、关闭都会被明确拒绝并提示终端归属。
- **用户终端**（`dsh-term new`、侧栏“新建终端”创建，`origin=user`）对所有 Agent 只读，不可写、不可发信号、不可关闭；用户仍可在 Windows Terminal 里直接操作，或用侧栏/`dsh-term close` 关闭。
- 当前默认是“同会话可写、跨会话只读”，没有共享写入开关；旧终端或拿不到身份信息的调用方（`ownerId`/caller 为 null）为兼容仍可写。
- 终端表仍是全局的（用户可在侧栏看到全部终端），隔离作用于 Agent 工具写入/信号/关闭权限，不改变 `wt_read` 的可见性。

### 可读归属标签（v0.6，用户视角）

`wt_open` 时从 DSH 读取并记录归属，用户不该靠冷冰冰的 SessionId 认终端：

- **对话标题**：来自 `ctx.get('sessionTitle').get(session)`（纯日志投影，不进模型输入）。子智能体沿 `session.header.parentSession` 上溯到所属顶层对话，显示该对话标题；标题缺失显示 `对话（未命名）`，列表/侧栏会对仍存活的会话刷新标题。
- **智能体名称**：来自 `ctx.get('subagents').namesOf(agent)`——主智能体固定为 `lead`；子智能体是用户起的名字（如 `sib-a`）或未命名时的自动名（`agent-1`…），并带父名称。
- **角色与层级**：`session.header.origin === 'subagent'` 判定子智能体；`session.header.delegationDepth` 给出嵌套层级——直接子代理显示 `子智能体`，更深显示 `二级子智能体`、`三级子智能体`…（缺字段时用名称路径段数兜底）。当前 DSH 的 `maxDepth` 默认通常为 1，深层支持为将来配置预留。
- **同级序号**：同一父智能体下**当前拥有终端的子代理**会按父会话子代理目录顺序显示 `1/3`、`2/3`、`3/3`（只有一个时不显示序号；同一子代理开多个终端只占一个序号）。按“当前终端列表”计数而不是整个历史目录，否则历史已结束的子代理会让新终端显示成 `7/9` 这种无意义编号。
- **短 id 兜底**：`#444d047d` 只作末尾小字排障；旧终端或拿不到元数据时显示 `Agent 终端 · #<short>`，用户终端显示 `用户终端（用户创建）`。

显示位置：侧栏每个终端卡片新增“归属：……”一行（`client.js` 读取 `/api/wt-term/list` 的 `ownerInfo`）；`dsh-term list` 与 `wt_list` 同样在每个终端下标 `归属: ……`；`ownerInfo` 含 `short`、`dialogueTitle`、`agentName`、`parentName`、`isSubagent`、`depth`、`levelLabel`、`siblingIndex`、`siblingCount`、`known`、`text`。

## 控制权（插件自己实现）

- **Agent 终端**：`wt_open` 后 `control=agent`。你在 Windows Terminal 里**任何一次键入**都会立刻把 `control` 变成 `user`（标题与底部状态栏变为“你已接管 · F2 交还Agent”）；此时 Agent 的 `wt_send`/`wt_signal` 被拒绝，`wt_read` 仍可用。
- **交还**：在 Windows Terminal 按 **F2**。如果终端空闲（shell 在提示符）立即变回 `control=agent`；如果前台有程序在跑或无法判断，底部状态栏提示“交还确认…再按 F2 确认交还”，再按一次 F2 生效。
- **用户终端**：`dsh-term new` 创建的是 `origin=user`、`control=user` 的终端，Agent 只能 `wt_read`/`wt_list`，不能发送（标题显示“用户终端”）。
- 多个 Windows Terminal 客户端可以同时接入同一个终端；任何一个里的打字都会接管。分离（F3）或关闭客户端不会杀死终端，重新 `attach` 后立即看到当前屏幕。

## 使用

在 Windows Terminal 里（本包目录下）：

```bat
:: 让插件新建一个用户终端并接入
bin\dsh-term.cmd new

:: 列出插件持有的终端
bin\dsh-term.cmd list

:: 接入 Agent 用 wt_open 打开的终端（id 前缀）
bin\dsh-term.cmd attach <ID前缀>

:: 只读查看屏幕（不影响控制权）
bin\dsh-term.cmd read <ID前缀> 40

:: 关闭终端（与侧栏“关闭”相同；可关闭用户终端）
bin\dsh-term.cmd close <ID前缀>

:: 诊断：Node 版本、端点文件、桥接连接、Host 诊断事件、WT 配置状态
bin\dsh-term.cmd doctor

:: 新建终端时指定 shell
bin\dsh-term.cmd new --shell git-bash
:: 或者：--shell pwsh / powershell / cmd / wsl:Ubuntu-24.04

:: 注册 / 移除 Windows Terminal「DSH 终端」配置
bin\dsh-term.cmd wt-profile install
```

### DSH 侧栏面板

- 右侧栏的新标签页选择器（+ 按钮）里会出现 **Windows 终端** 卡片；会话标题栏右侧工具区也有「Windows 终端」按钮，一键打开该面板。
- 面板每秒轮询 `/api/wt-term/list`，显示每个终端的标题、状态（运行中/已退出）、控制者（Agent 控制中 / 你已接管）、来源、shell、尺寸、短 id、pid、cwd。
- 每个终端有 **打开 Windows Terminal**（等同 `dsh-term open`，由 Host 启动 WT 新标签并接入；不带 `-w -1` 以避开 WT 冷启动丢参数的问题）与 **关闭**（两次点击确认，等同 `wt_close`）。
- 顶部 **新建终端** 旁的 shell 下拉来自 `/api/wt-term/shells`（默认 PowerShell 7）；点新建会创建用户终端并在 Windows Terminal 打开。
- 面板底部可一键 **注册/移除 WT 配置**。注册后需**完全退出并重开 Windows Terminal**（或结束旧的 WindowsTerminal 进程），新标签下拉菜单里才会出现「DSH 终端」配置；选中后列出插件终端供选择接入（仅一个时直接接入）。

### Windows Terminal 配置（fragment）

```bat
bin\dsh-term.cmd wt-profile install     :: 写入 fragment
bin\dsh-term.cmd wt-profile status      :: 查看是否注册
bin\dsh-term.cmd wt-profile remove      :: 移除
wt.exe -p "DSH 终端"                     :: 直接以该配置开窗口（冷启动也能用）
```

配置内容：profile 名「DSH 终端」，`commandline` 为 `"<node.exe>" "<本包>\bin\dsh-term.mjs" attach`，`startingDirectory` 为用户主目录。

`attach` 是 TUI 风格：**屏幕最底一行常驻状态栏**，始终显示当前控制状态和可用功能键，不需要记组合键：

| 按键 | 作用 |
| --- | --- |
| F1 | 显示/隐藏按键帮助 |
| F2 | 交还给 Agent（状态栏提示“交还确认”时，再按一次 F2 确认） |
| F3 | 分离（不改动终端进程；可随时重新 attach） |
| F5 | 重新接入并重绘 |

直接打字即接管；其它按键与输入（包括 Ctrl 组合键、方向键、Tab）原样发给终端。标题栏同步显示状态。状态栏文本：`Agent 控制中 · 直接输入即可接管 | F3 分离 | F5 重绘 | F1 帮助` / `你已接管 · F2 交还Agent | F3 分离 | F5 重绘 | F1 帮助` / `交还确认：…再按 F2 确认交还` / `用户终端 · 直接打字操作`。

也可以让 Windows Terminal 直接开一个接入插件终端的标签：

```bat
wt.exe new-tab --title "DSH 终端" -- node.exe "<本包目录>\bin\dsh-term.mjs" attach <ID前缀>
```

## 已验证（2027-01-02，Windows 11 / DSH 0.4.0-rc.2 / Windows Terminal）

- `wt_open(title=wt-v2c)` 通过 `ctx.subprocess.spawnTerminal` 起了自己的 PowerShell，`wt_send "echo check-1df0"` 成功并返回屏幕；`wt_read` 读到结果。
- 用 `dsh-term attach` 在真实 Windows Terminal 里接入：看到同一个屏幕，标题“Agent 控制中”。
- 在 Windows Terminal 敲 `echo from-wt-v2`：命令在同一个 PowerShell 执行；标题/底部状态栏立即变成“你已接管 · F2 交还Agent”；`wt_send` 被拒绝（`The user has taken over this terminal…`）；`wt_read` 正常读到新输出（`control=user`）。
- 在 Windows Terminal 按 `F2`：标题提示“按 F2 确认交还”，底部状态栏提示“交还确认：前台有程序在运行或无法判断，再按 F2 确认交还”；再按 `F2` 后回到“Agent 控制中”。
- `wt_send "echo agent-back-v2"` 再次成功，输出实时出现在 Windows Terminal。
- TUI 客户端：底部状态栏常驻；`F1` 切换帮助、`F2` 交还/确认、`F3` 分离（窗口关闭、终端继续运行）、`F5` 重绘均已在真实 Windows Terminal 验证（`F2` 能正确识别 Windows ConPTY 的 `ESC [ [ B` 与 xterm 的 `ESC O Q`、`ESC [ 12~`）。
- 整个验证过程没有调用内置持久终端工具，也没有经过 `terminalController`。
- **PowerShell 7**：`wt_shells` 通过 `cmd /c where pwsh` 绕过 WindowsApps 别名在受限令牌下 `stat` 报 EACCES 的问题；`wt_open` 默认选 PowerShell 7，`wt_send "$PSVersionTable.PSVersion.ToString()"` 返回 `7.7.1`。
- **Git Bash**：`wt_open(shell='git-bash')` 正常启动，`echo gitbash-ok; uname -s` 返回 `MINGW64_NT-10.0-22631`。
- **WSL**：`wt_open(shell='wsl:Ubuntu-24.04')` 正常启动，cwd 自动映射到 `/mnt/c/...`，`echo wsl-ok; uname -s; whoami` 输出 `Linux` / `rgthx`。
- **Windows Terminal 配置**：`wt-profile install` 写入 fragment 后，完全退出旧 Windows Terminal 进程并重新以 `wt.exe -p "DSH 终端"` 启动，出现「选择要接入的 DSH 终端」列表（1 wt-pwsh / 2 wt-gitbash / 3 wt-wsl），输入 `1` 回车后成功接入并显示 TUI 状态栏。
- **冷启动修复**：`wt.exe -w -1 new-tab ...` 在没有任何 WT 窗口时会偶发丢掉命令参数只开出默认 cmd 窗口；改为不带 `-w -1` 的 `wt.exe new-tab ...` 后，冷启动直接由 Host 打开并接入成功。
- DSH 侧栏：`sidebar.right.pane.tab`（key `dsh-windows-terminal`）与 `conversation.session.header.utilities`（id `dsh-windows-terminal-open`）在运行中的 Web 页面里均为 active；DSH 窗口截图经 CUA 失败（NATIVE_OPERATION 0x80070057），面板视觉呈现由用户侧确认。
- **输入 `typed` 区分 + `ESC[6n` 由 Host 自应答（修复“首次点击进入终端被强制自动接管”）**：PowerShell 7（PSReadLine）会反复向终端发 `ESC[6n` 光标位置查询；旧版把这串查询原样转给 Windows Terminal，终端回包经 ConPTY 中转后变成 `ESC ESC[25^` 之类畸形输入，客户端既把它当用户按键（瞬间切成 `control=user`），又扰乱了 PSReadLine。现在 Host 在输出泵里拦截 `ESC[6n`，不转发给 Windows Terminal，而是根据无头 xterm 屏幕的光标位置直接向 PTY 回 `ESC[row;colR`；客户端转发输入仍带 `typed`：真实键盘/粘贴为 `true`，只有方向键/Home/End/Insert/Delete/PageUp/PageDown/F5–F12/bracketed paste 等形似用户按键的 CSI 才算 `typed`，终端应答（光标报告、设备属性、模式报告、焦点 in/out、鼠标、窗口尺寸、OSC/DCS/APC 等）为 `false`，Host 仅在 `typed !== false` 时切换接管。验证：真实 Windows Terminal 中 attach 后 `control=agent`，`wt_send` 正常执行并返回屏幕且仍为 `agent`；协议层 attach → `typed:false` 仍为 `agent` → `typed:true` 变为 `user` → `handBack` 恢复 `agent`。
- **P0 可靠性与等待优化（2027-01-02，v0.4.0）**：
  - `npm test` 27 个 `node:test` 用例全部通过：`ESC[6n` 在每个可能拆分点、逐字节与随机分块下都能拼回；输入分类覆盖 Shift+Tab、修饰键 F1–F4、Ctrl+Delete 与各类终端应答；等待状态机覆盖 prompt / inferred_idle / busy / no_output / timeout / session_exit。
  - 输出泵改为跨 PTY 数据块拦截 `ESC[6n`；纯光标查询不再算“屏幕活动”，是否出现新输出改用屏幕内容+光标指纹判断。
  - 真机：`wt_open` 返回 `ready: prompt`；`wt_send "Start-Sleep -Seconds 2; Write-Output 'p0-done'"` 一次调用返回 `wait=prompt` 并包含 `p0-done`；`Read-Host -AsSecureString` 的提示行返回 `wait=inferred_idle`（控制权仍为 `agent`，随后发送 Ctrl+C 回到 `wait=prompt`）；`wt_send(..., timeoutMs=1200)` 对 `Start-Sleep -Seconds 4` 返回 `wait=timeout`，再 `wt_wait(until='prompt', timeoutMs=10000)` 返回 `wait=prompt` 并包含 `p0-wait-done`。
  - 真机四种 shell：PowerShell 7（`ready: prompt`，延迟 2 秒输出一次拿全）、Git Bash（`sleep 1; echo p0-gb-done` → `wait=prompt`）、cmd（`ping -n 3 ... & echo p0-cmd-done` → `wait=prompt`）、WSL Ubuntu-24.04（`sleep 1; echo p0-wsl-done` → `wait=prompt`）。
- 用 `dsh-term open` 真实附加 Windows Terminal 窗口后等待 4 秒并再次 `wt_send`：`control` 保持 `agent`，没有因 PSReadLine 查询而误接管。
- **P1 归属与诊断（2027-01-02，v0.5.0）**：
  - `npm test` 33 个用例全部通过（新增 `test/ownership.test.mjs`）；CI 工作流 `.github/workflows/test.yml` 在 `windows-latest` 上用 Node 18/22 跑 `npm test`。
  - 真机：`wt_open` 创建 `wt-p1-own` 后 `dsh-term list` 显示 `owner=444d047d`（去掉 `session-` 前缀后有区分度）；同一 Agent 会话 `wt_send` → `wait=prompt`，`wt_close` 成功。
  - 真机：经桥接 `create` 创建用户终端（`origin=user`、`owner=null`），当前 Agent 调 `wt_send` 被拒（`owned by the user; Agents can only wt_read/wt_wait/wt_list it`）、`wt_close` 被拒并提示用侧栏或 `dsh-term close`、`wt_read` 正常返回屏幕；`dsh-term close` 成功关闭该用户终端。
  - 真机：`dsh-term doctor` 输出 Node v22.11.0、win32 x64、端点文件 `~/.dsh/dsh-windows-terminal/endpoint.json`（原子写入）、终端桥已连接（v2）、Host pid/node/终端数/诊断事件、WT 配置已注册，退出码 0。
  - **真机跨会话验证（两个独立子代理会话 `iso-probe-3` / `iso-probe-4`）**：子代理 `wt_list` 可见父终端；对父终端 `wt_send("echo CHILD-HIJACK")`、`wt_signal(SIGINT)`、`wt_close` 全部被拒（报错含 `belongs to another Agent session (owner=444d047d)`）；`wt_read` / `wt_wait` 成功且屏幕没有出现 `CHILD-HIJACK`；子代理自己 `wt_open` 的终端可 `wt_send`（`wait=prompt`）并 `wt_close`。两个不同路由的子代理结果一致。
  - 子代理复测暴露出 `wt_list` 的 owner 列显示为 `-`（工具误读原始 term 的 `t.owner` 而不是 `ownerId`），已在 0.5.1 修复。
  - **0.5.1 PID 修复**：DSH 0.4.0-rc.2 的 `spawnTerminal()` 句柄实测 `pid=0`、`inspectForeground()` 也返回 `processGroupId=0`。现在依次尝试 `handle.pid` → `inspectForeground()` → Windows 进程表（本 Host 下新出现、名称匹配所启动 shell 的子进程，带 PID 认领避免重复）。真机验证：`wt_open` 返回 `pid: 6072`，`wt_list` 显示 `owner=444d047d pid=6072`，shell 内 `$PID` 输出 `6072`，系统进程表 6072 是 Host（17496）下的 `pwsh.exe`，终端持续存活且 `wt_send` 正常；侧栏显示的 pid 来自同一 `describe` 数据。
- **P2 可读归属标签（2027-01-02，v0.6.0）**：真机 `wt_list` / `dsh-term list` 显示
  `归属: 对话「开发 DSH 与 Windows Terminal 互通插件」 · 主智能体 lead · #444d047d`；
  父会话同时创建三个同级子代理 `sib-a` / `sib-b` / `sib-c` 各开一个终端后，父会话 `wt_list` 显示
  `子智能体 1/3 sib-a（父 lead） · #ad4cac0c`、`子智能体 2/3 sib-c（父 lead） · #aea017e6`、`子智能体 3/3 sib-b（父 lead） · #12325bdb`（顺序按父会话子代理目录；同属对话「开发 DSH 与 Windows Terminal 互通插件」）。`npm test` 43 项通过（新增 `test/owner-label.test.mjs`）。

## 跨机器使用 / 安装条件

- **Windows 10/11**；**DeepSeek Harness Desktop 或 Web 0.4.0-rc.2**（开发与测试版本）。`package.json` 已声明 `engines.dsh: "^0.4.0-rc.2"`（DSH 安装/激活时按运行版本校验），Host 启动时还会检查 `ctx.subprocess.spawnTerminal` 是否存在。插件使用 DSH 的 `ctx.subprocess.spawnTerminal`、`ctx.tools.register`（原始 ToolDefinition 形式）、`ctx.webServer`，以及客户端 `sidebarRightTabs` / `slots` / `locale` API；其他 DSH 版本未测试，升级后可能需要适配。
- **Node.js 18+**（开发用 22.11）；**Windows Terminal**（测试版本 1.25）。
- 可选：PowerShell 7（`pwsh`）、Git Bash、WSL 发行版——装了就由 `wt_shells` 自动发现。
- 安装步骤：
  1. `git clone <仓库地址> && cd dsh-windows-terminal && npm install --omit=dev`
  2. 在 DSH 里 **插件 → Add plugin** 选择该目录（或让 Agent 用 `plugin_manager install_bundle` 指向该目录绝对路径）。加载后右侧栏出现「Windows 终端」。
  3. `bin\dsh-term.cmd wt-profile install` 注册 Windows Terminal 配置，然后**完全退出并重开** Windows Terminal。
- **没有硬编码的用户路径**：fragment 注册时动态写入本机的 `node.exe` 与本包 CLI 路径；端点/令牌在本机 `~/.dsh/dsh-windows-terminal/endpoint.json`。每台机器独立运行，不联网、不依赖云服务。
- 目前**仅支持 Windows**（Windows Terminal、ConPTY、WSL、fragment 均为 Windows 特性）；Linux/macOS 未适配。

## 开源与许可

- 本仓库代码为原创实现，采用 **MIT** 许可，见 [LICENSE](LICENSE)。
- 运行时依赖 `@xterm/headless`、`@xterm/addon-serialize`（MIT，版权归其作者，经 npm 安装，不随仓库分发）。
- DeepSeek Harness 与 Windows Terminal 是其各自所有者的产品，本插件为非官方社区插件，与 DeepSeek / Microsoft 无隶属关系。
- 开源前请自行确认：你所在地区/平台对 DSH 插件分发的条款，以及是否需要保留上述第三方声明。

## 已知限制（v0.5）

- **进程内持久**：终端存活于 DSH Host 进程内（跨工具调用、跨页面刷新）；DSH Host 重启后不保留（与内置持久终端同级语义）。
- **等待依赖提示符识别与启发式**：`wt_read` 读的是渲染后的屏幕文本；`wt_send` 通过提示符识别、命令回显/额外输出区分、屏幕静默和 `inspectActivity()` 综合判断。Windows 上 `inspectActivity()` 只有“存在子进程”时能可靠返回 `busy`，空闲多为 `unknown`；自定义提示符（不匹配默认 PowerShell/cmd/`$` `#` `%` `❯` 等符号）可能识别不到，此时“只有命令回显”的命令会等到 `timeout`，`wt_wait(until='prompt')` 也会超时，请改用 `wt_read` 或显式 `timeoutMs`。`F2` 交还的确认判断同样受此影响，常需再按一次 `F2`。
- **启动就绪是尽力而为**：`wt_open` 的 `ready: prompt` 表示识别到提示符；`ready: quiet` 只表示屏幕已安静（可能是 WSL 的警告横幅），`ready: timeout` 表示 8 秒内既未识别提示符也没等到安静；此时可直接 `wt_read` / `wt_wait(until='prompt')` 再继续。
- **WT fragment 需要重启 Windows Terminal**：旧 WindowsTerminal 进程（含后台保活进程）在安装 fragment 之前已启动时不会识别新 profile，需完全退出/结束所有 WT 进程后再开。
- **WSL 冷启动较慢**：`wt_open` 等待启动最多 8 秒；遇到 WSL 首次启动或警告输出时可能较早返回，随后 `wt_read` 才能看到提示符。`wsl:docker-desktop` 也会被列出，但其内可能没有可用的交互 shell。
- **UI 的 HTTP 接口走浏览器的登录态**：`/api/wt-term/*` 与其他 DSH Web 路由一样要求会话认证，未带凭据的 curl 返回 401；面板经同源 fetch 调用。
- **只自应答光标位置查询**：Host 仅拦截并应答 `ESC[6n`（已解决 PSReadLine 的查询循环）；其它终端查询（设备属性、窗口尺寸、DEC 模式报告等）仍不模拟，普通 shell/REPL/ssh/分页器可用，个别全屏 TUI 可能异常。
- **多 Agent 隔离边界**：终端表仍是全局的（`wt_list`/`wt_read`/`wt_wait` 对所有 Agent 可见）；隔离的是写入/信号/关闭权限。没有跨 Agent 共享写入开关；旧终端或无身份调用方为兼容仍可写。用户终端对所有 Agent 只读。
- **归属标签是创建时快照 + 存活会话刷新**：对话标题/子代理名称在 `wt_open` 时抓取；子代理结束、会话不再存活时保留创建时快照，不回查历史存储；拿不到 `sessionTitle`/`subagents` 服务或标题尚未生成时退化为 `对话（未命名）` 或 `Agent 终端 · #短ID`。同级序号只统计当前终端列表里拥有终端的子代理（不是全部历史子代理）；`lead` 是 DSH 给根智能体的固定名。
- **PID 解析兜底依赖 Windows 进程表**：`handle.pid` 为 0 时用本机 Windows PowerShell + CIM 查本 Host 的子进程（每次 `wt_open` 多几百毫秒）；若拿不到（非 Windows、CIM 失败或找不到匹配候选）则 pid 仍为 `unknown`/`null`。进程表查询按 `ParentProcessId=本 Host` 过滤并排除已认领的 PID。
- **桥接端点仍是本机信任模型**：`endpoint.json` 含随机令牌，本机同用户进程可读即可控制终端；`close`/`create` 等桥接操作不需要 DSH 登录态（由本机令牌保护）。慢客户端（发送积压超过 4MB）会被断开，重新运行 `dsh-term attach` 可获取快照。
- **依赖 DSH 0.4.0-rc.2 核心接口**：`ctx.subprocess.spawnTerminal` 与 `ctx.tools.register` 的原始工具定义格式；升级后可能需要适配。
- **本机信任模型**：端点只绑 `127.0.0.1`，令牌文件在用户目录；同用户进程可读即等同可控制终端。
- CLI 需要 Node 18+，`attach`/`new` 需在交互式 TTY（Windows Terminal / ConPTY）中运行。

## 开发与测试

```bat
npm test
```

测试用 Node 内置 `node:test`（Node 18+），不需要 Windows Terminal，也不启动 PTY；覆盖 `lib/cpr.mjs`、`lib/input.mjs`、`lib/wait.mjs`、`lib/ownership.mjs`、`lib/owner-label.mjs` 的纯逻辑，共 43 个用例。GitHub Actions 工作流 `.github/workflows/test.yml` 会在 `windows-latest` 的 Node 18/22 上运行 `npm test`。`index.js` 与 `bin/dsh-term.mjs` 只做薄封装，真机行为（提示符识别、`inspectActivity()`、WT 回包、Windows Terminal attach、归属校验、可读归属标签）按上文“已验证”清单人工冒烟。

诊断：设置环境变量 `DSH_WT_DEBUG=1` 后，Host 会把诊断事件（终端退出/失败、桥接错误、慢客户端丢弃、消息过大、attach 失败等）追加到 `~/.dsh/dsh-windows-terminal/debug.log`（NDJSON，内存中始终保留最近 200 条，`dsh-term doctor` 显示最近 10 条）。桥接端点先写临时文件再原子替换 `endpoint.json`；单个桥接消息上限 2MB，慢客户端发送积压超过 4MB 会被断开。
