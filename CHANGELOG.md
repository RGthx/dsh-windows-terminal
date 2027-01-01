# 更新日志

## 0.6.3 — 2027-01-02

- 修复 DSH 重启后侧栏一直显示“插件后端尚未就绪”的根因：插件加载可能早于 `webServer` 服务就绪，旧代码只在 `apply` 时 `ctx.get('webServer')` 取一次，拿不到就永不注册 `/api/wt-term/*`（桥接不受影响，所以 `doctor` 仍正常）。改用 Cordis `ctx.inject(['webServer'], …)`，服务就绪后再注册路由；无 `inject` 时保留 `ctx.get` 兼容路径。
- 桥接 `diagnostics` 新增 `http: { registered, error, source }`；`dsh-term doctor` 显示面板 HTTP 接口状态，未注册时 `FAIL` 且退出码 1。
- 路由注册成功/失败/注入失败写入诊断事件（`http-routes-registered` / `http-routes-failed` / `http-routes-unavailable` / `http-inject-failed`）。

## 0.6.2 — 2027-01-02

- 侧栏面板请求改为先校验 HTTP 状态再解析 JSON：DSH 重启瞬间后端未挂载时返回的纯文本 404 不再显示为 `Unexpected token 'o', "not found" is not valid JSON`，改为可读的“插件后端尚未就绪；面板会自动重试…”并持续轮询，后端恢复后自动补拉终端列表、shell 与 Windows Terminal 配置状态。
- 后端不可用时不把终端数显示为 `0`、不显示“还没有终端”、不把 WT 配置误显示为“未注册”；配置尚未读取时显示“正在检查 Windows Terminal 配置…”，相关按钮在读取完成前置灰。
- README 补充生命周期说明：关闭/重启 DSH 时 Host 清理插件终端与桥接，Windows Terminal 客户端随连接断开退出。

## 0.6.1 — 2027-01-02

- 支持仅从 GitHub 安装（`plugin_manager install_bundle target "github:RGthx/dsh-windows-terminal#<tag|commit>"`）：README 增加直接安装与用 profile 安装副本注册 WT 配置的说明；CI 与单测照常。
- 修复从本地 link 切换为远端 git 安装后、Host 未重启时 WT fragment 与「打开 Windows Terminal」仍引用旧本地仓库路径的问题：CLI 在 `hello` 中上报自身脚本路径，Host 生成 fragment / 启动终端时优先使用该存在且名为 `dsh-term.mjs` 的路径（本地仓库删除后仍可用）。
- `doctor` 额外打印当前使用的 CLI 脚本路径。

## 0.6.0 — 2027-01-02

- 可读归属标签：`wt_open` 记录对话标题（`sessionTitle`，子智能体上溯到顶层对话）、智能体名称与父名称（`subagents.namesOf`）、层级（`delegationDepth`）；`wt_list`、`dsh-term list` 与侧栏卡片显示 `归属: …`，`/api/wt-term/list` 增加 `ownerInfo`。
- 同父多子代理序号：只统计当前终端列表里拥有终端的同级子代理，按父会话目录顺序显示 `1/3`、`2/3`…；只有一个不显示，同一子代理多终端只占一个序号。
- 新增 `lib/owner-label.mjs` 与对应单测；单测共 43 项。

## 0.5.1 — 2027-01-02

- 修复 `wt_list` 归属列显示为 `-`（误读原始 term 的 `owner` 字段，改为由 `ownerId` 计算）。
- 修复真实 PID 取不到：`handle.pid` 无效时退回 `inspectForeground()`，再退回 Windows 进程表查找本 Host 下匹配 shell 的新子进程（带认领/释放）。

## 0.5.0 — 2027-01-02

- 多 Agent 隔离：按 `exec.agent.id` 记录归属；仅创建者会话可写/发信号/关闭自己的终端；其它 Agent 会话与用户终端只读；用户终端不可被 Agent 关闭。
- 桥接与诊断：端点原子写、单条消息上限 2MB、慢客户端积压 4MB 断开、诊断环形缓冲、`DSH_WT_DEBUG=1` 落盘、新增 bridge `diagnostics`/`close` 与 CLI `doctor`/`close`、resize 150ms 防抖、连接错误与过期端点提示。
- 兼容与 CI：声明 `engines.dsh`、Host 启动检查 `spawnTerminal`；新增 Windows Node 18/22 测试工作流。

## 0.4.0 — 2027-01-02

- 可靠性：跨 PTY 数据块拦截 `ESC[6n`；纯光标查询不计屏幕活动；以屏幕内容+光标指纹判断新输出；补充 Shift+Tab、修饰键 F1–F4、Ctrl+Delete 等输入分类。
- 等待重做：`wt_send` 用提示符识别、回显/额外输出区分、静默与 `inspectActivity()` 综合判定，返回 `wait`（`prompt`/`inferred_idle`/`busy`/`no_output`/`timeout`/`session_exit`）；新增 `timeoutMs` 与只读 `wt_wait`。
- `wt_open` 等待屏上真实内容并返回 `ready`；工具描述与报错统一 F2 交还；新增 `node:test` 单测。

## 0.3.0 — 2027-01-02

- 首个公开版本：独立持久终端（Windows Terminal TUI 前端 + 侧栏管理 + PowerShell 7 / Windows PowerShell / cmd / Git Bash / WSL + 接管/交还与 typed 输入分类 + Host 自应答 `ESC[6n`）。
