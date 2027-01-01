/**
 * dsh-windows-terminal — 独立持久终端插件（Windows Terminal 前端）。
 *
 * 不依赖内置持久终端插件，也不使用终端控制器的会话/控制权：
 *  - 自己通过 ctx.subprocess.spawnTerminal 启动并持有 PTY；
 *  - 自己用 @xterm/headless 维护可读屏幕；
 *  - 自己实现“打字即接管 / 交还 Agent”的控制权规则；
 *  - 自己向模型注册 wt_open / wt_send / wt_read / wt_list / wt_signal / wt_close；
 *  - 在 127.0.0.1 开临时端口 + 随机令牌，供 Windows Terminal 侧 dsh-term 客户端 attach。
 */
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { createRequire } from 'node:module'
import { StringDecoder } from 'node:string_decoder'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const { Terminal } = require('@xterm/headless')
const { SerializeAddon } = require('@xterm/addon-serialize')

export const inject = ['subprocess', 'tools', 'workingDirectory']

const STATE_DIR = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'dsh-windows-terminal')
const ENDPOINT_FILE = path.join(STATE_DIR, 'endpoint.json')

const MAX_COLS = 500
const MAX_ROWS = 300
const SCROLLBACK = 4000

const OUTPUT_SCHEMA = {
  type: 'object',
  properties: { text: { type: 'string' } },
  required: ['text'],
  additionalProperties: true,
}

function tokenEquals(given, expected) {
  if (typeof given !== 'string') return false
  const a = Buffer.from(given)
  const b = Buffer.from(expected)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

const clampCols = (n) => Math.min(Math.max(2, Math.trunc(Number(n)) || 120), MAX_COLS)
const clampRows = (n) => Math.min(Math.max(1, Math.trunc(Number(n)) || 30), MAX_ROWS)

function sendJson(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(payload))
}

async function readJsonBody(req) {
  let raw = ''
  for await (const chunk of req) {
    raw += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    if (raw.length > 65536) throw new Error('request body too large')
  }
  if (raw.trim().length === 0) return {}
  return JSON.parse(raw)
}

/* ------------------------- headless xterm 文本投影 ------------------------- */

function rowOf(buffer, row) {
  const line = buffer.getLine(row)
  if (line === undefined) throw new Error(`terminal buffer row ${row} is missing`)
  return line
}

function lastContentRow(buffer) {
  let row = buffer.length - 1
  const cursor = buffer.baseY + buffer.cursorY
  while (row > cursor && rowOf(buffer, row).translateToString(true) === '') row--
  return row
}

/** 合并被换行折断的行，去掉行尾空白，得到逻辑行。 */
function renderLines(buffer, from, to) {
  const lines = []
  let current
  for (let row = Math.max(0, from); row < Math.min(to, buffer.length); row++) {
    const line = rowOf(buffer, row)
    if (current !== undefined && line.isWrapped) {
      current += line.translateToString(false)
      continue
    }
    if (current !== undefined) lines.push(current.trimEnd())
    current = line.translateToString(false)
  }
  if (current !== undefined) lines.push(current.trimEnd())
  return lines
}

/** 取最新 count 行（offset 为从最新往回跳过的行数），受 UTF-8 字节上限约束。 */
function pageLines(lines, { offset = 0, count = 60, maxBytes = 65536 } = {}) {
  const end = Math.max(0, lines.length - Math.max(0, Math.trunc(offset) || 0))
  const begin = Math.max(0, end - Math.max(1, Math.trunc(count) || 60))
  const selected = lines.slice(begin, end)
  let text = selected.join('\n')
  let truncated = begin > 0
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    text = text.slice(-Math.floor(maxBytes / 2))
    truncated = true
  }
  return {
    text,
    totalLines: lines.length,
    lineBegin: Math.max(0, lines.length - end),
    lineEnd: Math.max(0, lines.length - end) + selected.length,
    truncated,
  }
}

function screenPage(term, options) {
  const buffer = term.screen.buffer.active
  return pageLines(renderLines(buffer, 0, lastContentRow(buffer) + 1), options)
}

/* --------------------------------- 插件体 --------------------------------- */

export function apply(ctx) {
  const token = crypto.randomBytes(24).toString('hex')
  const sockets = new Set()
  const terminals = new Map()

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

  const describe = (term) => ({
    id: term.id,
    title: term.title,
    shellId: term.shellId,
    shell: { name: term.shellName, path: term.shellPath, args: term.shellArgs },
    cwd: term.cwd,
    cols: term.cols,
    rows: term.rows,
    state: term.state,
    exitCode: term.exitCode,
    pid: term.pid,
    origin: term.origin,
    control: term.control,
  })

  const broadcastFrame = (term, frame) => {
    for (const send of term.followers) {
      try { send({ op: 'frame', frame }) } catch {}
    }
  }
  const broadcastState = (term) => {
    broadcastFrame(term, { type: 'state', info: describe(term), writable: true })
  }
  const closeFollowers = (term) => {
    for (const send of term.followers) {
      try { send({ op: 'closed' }) } catch {}
    }
    term.followers.clear()
  }

  const findTerminal = (arg) => {
    const all = [...terminals.values()]
    const exact = all.find((t) => t.id === arg)
    if (exact !== undefined) return { term: exact }
    const prefix = all.filter((t) => t.id.startsWith(arg))
    if (prefix.length === 1) return { term: prefix[0] }
    return {
      error: prefix.length === 0
        ? `找不到终端：${arg}（先用 list 查看存活终端）`
        : `终端 id 前缀不唯一：${arg}（${prefix.length} 个匹配）`,
    }
  }

  /** 在候选列表里找到第一个存在的可执行文件（绝对路径先查文件，裸名走 subprocess 解析）。 */
  const firstExecutable = async (candidates) => {
    for (const candidate of candidates) {
      if (typeof candidate !== 'string' || candidate.length === 0) continue
      if (path.isAbsolute(candidate) || candidate.includes('\\') || candidate.includes('/')) {
        try { if (fs.existsSync(candidate)) return candidate } catch {}
      } else {
        try { return await ctx.subprocess.resolveExecutable(candidate) } catch {}
      }
    }
    return undefined
  }

  /** 通过 cmd 的 where 查可执行文件（WindowsApps 别名在受限令牌下 stat 会 EACCES，但 CreateProcess 仍可启动）。 */
  const whichViaCmd = async (name) => {
    const comspec = process.env.ComSpec ?? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe')
    const output = await new Promise((resolve) => {
      try {
        execFile(comspec, ['/d', '/c', 'where', name], { encoding: 'utf8', timeout: 4000, windowsHide: true }, (error, stdout) => {
          resolve(error ? '' : String(stdout ?? ''))
        })
      } catch { resolve('') }
    })
    return output.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0)
  }

  let wslCache = { at: 0, distros: [] }
  const listWslDistros = async (wslExe) => {
    if (Date.now() - wslCache.at < 30000) return wslCache.distros
    const distros = await new Promise((resolve) => {
      try {
        execFile(wslExe, ['-l', '-q'], { encoding: 'buffer', timeout: 5000, windowsHide: true }, (error, stdout) => {
          if (error) { resolve([]); return }
          const text = Buffer.from(stdout).toString('utf16le').replace(/\u0000/g, '').replace(/^\uFEFF/, '')
          resolve(text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0))
        })
      } catch { resolve([]) }
    })
    wslCache = { at: Date.now(), distros }
    return distros
  }

  /** 发现本机可用的 shell：PowerShell 7、Windows PowerShell、cmd、Git Bash、WSL 发行版。 */
  const detectShells = async () => {
    const shells = []
    const seen = new Set()
    const add = (shell) => { if (!seen.has(shell.id)) { seen.add(shell.id); shells.push(shell) } }
    let environment
    try { environment = await ctx.subprocess.terminalEnvironment() } catch {}
    if (environment?.platform === 'posix') {
      const fallback = environment?.defaultShell ?? process.env.SHELL ?? '/bin/bash'
      add({ id: 'posix', name: path.basename(fallback), kind: 'posix', path: fallback, args: [] })
      return shells
    }
    const local = process.env.LOCALAPPDATA ?? ''
    const systemRoot = process.env.SystemRoot ?? 'C:\\Windows'
    const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files'
    let pwsh = await firstExecutable([
      local ? path.join(local, 'Microsoft', 'WindowsApps', 'pwsh.exe') : undefined,
      path.join(os.homedir(), 'AppData', 'Local', 'Microsoft', 'WindowsApps', 'pwsh.exe'),
      path.join(programFiles, 'PowerShell', '7', 'pwsh.exe'),
      'pwsh',
    ])
    if (pwsh === undefined) pwsh = await whichViaCmd('pwsh')
    if (pwsh !== undefined) add({ id: 'pwsh', name: 'PowerShell 7', kind: 'windows', path: pwsh, args: ['-NoLogo'] })
    const powershell = await firstExecutable([
      path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      'powershell',
    ])
    if (powershell !== undefined) add({ id: 'powershell', name: 'Windows PowerShell', kind: 'windows', path: powershell, args: ['-NoLogo'] })
    const cmd = await firstExecutable([process.env.ComSpec, path.join(systemRoot, 'System32', 'cmd.exe')])
    if (cmd !== undefined) add({ id: 'cmd', name: '命令提示符 (cmd)', kind: 'windows', path: cmd, args: [] })
    const gitBash = await firstExecutable([
      path.join(programFiles, 'Git', 'bin', 'bash.exe'),
      path.join(programFiles, 'Git', 'usr', 'bin', 'bash.exe'),
    ])
    if (gitBash !== undefined) add({ id: 'git-bash', name: 'Git Bash', kind: 'posix', path: gitBash, args: ['-i', '-l'] })
    const wslExe = await firstExecutable([path.join(systemRoot, 'System32', 'wsl.exe'), 'wsl.exe'])
    if (wslExe !== undefined) {
      for (const distro of await listWslDistros(wslExe)) {
        add({ id: `wsl:${distro}`, name: `WSL · ${distro}`, kind: 'wsl', path: wslExe, args: ['-d', distro] })
      }
    }
    return shells
  }

  /** 选择 shell：指定 id/名称则用它，否则优先 PowerShell 7 → Windows PowerShell → 第一个可用。 */
  const pickShell = async (shellId) => {
    const shells = await detectShells()
    if (shells.length === 0) throw new Error('没有发现可用的 shell')
    if (typeof shellId === 'string' && shellId.trim().length > 0) {
      const wanted = shellId.trim()
      const found = shells.find((shell) => shell.id === wanted || shell.id.toLowerCase() === wanted.toLowerCase()
        || shell.name.toLowerCase() === wanted.toLowerCase())
      if (found === undefined) throw new Error(`未知的 shell：${wanted}。可用：${shells.map((s) => s.id).join(', ')}`)
      return found
    }
    return shells.find((shell) => shell.id === 'pwsh') ?? shells.find((shell) => shell.id === 'powershell') ?? shells[0]
  }

  const defaultDirectory = (agent) => {
    try {
      if (agent !== undefined) return ctx.workingDirectory.get(agent.session)
    } catch {}
    try { return ctx.workingDirectory.defaultDirectory } catch {}
    return process.cwd()
  }

  const createTerminal = async ({ title, cwd, cols, rows, origin = 'agent', shellId }) => {
    const id = crypto.randomUUID()
    const size = { cols: clampCols(cols), rows: clampRows(rows) }
    const shell = await pickShell(shellId)
    const where = typeof cwd === 'string' && cwd.length > 0 ? cwd : process.cwd()
    const handle = await ctx.subprocess.spawnTerminal({
      argv: [shell.path, ...shell.args],
      cwd: where,
      cols: size.cols,
      rows: size.rows,
      terminalType: 'xterm-256color',
      shellActivity: true,
      graceMs: 3000,
    })
    const screen = new Terminal({ cols: size.cols, rows: size.rows, scrollback: SCROLLBACK, allowProposedApi: true })
    const serializer = new SerializeAddon()
    screen.loadAddon(serializer)
    const term = {
      id,
      title: title && String(title).trim().length > 0 ? String(title).trim().slice(0, 120) : `wt-${id.slice(0, 4)}`,
      cwd: where,
      shellId: shell.id,
      shellPath: shell.path,
      shellName: shell.name,
      shellArgs: shell.args,
      cols: size.cols,
      rows: size.rows,
      origin,
      control: origin === 'agent' ? 'agent' : 'user',
      state: 'running',
      exitCode: null,
      pid: handle.pid,
      handle,
      screen,
      serializer,
      sequence: 0,
      followers: new Set(),
      writeChain: Promise.resolve(),
      lastActivity: Date.now(),
      startedAt: Date.now(),
      closing: false,
    }
    terminals.set(id, term)

    const decoder = new StringDecoder('utf8')
    handle.output.on('data', (chunk) => {
      const text = typeof chunk === 'string' ? chunk : decoder.write(chunk)
      if (text.length === 0) return
      term.lastActivity = Date.now()
      // 终端查询（主要是 PSReadLine 的 ESC[6n 光标位置查询）由 Host 用无头屏幕的光标直接回答，
      // 不转发给 Windows Terminal：既让远端程序拿到正确坐标，也避免终端自动回包被当作用户输入。
      const pieces = []
      let rest = text
      let index
      while ((index = rest.indexOf('\x1b[6n')) !== -1) {
        if (index > 0) pieces.push({ kind: 'text', data: rest.slice(0, index) })
        pieces.push({ kind: 'cpr' })
        rest = rest.slice(index + 4)
      }
      if (rest.length > 0) pieces.push({ kind: 'text', data: rest })
      const visible = pieces.filter((piece) => piece.kind === 'text').map((piece) => piece.data).join('')
      if (visible.length > 0) {
        broadcastFrame(term, { type: 'output', sequence: ++term.sequence, data: visible })
      }
      term.writeChain = term.writeChain.then(async () => {
        for (const piece of pieces) {
          if (piece.kind === 'text') {
            await new Promise((resolve) => {
              try { term.screen.write(piece.data, resolve) } catch { resolve() }
            })
          } else if (term.state === 'running') {
            const buffer = term.screen.buffer.active
            const row = Math.min(Math.max(1, buffer.cursorY + 1), term.rows)
            const col = Math.min(Math.max(1, buffer.cursorX + 1), term.cols)
            try { await term.handle.write(`\x1b[${row};${col}R`) } catch {}
          }
        }
      })
    })
    handle.output.on('error', () => {})
    handle.done.then((outcome) => {
      if (term.state !== 'running') return
      term.state = 'exited'
      term.exitCode = outcome.exitCode
      broadcastState(term)
    }, () => {
      if (term.state !== 'running') return
      term.state = 'failed'
      broadcastState(term)
    })
    return term
  }

  const resizeTerminal = async (term, cols, rows) => {
    if (term.state !== 'running') return
    const nextCols = clampCols(cols)
    const nextRows = clampRows(rows)
    if (nextCols === term.cols && nextRows === term.rows) return
    term.cols = nextCols
    term.rows = nextRows
    try {
      await term.handle.resize(nextCols, nextRows)
      term.screen.resize(nextCols, nextRows)
    } catch {}
    broadcastState(term)
  }

  const waitSettled = async (term, quietMs = 350, timeoutMs = 12000, since = Date.now()) => {
    let sawActivity = false
    for (;;) {
      if (term.state !== 'running') return 'session_exit'
      const now = Date.now()
      if (term.lastActivity > since) sawActivity = true
      if (now - term.lastActivity >= quietMs && (sawActivity || now - since >= 1200)) return 'inferred_idle'
      if (now - since >= timeoutMs) return 'timeout'
      await sleep(40)
    }
  }

  /** 等新终端打出第一批输出并安静下来（shell 启动完成），最多等 timeoutMs。 */
  const waitForStartup = async (term, timeoutMs = 8000) => {
    const started = Date.now()
    while (Date.now() - started < timeoutMs) {
      if (term.state !== 'running') return
      if (term.lastActivity > started && Date.now() - term.lastActivity >= 200) return
      await sleep(50)
    }
  }

  const closeTerminal = async (term) => {
    if (term.closing) return
    term.closing = true
    terminals.delete(term.id)
    closeFollowers(term)
    try { await term.handle.terminate() } catch {}
    term.state = 'exited'
  }

  ctx.effect(() => async () => {
    for (const term of [...terminals.values()]) {
      await closeTerminal(term)
    }
  }, 'dsh-windows-terminal.terminals')

  /* ------------------------- 侧栏前端使用的 HTTP 接口 ------------------------- */

  const cliPath = fileURLToPath(new URL('./bin/dsh-term.mjs', import.meta.url))

  /** 从 DSH Host 启动 Windows Terminal 并让新版 TUI 客户端接入这个终端。 */
  const launchWindowsTerminal = async (term) => {
    let nodeExe
    try {
      nodeExe = await ctx.subprocess.resolveExecutable('node')
    } catch (error) {
      return { ok: false, error: `找不到 node.exe，无法启动 Windows Terminal 客户端：${error instanceof Error ? error.message : String(error)}` }
    }
    const local = process.env.LOCALAPPDATA
    const alias = local ? path.join(local, 'Microsoft', 'WindowsApps', 'wt.exe') : undefined
    const wtExe = alias !== undefined && fs.existsSync(alias) ? alias : 'wt.exe'
    // 不带 -w -1：冷启动（没有 Windows Terminal 窗口）时 -w -1 会偶发丢失 new-tab 的命令参数，
    // 只开出默认窗口；默认窗口行为在冷启动时会新建窗口，已有窗口时在最近窗口开新标签。
    const args = ['new-tab', '--title', `DSH 终端 · ${term.title}`, '--', nodeExe, cliPath, 'attach', term.id]
    const spawnOnce = () => new Promise((resolve) => {
      let settled = false
      let child
      try {
        child = spawn(wtExe, args, { detached: true, stdio: 'ignore', windowsHide: false })
      } catch (error) {
        resolve({ ok: false, error: error instanceof Error ? error.message : String(error) })
        return
      }
      child.once('error', (error) => {
        if (!settled) { settled = true; resolve({ ok: false, error: error instanceof Error ? error.message : String(error) }) }
      })
      child.once('spawn', () => {
        if (!settled) { settled = true; try { child.unref() } catch {}; resolve({ ok: true }) }
      })
      const timer = setTimeout(() => {
        if (!settled) { settled = true; try { child.unref() } catch {}; resolve({ ok: true }) }
      }, 500)
      timer.unref?.()
    })
    // Windows Terminal 冷启动时第一条 new-tab 命令偶发丢失参数（只开出默认窗口）；
    // 等本插件出现新的 follower 判断是否接入，未接入则重试一次（此时实例已热）。
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = term.followers.size
      const launched = await spawnOnce()
      if (!launched.ok) return launched
      for (let waited = 0; waited < 1600; waited += 150) {
        await sleep(150)
        if (term.followers.size > before) return { ok: true }
      }
    }
    return { ok: true }
  }

  /* ---------------------- Windows Terminal 配置文件（fragment） ---------------------- */

  const wtFragmentFile = () => path.join(
    process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'),
    'Microsoft', 'Windows Terminal', 'Fragments', 'dsh-windows-terminal', 'dsh-windows-terminal.json',
  )
  const wtFragmentInstalled = () => {
    try { return fs.existsSync(wtFragmentFile()) } catch { return false }
  }
  /** 写一个 Windows Terminal fragment：新标签页菜单出现「DSH 终端」配置，运行 dsh-term attach（无 id 时列出终端供选择）。 */
  const installWtFragment = async () => {
    let nodeExe
    try {
      nodeExe = await ctx.subprocess.resolveExecutable('node')
    } catch (error) {
      throw new Error(`找不到 node.exe，无法写入 Windows Terminal 配置：${error instanceof Error ? error.message : String(error)}`)
    }
    const file = wtFragmentFile()
    const fragment = {
      $schema: 'https://aka.ms/terminal-profiles-schema',
      profiles: [{
        name: 'DSH 终端',
        guid: '{d5b0f6e2-8a1c-4c3e-9f7a-2b6c9d1e4f52}',
        commandline: `"${nodeExe}" "${cliPath}" attach`,
        startingDirectory: os.homedir(),
        tabTitle: 'DSH 终端',
        hidden: false,
      }],
    }
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(fragment, null, 2) + '\n', 'utf8')
    return file
  }
  const removeWtFragment = () => {
    const file = wtFragmentFile()
    try { if (fs.existsSync(file)) fs.unlinkSync(file) } catch {}
    try {
      const dir = path.dirname(file)
      if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir)
    } catch {}
  }

  let webServer
  try { webServer = ctx.get('webServer') } catch {}
  if (webServer !== undefined && webServer !== null && typeof webServer.register === 'function') {
    ctx.effect(() => webServer.register({
      kind: 'prefix',
      path: '/api/wt-term',
      handler: async (req, res) => {
        try {
          const url = new URL(req.url ?? '/', 'http://dsh.local')
          const pathname = url.pathname
          const method = (req.method ?? 'GET').toUpperCase()
          if (method !== 'GET') {
            const origin = req.headers?.origin
            if (origin) {
              let same = false
              try { same = new URL(origin).host === String(req.headers?.host ?? '') } catch {}
              if (!same) { sendJson(res, 403, { ok: false, error: 'cross-origin request rejected' }); return }
            }
          }
          if (method === 'GET' && pathname === '/api/wt-term/list') {
            sendJson(res, 200, { ok: true, terminals: [...terminals.values()].map(describe) })
            return
          }
          if (method === 'GET' && pathname === '/api/wt-term/shells') {
            let shells = []
            try { shells = await detectShells() } catch {}
            sendJson(res, 200, { ok: true, shells: shells.map((s) => ({ id: s.id, name: s.name, kind: s.kind, path: s.path, args: s.args })) })
            return
          }
          if (method === 'GET' && pathname === '/api/wt-term/wt-profile') {
            sendJson(res, 200, { ok: true, installed: wtFragmentInstalled(), path: wtFragmentFile() })
            return
          }
          if (method === 'POST' && pathname === '/api/wt-term/wt-profile') {
            const body = await readJsonBody(req)
            try {
              if (body.action === 'remove') removeWtFragment()
              else await installWtFragment()
              sendJson(res, 200, { ok: true, installed: wtFragmentInstalled(), path: wtFragmentFile() })
            } catch (error) {
              sendJson(res, 200, { ok: false, error: error instanceof Error ? error.message : String(error) })
            }
            return
          }
          if (method === 'POST' && pathname === '/api/wt-term/new') {
            const body = await readJsonBody(req)
            const term = await createTerminal({
              title: typeof body.title === 'string' ? body.title : undefined,
              cwd: typeof body.cwd === 'string' && body.cwd.length > 0 ? body.cwd : defaultDirectory(undefined),
              cols: body.cols ?? 120,
              rows: body.rows ?? 29,
              origin: 'user',
              shellId: typeof body.shellId === 'string' ? body.shellId : undefined,
            })
            const launch = body.open === false ? { ok: true } : await launchWindowsTerminal(term)
            sendJson(res, 200, { ok: true, terminal: describe(term), launched: launch.ok === true, ...(launch.ok ? {} : { launchError: launch.error }) })
            return
          }
          if (method === 'POST' && pathname === '/api/wt-term/open') {
            const body = await readJsonBody(req)
            const found = findTerminal(String(body.id ?? ''))
            if (found.error !== undefined) { sendJson(res, 404, { ok: false, error: found.error }); return }
            const launch = await launchWindowsTerminal(found.term)
            sendJson(res, 200, launch.ok ? { ok: true } : { ok: false, error: launch.error })
            return
          }
          if (method === 'POST' && pathname === '/api/wt-term/close') {
            const body = await readJsonBody(req)
            const found = findTerminal(String(body.id ?? ''))
            if (found.error !== undefined) { sendJson(res, 404, { ok: false, error: found.error }); return }
            await closeTerminal(found.term)
            sendJson(res, 200, { ok: true })
            return
          }
          sendJson(res, 404, { ok: false, error: 'not found' })
        } catch (error) {
          sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
        }
      },
    }), 'dsh-windows-terminal.http')
  }

  /* -------------------------------- 模型工具 -------------------------------- */

  const render = (_args, value) => [{ type: 'text', text: String(value.text) }]

  const requireAgent = (exec) => {
    if (!exec || exec.agent === undefined || exec.agent === null) throw new Error('the wt_* terminal tools require an Agent execution context')
    return exec.agent
  }

  ctx.tools.register({
    name: 'wt_open',
    description: 'Open a new persistent terminal owned by the dsh-windows-terminal plugin (shown in Windows Terminal via the plugin\'s own clients). Returns a terminal id. State survives across tool calls; the user can type in Windows Terminal at any time to take over, and Ctrl-b h hands it back.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Optional display name for the terminal.' },
        cwd: { type: 'string', description: 'Initial working directory; relative paths resolve against the Session working directory.' },
        cols: { type: 'integer', description: 'Initial columns (default 120).' },
        rows: { type: 'integer', description: 'Initial rows (default 30).' },
        shell: { type: 'string', description: 'Optional shell id returned by wt_shells: "pwsh" (PowerShell 7), "powershell", "cmd", "git-bash", or "wsl:<distro>". Omit for the default (PowerShell 7 when available).' },
      },
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(args, exec) {
      const agent = requireAgent(exec)
      const base = defaultDirectory(agent)
      let where = base
      if (typeof args.cwd === 'string' && args.cwd.length > 0) where = path.resolve(base, args.cwd)
      const term = await createTerminal({ title: args.title, cwd: where, cols: args.cols, rows: args.rows, origin: 'agent', shellId: args.shell })
      await waitForStartup(term)
      await term.writeChain
      const page = screenPage(term, { count: 12, maxBytes: 16384 })
      return {
        id: term.id,
        text: `opened terminal ${term.id}\ntitle: ${term.title}\nshell: ${term.shellName}\npid: ${term.pid}\ncontrol: ${term.control}\ncwd: ${term.cwd}\nsize: ${term.cols}x${term.rows}${page.text.length > 0 ? `\n---\n${page.text}` : ''}`,
      }
    },
  })

  ctx.tools.register({
    name: 'wt_shells',
    description: 'List the shells available to dsh-windows-terminal on this machine (PowerShell 7, Windows PowerShell, cmd, Git Bash, WSL distros). Pass an id as wt_open\'s shell parameter.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(_args, exec) {
      requireAgent(exec)
      let shells
      try { shells = await detectShells() } catch (error) { return { text: `shell 探测失败：${error instanceof Error ? error.message : String(error)}` } }
      if (shells.length === 0) return { text: '没有发现可用的 shell' }
      const text = shells.map((s) => `${s.id.padEnd(22)} ${s.name} (${s.kind})`).join('\n')
      return { text }
    },
  })

  ctx.tools.register({
    name: 'wt_send',
    description: 'Send text to a dsh-windows-terminal terminal. Enter is submitted by default; the call waits briefly for output to go quiet and returns the rendered screen tail. Fails while the user controls the terminal (type in Windows Terminal to take over; Ctrl-b h there hands it back).',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Terminal id (or unique prefix) returned by wt_open / wt_list.' },
        text: { type: 'string', description: 'UTF-8 text to write to the terminal.' },
        submit: { type: 'boolean', description: 'Submit Enter after the text (default true). Set false for control characters or incomplete REPL input.' },
        lines: { type: 'integer', description: 'How many newest logical screen lines to return (default 60).' },
      },
      required: ['id', 'text'],
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(args, exec) {
      requireAgent(exec)
      const found = findTerminal(String(args.id))
      if (found.error !== undefined) throw new Error(found.error)
      const term = found.term
      if (term.state !== 'running') throw new Error('terminal is not running')
      if (term.control !== 'agent') throw new Error('The user has taken over this terminal; use wt_read to look, or wait until the user hands it back (Ctrl-b h in Windows Terminal).')
      const submit = args.submit !== false
      term.lastActivity = Date.now()
      const since = term.lastActivity
      await term.handle.write(String(args.text) + (submit ? '\r' : ''))
      const wait = await waitSettled(term, 350, 12000, since)
      await term.writeChain
      const page = screenPage(term, { count: args.lines ?? 60, maxBytes: 65536 })
      return {
        id: term.id,
        wait,
        text: `${page.text}\n[terminal ${term.id.slice(0, 8)} | state=${term.state} control=${term.control} wait=${wait}]`,
      }
    },
  })

  ctx.tools.register({
    name: 'wt_read',
    description: 'Read the rendered screen (including scrollback) of a dsh-windows-terminal terminal without changing control. Works whether the Agent or the user controls the terminal.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Terminal id (or unique prefix).' },
        lines: { type: 'integer', description: 'How many newest logical lines to return (default 80).' },
        offset: { type: 'integer', description: 'Logical lines to skip back from the newest line (default 0).' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(args, exec) {
      requireAgent(exec)
      const found = findTerminal(String(args.id))
      if (found.error !== undefined) throw new Error(found.error)
      const term = found.term
      await term.writeChain
      const page = screenPage(term, { count: args.lines ?? 80, offset: args.offset ?? 0, maxBytes: 65536 })
      return {
        id: term.id,
        text: `${page.text}\n[terminal ${term.id.slice(0, 8)} | state=${term.state} control=${term.control} | lines ${page.lineBegin}-${page.lineEnd} of ${page.totalLines}${page.truncated ? ' | truncated' : ''}]`,
      }
    },
  })

  ctx.tools.register({
    name: 'wt_list',
    description: 'List the persistent terminals owned by the dsh-windows-terminal plugin: id, title, state, control (agent/user), origin, size, pid and cwd.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(_args, exec) {
      requireAgent(exec)
      const all = [...terminals.values()]
      if (all.length === 0) return { text: 'no terminals' }
      const text = all.map((t) => `${t.id.slice(0, 8)}  ${t.state.padEnd(6)} ${t.control.padEnd(5)} ${t.origin.padEnd(5)} ${t.cols}x${t.rows}  ${t.title}  pid=${t.pid}  ${t.cwd}`).join('\n')
      return { text }
    },
  })

  ctx.tools.register({
    name: 'wt_signal',
    description: 'Deliver a signal (SIGINT, SIGTERM, SIGTSTP, SIGHUP) to the foreground process group of a dsh-windows-terminal terminal. Refused while the user controls the terminal.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Terminal id (or unique prefix).' },
        signal: { type: 'string', enum: ['SIGINT', 'SIGTERM', 'SIGTSTP', 'SIGHUP'], description: 'Signal to deliver.' },
      },
      required: ['id', 'signal'],
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(args, exec) {
      requireAgent(exec)
      const found = findTerminal(String(args.id))
      if (found.error !== undefined) throw new Error(found.error)
      const term = found.term
      if (term.state !== 'running') throw new Error('terminal is not running')
      if (term.control !== 'agent') throw new Error('The user has taken over this terminal; signals are refused until the user hands it back.')
      const delivered = await term.handle.signalForeground(args.signal)
      return { text: `delivered ${args.signal} to foreground process group ${delivered}` }
    },
  })

  ctx.tools.register({
    name: 'wt_close',
    description: 'Close a dsh-windows-terminal terminal and terminate its process range. Windows Terminal clients attached to it are disconnected.',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Terminal id (or unique prefix).' } },
      required: ['id'],
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(args, exec) {
      requireAgent(exec)
      const found = findTerminal(String(args.id))
      if (found.error !== undefined) throw new Error(found.error)
      await closeTerminal(found.term)
      return { text: `closed terminal ${found.term.id}` }
    },
  })

  /* ------------------------------- 本机桥接端点 ------------------------------- */

  ctx.effect(() => {
    const server = net.createServer((socket) => {
      sockets.add(socket)
      let authed = false
      let buffer = ''
      let attached = null

      const send = (message) => {
        if (!socket.destroyed) socket.write(JSON.stringify(message) + '\n')
      }

      const detach = (notify) => {
        if (attached !== null) {
          attached.followers.delete(follower)
          attached = null
        }
        if (notify) send({ op: 'detached', ok: true })
      }

      // 每个连接同时最多是一个终端的 follower；闭包挂在当前 attached 上
      let follower = null

      const handleAttach = async (arg, cols, rows) => {
        detach(false)
        const found = findTerminal(String(arg ?? ''))
        if (found.error !== undefined) {
          send({ op: 'error', message: found.error })
          return
        }
        const term = found.term
        attached = term
        const queue = []
        let live = false
        follower = (message) => {
          if (live) send(message)
          else queue.push(message)
        }
        term.followers.add(follower)
        try {
          if (Number.isFinite(cols) && Number.isFinite(rows) && cols > 0 && rows > 0) await resizeTerminal(term, cols, rows)
          await term.writeChain
          if (attached !== term) return
          send({ op: 'attached', terminalId: term.id, cols: term.cols, rows: term.rows })
          send({ op: 'frame', frame: { type: 'snapshot', sequence: term.sequence, screen: term.serializer.serialize(), info: describe(term), writable: true } })
          live = true
          for (const message of queue.splice(0)) send(message)
        } catch (error) {
          term.followers.delete(follower)
          if (attached === term) attached = null
          send({ op: 'error', message: `attach 失败：${error instanceof Error ? error.message : String(error)}` })
        }
      }

      const handle = async (message) => {
        if (!authed) {
          if (message.op === 'hello' && tokenEquals(message.token, token)) {
            authed = true
            send({ op: 'ready', bridge: 'dsh-windows-terminal', version: 2 })
          } else {
            send({ op: 'error', message: '认证失败' })
            socket.end()
          }
          return
        }
        switch (message.op) {
          case 'list': {
            send({ op: 'list', terminals: [...terminals.values()].map(describe) })
            break
          }
          case 'create': {
            try {
              const term = await createTerminal({
                title: message.title,
                cwd: typeof message.cwd === 'string' && message.cwd.length > 0 ? message.cwd : defaultDirectory(undefined),
                cols: message.cols,
                rows: message.rows,
                origin: 'user',
                shellId: typeof message.shellId === 'string' ? message.shellId : undefined,
              })
              send({ op: 'created', terminalId: term.id, info: describe(term) })
            } catch (error) {
              send({ op: 'error', message: `创建终端失败：${error instanceof Error ? error.message : String(error)}` })
            }
            break
          }
          case 'attach':
            await handleAttach(message.terminalId, Number(message.cols), Number(message.rows))
            break
          case 'input': {
            const term = attached
            if (term !== null && term.state === 'running' && typeof message.data === 'string' && message.data.length > 0) {
              // 只有人真正敲键盘/粘贴（typed !== false）才算接管；终端自动应答不改变控制权
              if (term.control === 'agent' && message.typed !== false) {
                term.control = 'user'
                broadcastState(term)
              }
              term.lastActivity = Date.now()
              void term.handle.write(message.data).catch(() => {})
            }
            break
          }
          case 'resize': {
            const term = attached
            if (term !== null) await resizeTerminal(term, Number(message.cols), Number(message.rows))
            break
          }
          case 'handBack': {
            const term = attached
            if (term === null) {
              send({ op: 'handBackResult', ok: false, error: '未连接终端' })
              break
            }
            if (term.origin !== 'agent') {
              send({ op: 'handBackResult', ok: true, outcome: 'unavailable' })
              break
            }
            if (term.state !== 'running') {
              send({ op: 'handBackResult', ok: true, outcome: 'unavailable' })
              break
            }
            if (term.control === 'agent') {
              send({ op: 'handBackResult', ok: true, outcome: 'returned' })
              break
            }
            if (message.confirmed !== true) {
              let busy = true
              try {
                const activity = await term.handle.inspectActivity()
                busy = activity?.state !== 'idle'
              } catch {}
              if (busy) {
                send({ op: 'handBackResult', ok: true, outcome: 'needs-confirmation' })
                break
              }
            }
            term.control = 'agent'
            broadcastState(term)
            send({ op: 'handBackResult', ok: true, outcome: 'returned' })
            break
          }
          case 'detach':
            detach(true)
            break
          case 'open': {
            const found = findTerminal(String(message.terminalId ?? ''))
            if (found.error !== undefined) {
              send({ op: 'openResult', ok: false, error: found.error })
              break
            }
            const launched = await launchWindowsTerminal(found.term)
            send({ op: 'openResult', ok: launched.ok === true, ...(launched.ok === true ? {} : { error: launched.error }) })
            break
          }
          case 'wtProfile': {
            const action = String(message.action ?? 'status')
            try {
              if (action === 'install') await installWtFragment()
              else if (action === 'remove') removeWtFragment()
              send({ op: 'wtProfileResult', ok: true, installed: wtFragmentInstalled(), path: wtFragmentFile() })
            } catch (error) {
              send({ op: 'wtProfileResult', ok: false, error: error instanceof Error ? error.message : String(error) })
            }
            break
          }
          case 'read': {
            const found = findTerminal(String(message.terminalId ?? ''))
            if (found.error !== undefined) {
              send({ op: 'error', message: found.error })
              break
            }
            const term = found.term
            await term.writeChain
            const page = screenPage(term, {
              count: Math.min(Math.max(1, Math.trunc(Number(message.count)) || 40), 1000),
              offset: Math.max(0, Math.trunc(Number(message.offset)) || 0),
              maxBytes: Math.min(Math.max(1024, Math.trunc(Number(message.maxBytes)) || 65536), 262144),
            })
            send({ op: 'read', terminalId: term.id, page })
            break
          }
          default:
            send({ op: 'error', message: `未知操作：${String(message.op)}` })
        }
      }

      socket.setEncoding('utf8')
      socket.on('data', (chunk) => {
        buffer += chunk
        let index
        while ((index = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, index).trim()
          buffer = buffer.slice(index + 1)
          if (line.length === 0) continue
          let message
          try {
            message = JSON.parse(line)
          } catch {
            send({ op: 'error', message: '消息不是合法 JSON' })
            continue
          }
          void handle(message).catch((error) => {
            send({ op: 'error', message: error instanceof Error ? error.message : String(error) })
          })
        }
      })
      socket.on('error', () => {})
      socket.on('close', () => {
        sockets.delete(socket)
        detach(false)
      })
    })

    server.on('error', (error) => {
      ctx.logger?.warn?.(`dsh-windows-terminal: 本地桥接服务错误：${error instanceof Error ? error.message : String(error)}`)
    })
    server.listen(0, '127.0.0.1', () => {
      try {
        fs.mkdirSync(STATE_DIR, { recursive: true })
        const address = server.address()
        const port = typeof address === 'object' && address !== null ? address.port : 0
        fs.writeFileSync(ENDPOINT_FILE, JSON.stringify({ version: 2, port, token, pid: process.pid }))
        ctx.logger?.info?.(`dsh-windows-terminal: 独立终端服务已监听 127.0.0.1:${port}`)
      } catch (error) {
        ctx.logger?.warn?.(`dsh-windows-terminal: 写入端点文件失败：${error instanceof Error ? error.message : String(error)}`)
      }
    })

    return () => {
      for (const socket of sockets) {
        try { socket.destroy() } catch {}
      }
      sockets.clear()
      try { server.close() } catch {}
      try {
        const current = JSON.parse(fs.readFileSync(ENDPOINT_FILE, 'utf8'))
        if (current && current.token === token) fs.unlinkSync(ENDPOINT_FILE)
      } catch {}
    }
  }, 'dsh-windows-terminal.bridge')
}
