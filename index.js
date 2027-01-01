/**
 * dsh-windows-terminal — 独立持久终端插件（Windows Terminal 前端）。
 *
 * 不依赖内置持久终端插件，也不使用终端控制器的会话/控制权：
 *  - 自己通过 ctx.subprocess.spawnTerminal 启动并持有 PTY；
 *  - 自己用 @xterm/headless 维护可读屏幕；
 *  - 自己实现“打字即接管 / 交还 Agent”的控制权规则；
 *  - 自己向模型注册 wt_open / wt_shells / wt_send / wt_wait / wt_read / wt_list / wt_signal / wt_close；
 *  - 按 Agent 会话归属终端并生成用户可读标签（对话标题、主/子智能体、同父序号）；
 *  - 在 127.0.0.1 开临时端口 + 随机令牌，供 Windows Terminal 侧 dsh-term 客户端与侧栏 HTTP 接口使用。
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
import { splitCpr, visibleText } from './lib/cpr.mjs'
import { decideWait, isEchoOnly, lastContentLine, lastLineIsPrompt, WAIT_DEFAULTS } from './lib/wait.mjs'
import { ownerKey, ownerShort, terminalAccess } from './lib/ownership.mjs'
import { formatOwnerLabel } from './lib/owner-label.mjs'

const require = createRequire(import.meta.url)
const { Terminal } = require('@xterm/headless')
const { SerializeAddon } = require('@xterm/addon-serialize')

export const inject = ['subprocess', 'tools', 'workingDirectory']

const STATE_DIR = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'dsh-windows-terminal')
const ENDPOINT_FILE = path.join(STATE_DIR, 'endpoint.json')

const MAX_COLS = 500
const MAX_ROWS = 300
const SCROLLBACK = 4000
const MAX_BRIDGE_LINE = 2 * 1024 * 1024
const MAX_SOCKET_BACKLOG = 4 * 1024 * 1024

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

function screenLines(term) {
  const buffer = term.screen.buffer.active
  return renderLines(buffer, 0, lastContentRow(buffer) + 1)
}

function screenPage(term, options) {
  return pageLines(screenLines(term), options)
}

/** 屏幕上“可见内容 + 光标位置”的轻量指纹：只有它变化才说明有新的可见输出或回显。 */
function screenSignature(term) {
  const buffer = term.screen.buffer.active
  const last = lastContentRow(buffer)
  const line = buffer.getLine(last)
  return `${last}:${line ? line.translateToString(true) : ''}:${buffer.cursorX}:${buffer.cursorY}`
}

/* --------------------------------- 插件体 --------------------------------- */

export function apply(ctx) {
  if (!ctx.subprocess || typeof ctx.subprocess.spawnTerminal !== 'function') {
    throw new Error('dsh-windows-terminal requires a DSH host with ctx.subprocess.spawnTerminal (tested with DSH 0.4.0-rc.2)')
  }
  const DIAG_LIMIT = 200
  const diagnostics = []
  const debugFlag = process.env.DSH_WT_DEBUG
  const debugLogFile = typeof debugFlag === 'string' && debugFlag.length > 0 && debugFlag !== '0' && debugFlag.toLowerCase() !== 'false'
    ? path.join(STATE_DIR, 'debug.log')
    : ''
  /** 记录诊断事件到内存环形缓冲；设置 DSH_WT_DEBUG=1 时同时追加到 state 目录的 debug.log（NDJSON）。 */
  const diag = (event, detail) => {
    const entry = { t: new Date().toISOString(), event }
    if (detail !== undefined) entry.detail = detail instanceof Error ? (detail.message || String(detail)) : String(detail)
    diagnostics.push(entry)
    if (diagnostics.length > DIAG_LIMIT) diagnostics.shift()
    if (debugLogFile !== '') {
      try {
        fs.mkdirSync(STATE_DIR, { recursive: true })
        fs.appendFileSync(debugLogFile, JSON.stringify(entry) + '\n')
      } catch {}
    }
    return entry
  }
  const token = crypto.randomBytes(24).toString('hex')
  const sockets = new Set()
  const terminals = new Map()
  const claimedPids = new Set()

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

  /**
   * 兜底获取终端 shell 的 PID：实测 DSH 0.4.0-rc.2 的 spawnTerminal 句柄可能返回 pid=0
   * （inspectForeground 也随之无效），但真正的 shell 是本 Host 进程的直接子进程。
   * 用系统进程表查本进程下新出现且未被认领的 shell 子进程（按创建时间从新到旧）。
   */
  const discoverChildPid = async (shellPath, timeoutMs = 2500) => {
    if (process.platform !== 'win32') return null
    const systemRoot = process.env.SystemRoot ?? 'C:\\Windows'
    const bundled = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const powershellExe = fs.existsSync(bundled) ? bundled : 'powershell.exe'
    const wanted = path.basename(shellPath).toLowerCase()
    const deadline = Date.now() + timeoutMs
    const script = "$ErrorActionPreference='SilentlyContinue'; Get-CimInstance Win32_Process -Filter \"ParentProcessId=" + process.pid + "\" | Where-Object { $_.Name -match '^(pwsh|powershell|cmd|bash|sh|wsl)\\.exe$' } | Sort-Object CreationDate -Descending | ForEach-Object { \"$($_.ProcessId)`t$($_.Name)\" }"
    for (;;) {
      const children = await new Promise((resolve) => {
        execFile(powershellExe, ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', timeout: 5000, windowsHide: true }, (error, stdout) => {
          if (error) { resolve([]); return }
          const rows = String(stdout ?? '').split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0).map((line) => {
            const [pidText, name] = line.split(/\t/)
            return { pid: Number(pidText), name: String(name ?? '').toLowerCase() }
          }).filter((entry) => Number.isInteger(entry.pid) && entry.pid > 0)
          resolve(rows)
        })
      })
      const free = children.filter((entry) => !claimedPids.has(entry.pid))
      const exact = free.filter((entry) => entry.name === wanted)
      const pool = exact.length > 0 ? exact : free
      if (pool.length > 0) return pool[0].pid
      if (Date.now() >= deadline) return null
      await sleep(200)
    }
  }

  /**
   * 对话标题：主会话/侧对话用自身标题；子代理归属到其所属的顶层对话（沿 parentSession 往上找根会话标题，
   * 找不到根标题时退回最近的标题）。标题来自 DSH 的 sessionTitle 服务（纯日志投影，不进模型输入）。
   */
  const resolveDialogueTitle = (session) => {
    if (!session) return null
    let title = null
    try {
      const sessionTitle = ctx.get('sessionTitle')
      const sessions = ctx.get('sessions')
      let cursor = session
      const seen = new Set()
      for (let depth = 0; depth < 8 && cursor; depth++) {
        const own = sessionTitle?.get?.(cursor)?.title
        if (typeof own === 'string' && own.trim().length > 0) title = own.trim()
        const header = cursor.header
        if (!header || header.origin !== 'subagent') break
        const parentId = header.parentSession
        if (parentId === undefined || parentId === null) break
        const key = String(parentId)
        if (seen.has(key)) break
        seen.add(key)
        const parent = sessions?.get?.(key)
        if (!parent || parent === cursor) break
        cursor = parent
      }
    } catch {}
    return title
  }

  /** 在 wt_open 时抓取调用方 Agent 的可读归属（名称、父子、对话标题），之后按 ownerId 快照显示。 */
  const readOwnerMeta = (agent) => {
    const meta = { agent: null, parent: null, origin: null, title: null, depth: null, parentSessionId: null, siblingIndex: null, siblingCount: null }
    if (!agent) return meta
    let pathDepth = null
    try {
      const names = ctx.get('subagents')?.namesOf?.(agent)
      if (names && typeof names.self === 'string' && names.self.length > 0) meta.agent = names.self
      if (names && typeof names.parent === 'string' && names.parent.length > 0) meta.parent = names.parent
      if (names && typeof names.self === 'string' && names.self.length > 0) pathDepth = names.self.split('/').length
    } catch (error) {
      diag('owner-names-failed', error)
    }
    try {
      const header = agent.session?.header
      if (header?.origin) meta.origin = header.origin
      if (header?.parentSession) meta.parentSessionId = String(header.parentSession)
      if (Number.isInteger(header?.delegationDepth) && header.delegationDepth > 0) meta.depth = header.delegationDepth
      else if (header?.origin === 'subagent') meta.depth = Number.isInteger(pathDepth) && pathDepth > 0 ? pathDepth : 1
      const title = resolveDialogueTitle(agent.session)
      if (title !== null) meta.title = title
    } catch (error) {
      diag('owner-meta-failed', error)
    }
    return meta
  }

  /** 父会话子代理目录的短期缓存（800ms），用于同级序号排序与计数。 */
  const siblingCache = new Map()
  const listDirectSiblings = async (parentSessionId, useCache = true) => {
    const subagents = ctx.get('subagents')
    if (!subagents || typeof subagents.listDescendants !== 'function') return null
    const cached = siblingCache.get(parentSessionId)
    if (useCache && cached && Date.now() - cached.at < 800) return cached.siblings
    const entries = await subagents.listDescendants(parentSessionId)
    const siblings = entries.filter((entry) => String(entry.parentId) === String(parentSessionId))
    siblingCache.set(parentSessionId, { at: Date.now(), siblings })
    return siblings
  }

  /**
   * 计算“同父下当前拥有终端的子代理”序号（1/3、2/3…）：只统计当前终端列表里出现的同级子代理，
   * 排序按父会话 subagentCatalog（创建顺序）优先、找不到目录项时按终端创建时间。
   * 不直接使用完整目录下标，因为目录包含历史上已结束的子代理。
   */
  const refreshSiblingOrdinals = async (terms) => {
    const groups = new Map()
    for (const term of terms) {
      const meta = term.ownerMeta
      if (!meta || meta.origin !== 'subagent' || !meta.parentSessionId) continue
      if (!groups.has(meta.parentSessionId)) groups.set(meta.parentSessionId, [])
      groups.get(meta.parentSessionId).push(term)
    }
    for (const [parentSessionId, group] of groups) {
      try {
        const siblings = await listDirectSiblings(parentSessionId, true)
        const catalogOrder = new Map()
        if (Array.isArray(siblings)) {
          siblings.forEach((entry, index) => catalogOrder.set(String(entry.id), index))
        }
        // 按 ownerId 聚合：同一子代理可能开多个终端，只算一个序号。
        const owners = new Map()
        for (const term of group) {
          const ownerId = String(term.ownerId)
          if (!owners.has(ownerId)) owners.set(ownerId, { ownerId, firstAt: term.startedAt ?? 0, terms: [] })
          owners.get(ownerId).terms.push(term)
          owners.get(ownerId).firstAt = Math.min(owners.get(ownerId).firstAt, term.startedAt ?? Date.now())
        }
        const ordered = [...owners.values()].sort((a, b) => {
          const ai = catalogOrder.has(a.ownerId) ? catalogOrder.get(a.ownerId) : Number.MAX_SAFE_INTEGER
          const bi = catalogOrder.has(b.ownerId) ? catalogOrder.get(b.ownerId) : Number.MAX_SAFE_INTEGER
          return ai !== bi ? ai - bi : a.firstAt - b.firstAt
        })
        const count = ordered.length
        ordered.forEach((owner, index) => {
          for (const term of owner.terms) {
            term.ownerMeta.siblingIndex = index + 1
            term.ownerMeta.siblingCount = count
          }
        })
      } catch (error) {
        diag('owner-siblings-failed', error)
      }
    }
  }

  /** 列表/侧栏每次读取时，对仍存活的归属会话刷新一次标题（应对自动标题稍后生成或用户重命名）。 */
  const refreshOwnerMeta = (term) => {
    const meta = term.ownerMeta
    if (!meta || !term.ownerId) return meta
    try {
      const session = ctx.get('sessions')?.get?.(term.ownerId)
      if (session) {
        const title = resolveDialogueTitle(session)
        if (title !== null) meta.title = title
        const header = session.header
        if (Number.isInteger(header?.delegationDepth) && header.delegationDepth > 0) meta.depth = header.delegationDepth
      }
    } catch {}
    return meta
  }

  const ownerInfoFor = (term) => {
    if (term.origin !== 'agent') return formatOwnerLabel({ userOwned: true })
    const meta = refreshOwnerMeta(term)
    const known = meta !== null && meta !== undefined && (meta.agent !== null || meta.title !== null || meta.origin === 'subagent')
    return formatOwnerLabel({ ...(meta ?? {}), known, short: ownerShort(term.ownerId) })
  }

  const describe = (term) => {
    const ownerInfo = ownerInfoFor(term)
    return {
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
      owner: ownerInfo.short,
      ownerInfo,
      control: term.control,
    }
  }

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

  const createTerminal = async ({ title, cwd, cols, rows, origin = 'agent', shellId, ownerId = null, ownerMeta = null }) => {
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
    // handle.pid 是首选；某些传输/包装层不转发这个只读属性（实测为 undefined/0）时，
    // 退回 inspectForeground() 的进程组号——Windows 上 DSH 把它实现为 shell 的 PID。
    let pid = Number.isFinite(handle.pid) && handle.pid > 0 ? handle.pid : null
    let pidSource = pid === null ? null : 'handle.pid'
    let foregroundProbe
    if (pid === null && typeof handle.inspectForeground === 'function') {
      try {
        foregroundProbe = await handle.inspectForeground()
        const groupId = foregroundProbe?.processGroupId
        if (Number.isFinite(groupId) && groupId > 0) {
          pid = groupId
          pidSource = 'inspectForeground'
        }
      } catch (error) {
        diag('pid-probe-failed', error)
      }
    }
    if (pid === null) {
      const discovered = await discoverChildPid(shell.path)
      if (discovered !== null) {
        pid = discovered
        pidSource = 'process-tree'
      }
    }
    if (pid !== null) claimedPids.add(pid)
    if (pid === null) {
      const protoKeys = Object.getPrototypeOf(handle) ? Object.getOwnPropertyNames(Object.getPrototypeOf(handle)) : []
      diag('terminal-pid-unavailable', `handle.pid=${String(handle.pid)} ownKeys=${Object.keys(handle).join('|')} protoKeys=${protoKeys.join('|')} foreground=${JSON.stringify(foregroundProbe ?? null)}`)
    } else {
      diag('terminal-opened', `${id.slice(0, 8)} pid=${pid} source=${pidSource}`)
    }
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
      ownerId: ownerId === undefined || ownerId === null ? null : String(ownerId),
      ownerMeta: ownerMeta === undefined || ownerMeta === null ? null : ownerMeta,
      control: origin === 'agent' ? 'agent' : 'user',
      state: 'running',
      exitCode: null,
      pid,
      handle,
      screen,
      serializer,
      sequence: 0,
      cprCarry: '',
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
      // 终端查询（主要是 PSReadLine 的 ESC[6n 光标位置查询）由 Host 用无头屏幕的光标直接回答，
      // 不转发给 Windows Terminal：既让远端程序拿到正确坐标，也避免终端自动回包被当作用户输入。
      // 查询可能跨 chunk：splitCpr 把仍是 ESC[6n 前缀的块尾留在 cprCarry，等下一块拼起来再判断。
      const { pieces, carry } = splitCpr(term.cprCarry, text)
      term.cprCarry = carry
      if (pieces.length === 0) return // 只有被扣留的前缀，等下一块
      const visible = visibleText(pieces)
      if (visible.length > 0) {
        // 纯光标查询不算“屏幕活动”；是否真的出现新输出/回显由 screenSignature 判断。
        term.lastActivity = Date.now()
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
      }).catch(() => {})
    })
    handle.output.on('error', () => {})
    handle.done.then((outcome) => {
      if (term.state !== 'running') return
      term.state = 'exited'
      term.exitCode = outcome.exitCode
      if (term.pid !== null) claimedPids.delete(term.pid)
      diag('terminal-exit', `${term.id.slice(0, 8)} code=${outcome.exitCode}`)
      broadcastState(term)
    }, (error) => {
      if (term.state !== 'running') return
      term.state = 'failed'
      diag('terminal-failed', error)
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

  const clampWaitTimeout = (value, fallback) => {
    const number = Number(value)
    if (!Number.isFinite(number)) return fallback
    return Math.min(Math.max(100, Math.trunc(number)), 300000)
  }

  /**
   * 等待终端稳定，判定规则见 lib/wait.mjs 的 decideWait。
   *  - mode 'send'   wt_send 用：必须见到发送后的新输出；只看到命令回显时继续等提示符。
   *  - mode 'settle' wt_wait 默认：当前已安静或前台忙即返回，提示符优先。
   *  - mode 'prompt' wt_wait until=prompt：只等提示符（或退出/超时）。
   */
  const waitSettled = async (term, options = {}) => {
    const mode = options.mode ?? 'send'
    const timeoutMs = options.timeoutMs ?? 12000
    const started = Date.now()
    const baseline = options.baseline
    for (;;) {
      if (term.state !== 'running') return 'session_exit'
      await term.writeChain
      let activity = 'unknown'
      try {
        const observed = await term.handle.inspectActivity()
        if (observed && (observed.state === 'busy' || observed.state === 'idle')) activity = observed.state
      } catch {}
      const lines = screenLines(term)
      const sawActivity = baseline !== undefined && screenSignature(term) !== baseline
      const decision = decideWait({
        running: true,
        mode,
        now: Date.now(),
        waitStartedAt: started,
        lastActivity: term.lastActivity,
        sawActivity,
        activity,
        promptReady: lastLineIsPrompt(term.shellId, lines),
        echoOnly: mode === 'send' && options.echoText !== undefined ? isEchoOnly(lines, options.echoText) : false,
        quietMs: WAIT_DEFAULTS.quietMs,
        promptQuietMs: WAIT_DEFAULTS.promptQuietMs,
        busyQuietMs: WAIT_DEFAULTS.busyQuietMs,
        noActivityMs: WAIT_DEFAULTS.noActivityMs,
        timeoutMs,
      })
      if (decision.done) return decision.result
      await sleep(60)
    }
  }

  /**
   * 等新终端就绪：优先识别 shell 提示符；提示符识别不到时退回“首批输出后安静 500ms”。
   * 返回 prompt / quiet / exit / timeout。
   */
  const waitForStartup = async (term, timeoutMs = 8000) => {
    const started = Date.now()
    while (Date.now() - started < timeoutMs) {
      if (term.state !== 'running') return 'exit'
      await term.writeChain
      const now = Date.now()
      const lines = screenLines(term)
      if (lastLineIsPrompt(term.shellId, lines) && now - term.lastActivity >= 150) return 'prompt'
      // 只有屏幕真的出现了内容，才把“安静”当作启动完成；纯 ANSI 控制序列（清屏、隐藏光标）期间屏幕仍为空。
      if (lastContentLine(lines).trim().length > 0 && now - term.lastActivity >= 500) return 'quiet'
      await sleep(60)
    }
    return 'timeout'
  }

  const closeTerminal = async (term) => {
    if (term.closing) return
    term.closing = true
    terminals.delete(term.id)
    if (term.pid !== null) claimedPids.delete(term.pid)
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
  // Host 模块 URL 在某些场景（从本地 link 切换为远端安装、未重启 Host）可能仍指向旧目录；
  // CLI 连接时会上报自己的实际脚本路径，优先使用该存在的路径来启动终端 / 写 WT fragment。
  let preferredCliPath = ''
  const isUsableCliPath = (candidate) => {
    try {
      return typeof candidate === 'string' && candidate.length > 0
        && path.basename(candidate).toLowerCase() === 'dsh-term.mjs'
        && fs.existsSync(candidate)
    } catch { return false }
  }
  const effectiveCliPath = () => (isUsableCliPath(preferredCliPath) ? preferredCliPath : cliPath)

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
    const clientScript = effectiveCliPath()
    if (!isUsableCliPath(clientScript)) {
      return { ok: false, error: `找不到终端客户端脚本：${clientScript}。请运行已安装副本的 dsh-term 或重新安装插件。` }
    }
    // 不带 -w -1：冷启动（没有 Windows Terminal 窗口）时 -w -1 会偶发丢失 new-tab 的命令参数，
    // 只开出默认窗口；默认窗口行为在冷启动时会新建窗口，已有窗口时在最近窗口开新标签。
    const args = ['new-tab', '--title', `DSH 终端 · ${term.title}`, '--', nodeExe, clientScript, 'attach', term.id]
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
    const clientScript = effectiveCliPath()
    if (!isUsableCliPath(clientScript)) {
      throw new Error(`找不到终端客户端脚本：${clientScript}。请运行已安装副本的 dsh-term 或重新安装插件。`)
    }
    const file = wtFragmentFile()
    const fragment = {
      $schema: 'https://aka.ms/terminal-profiles-schema',
      profiles: [{
        name: 'DSH 终端',
        guid: '{d5b0f6e2-8a1c-4c3e-9f7a-2b6c9d1e4f52}',
        commandline: `"${nodeExe}" "${clientScript}" attach`,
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

  const httpState = { registered: false, error: null, source: null }
  const registerHttp = (server, ownerCtx, source) => {
    httpState.source = source
    if (server === undefined || server === null || typeof server.register !== 'function') {
      httpState.registered = false
      httpState.error = 'webServer 服务不可用'
      diag('http-routes-unavailable', `source=${source}`)
      return
    }
    ownerCtx.effect(() => {
      try {
        const dispose = server.register({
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
            await refreshSiblingOrdinals([...terminals.values()])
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
        })
        httpState.registered = true
        httpState.error = null
        diag('http-routes-registered', '/api/wt-term')
        return () => {
          try { if (typeof dispose === 'function') dispose() } catch {}
          httpState.registered = false
        }
      } catch (error) {
        httpState.registered = false
        httpState.error = error instanceof Error ? error.message : String(error)
        diag('http-routes-failed', error)
        return () => {}
      }
    }, 'dsh-windows-terminal.http')
  }
  if (typeof ctx.inject === 'function') {
    try {
      // 插件加载可能早于 webServer 就绪；用 Cordis 注入等待服务出现后再挂路由。
      ctx.inject(['webServer'], (scope) => {
        const server = scope.webServer ?? (typeof scope.get === 'function' ? scope.get('webServer') : undefined)
        registerHttp(server, scope, 'inject')
      })
    } catch (error) {
      diag('http-inject-failed', error)
    }
  } else {
    let webServer
    try { webServer = ctx.get('webServer') } catch {}
    registerHttp(webServer, ctx, 'get')
  }

  /* -------------------------------- 模型工具 -------------------------------- */

  const render = (_args, value) => [{ type: 'text', text: String(value.text) }]

  const requireAgent = (exec) => {
    if (!exec || exec.agent === undefined || exec.agent === null) throw new Error('the wt_* terminal tools require an Agent execution context')
    return exec.agent
  }

  const accessError = (term, access, action) => {
    if (access.reason === 'other-agent') {
      return new Error(`terminal ${term.id.slice(0, 8)} belongs to another Agent session (owner=${ownerShort(term.ownerId) ?? 'unknown'}); only wt_read/wt_wait/wt_list are allowed from this session`)
    }
    if (access.reason === 'user-owned') {
      return new Error(`terminal ${term.id.slice(0, 8)} is owned by the user; Agents can only wt_read/wt_wait/wt_list it${action === 'close' ? ' (close it from the DSH sidebar or run dsh-term close)' : ''}`)
    }
    return new Error(`terminal ${term.id.slice(0, 8)} is not accessible`)
  }

  const assertTerminalAccess = (term, exec, action) => {
    const access = terminalAccess(term, ownerKey(requireAgent(exec)))
    if (action === 'close' ? access.closable : access.writable) return
    throw accessError(term, access, action)
  }

  ctx.tools.register({
    name: 'wt_open',
    description: 'Open a new persistent terminal owned by the calling Agent session (shown in Windows Terminal via the plugin\'s own clients). Returns a terminal id. State survives across tool calls; only the Agent session that opened it can write, signal or close it - other Agent sessions may wt_read/wt_wait/wt_list it. The user can type in Windows Terminal at any time to take over, and pressing F2 there hands control back to the Agent (if the status bar asks to confirm, F2 again). Reports ready=prompt (shell prompt detected), ready=quiet (output settled but prompt not recognized) or ready=timeout (still starting; try wt_read/wt_wait).',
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
      const ownerId = ownerKey(agent)
      const ownerMeta = ownerId === null ? null : readOwnerMeta(agent)
      const base = defaultDirectory(agent)
      let where = base
      if (typeof args.cwd === 'string' && args.cwd.length > 0) where = path.resolve(base, args.cwd)
      const term = await createTerminal({ title: args.title, cwd: where, cols: args.cols, rows: args.rows, origin: 'agent', shellId: args.shell, ownerId, ownerMeta })
      const ready = await waitForStartup(term)
      await term.writeChain
      const page = screenPage(term, { count: 12, maxBytes: 16384 })
      return {
        id: term.id,
        text: `opened terminal ${term.id}\ntitle: ${term.title}\nshell: ${term.shellName}\npid: ${term.pid ?? 'unknown'}\ncontrol: ${term.control}\ncwd: ${term.cwd}\nsize: ${term.cols}x${term.rows}\nready: ${ready}${page.text.length > 0 ? `\n---\n${page.text}` : ''}`,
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
    description: 'Send text to a dsh-windows-terminal terminal. Enter is submitted by default. Waits for the command to settle and returns the rendered screen tail; the wait value tells you what happened: wait=prompt means the shell prompt is back (command finished, including after a delay with no output); wait=inferred_idle means output went quiet without a recognized prompt (e.g. Read-Host or ssh asking for input - read the screen); wait=busy means output paused while a foreground program is still running; wait=no_output means nothing came back within the grace period; wait=timeout means it was still unsettled when timeoutMs elapsed (use wt_wait to keep waiting, optionally until=prompt, or wt_read). Fails while the user controls the terminal (the user types in Windows Terminal to take over; pressing F2 there hands control back to the Agent, F2 again if asked to confirm).',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Terminal id (or unique prefix) returned by wt_open / wt_list.' },
        text: { type: 'string', description: 'UTF-8 text to write to the terminal.' },
        submit: { type: 'boolean', description: 'Submit Enter after the text (default true). Set false for control characters or incomplete REPL input.' },
        lines: { type: 'integer', description: 'How many newest logical screen lines to return (default 60).' },
        timeoutMs: { type: 'integer', description: 'How long to wait for the command to settle, in milliseconds (default 12000, max 300000). Returns earlier once the wait result is known.' },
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
      assertTerminalAccess(term, exec, 'write')
      if (term.state !== 'running') throw new Error('terminal is not running')
      if (term.control !== 'agent') throw new Error('The user has taken over this terminal; use wt_read to look, or wait until the user hands it back (press F2 in the attached Windows Terminal client; if asked to confirm, F2 again).')
      const submit = args.submit !== false
      const text = String(args.text)
      const timeoutMs = clampWaitTimeout(args.timeoutMs, 12000)
      const baseline = screenSignature(term)
      await term.handle.write(text + (submit ? '\r' : ''))
      const wait = await waitSettled(term, { mode: 'send', timeoutMs, baseline, echoText: submit ? text : undefined })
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
    name: 'wt_wait',
    description: 'Wait for a dsh-windows-terminal terminal without writing to it. until="settled" (default) returns as soon as the terminal is quiet: wait=prompt (shell prompt returned), wait=inferred_idle (quiet but prompt not recognized), or wait=busy (a foreground program is still running but its output paused). until="prompt" is meant for long-running commands: it waits until a recognized shell prompt returns (wait=prompt), the terminal exits (wait=session_exit), or timeoutMs elapses (wait=timeout); use it after wt_send returned wait=timeout or wait=busy when you need the command to finish. Read-only: it works while the user controls the terminal and never changes control. Returns the rendered screen tail.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Terminal id (or unique prefix).' },
        until: { type: 'string', enum: ['settled', 'prompt'], description: 'What to wait for: "settled" (default) or "prompt" (recognized shell prompt returned, for long-running commands).' },
        timeoutMs: { type: 'integer', description: 'Maximum wait in milliseconds (default 15000, max 300000).' },
        lines: { type: 'integer', description: 'How many newest logical screen lines to return (default 60).' },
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
      const timeoutMs = clampWaitTimeout(args.timeoutMs, 15000)
      const mode = args.until === 'prompt' ? 'prompt' : 'settle'
      const wait = await waitSettled(term, { mode, timeoutMs })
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
    description: 'Read the rendered screen (including scrollback) of a dsh-windows-terminal terminal without changing control. Works whether the Agent or the user controls the terminal, and on terminals opened by other Agent sessions.',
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
    description: 'List the persistent terminals owned by the dsh-windows-terminal plugin: id, title, state, control (agent/user), origin, owner (opening Agent session prefix; "-" for user terminals), size, pid and cwd. Each terminal also includes a readable "归属" line such as 对话「<conversation title>」· 主智能体 lead · #<short id> or 子智能体 <name>（父 <parent>）, or 用户终端（用户创建）; conversation titles and agent/subagent names come from DSH session metadata, with the short id only as fallback. Read-only terminals of other Agent sessions and user terminals are included.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(_args, exec) {
      requireAgent(exec)
      const all = [...terminals.values()]
      if (all.length === 0) return { text: 'no terminals' }
      await refreshSiblingOrdinals(all)
      // 注意：这里遍历的是原始 term（字段为 ownerId / ownerMeta），不是 describe() 的结果，归属信息用 ownerInfoFor 现算。
      const lines = []
      for (const t of all) {
        const info = ownerInfoFor(t)
        lines.push(`${t.id.slice(0, 8)}  ${t.state.padEnd(6)} ${t.control.padEnd(5)} ${t.origin.padEnd(5)} owner=${(info.short ?? '-').padEnd(8)} ${t.cols}x${t.rows}  ${t.title}  pid=${t.pid ?? 'unknown'}  ${t.cwd}`)
        lines.push(`    归属: ${info.text}`)
      }
      const text = lines.join('\n')
      return { text }
    },
  })

  ctx.tools.register({
    name: 'wt_signal',
    description: 'Deliver a signal (SIGINT, SIGTERM, SIGTSTP, SIGHUP) to the foreground process group of a dsh-windows-terminal terminal. Refused while the user controls the terminal, and on user terminals or terminals opened by another Agent session.',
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
      assertTerminalAccess(term, exec, 'write')
      if (term.state !== 'running') throw new Error('terminal is not running')
      if (term.control !== 'agent') throw new Error('The user has taken over this terminal; signals are refused until the user hands it back.')
      const delivered = await term.handle.signalForeground(args.signal)
      return { text: `delivered ${args.signal} to foreground process group ${delivered}` }
    },
  })

  ctx.tools.register({
    name: 'wt_close',
    description: 'Close a dsh-windows-terminal terminal opened by the calling Agent session and terminate its process range. Windows Terminal clients attached to it are disconnected. Terminals opened by other Agent sessions or by the user are refused (use wt_read/wt_wait on them; the user can close them from the DSH sidebar or dsh-term close).',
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
      assertTerminalAccess(found.term, exec, 'close')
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
        if (socket.destroyed) return
        if (socket.writableLength > MAX_SOCKET_BACKLOG) {
          diag('slow-client-dropped', `backlog=${socket.writableLength} bytes`)
          try { socket.destroy() } catch {}
          return
        }
        try {
          socket.write(JSON.stringify(message) + '\n')
        } catch (error) {
          diag('socket-write-failed', error)
          try { socket.destroy() } catch {}
        }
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
          diag('attach-failed', error)
          send({ op: 'error', message: `attach 失败：${error instanceof Error ? error.message : String(error)}` })
        }
      }

      const handle = async (message) => {
        if (!authed) {
          if (message.op === 'hello' && tokenEquals(message.token, token)) {
            authed = true
            if (isUsableCliPath(message.cliPath)) preferredCliPath = message.cliPath
            send({ op: 'ready', bridge: 'dsh-windows-terminal', version: 2 })
          } else {
            send({ op: 'error', message: '认证失败' })
            socket.end()
          }
          return
        }
        switch (message.op) {
          case 'list': {
            await refreshSiblingOrdinals([...terminals.values()])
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
              void term.handle.write(message.data).catch((error) => diag('input-write-failed', error))
            }
            break
          }
          case 'close': {
            const found = findTerminal(String(message.terminalId ?? ''))
            if (found.error !== undefined) {
              send({ op: 'closeResult', ok: false, error: found.error })
              break
            }
            await closeTerminal(found.term)
            send({ op: 'closeResult', ok: true, terminalId: found.term.id })
            break
          }
          case 'diagnostics': {
            send({
              op: 'diagnostics',
              data: {
                bridge: 'dsh-windows-terminal',
                bridgeVersion: 2,
                node: process.version,
                pid: process.pid,
                uptimeSec: Math.round(process.uptime()),
                terminalCount: terminals.size,
                debugLogFile: debugLogFile || null,
                http: { registered: httpState.registered, error: httpState.error, source: httpState.source },
                diagnostics: diagnostics.slice(-50),
              },
            })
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
        if (buffer.length > MAX_BRIDGE_LINE && buffer.indexOf('\n') === -1) {
          diag('bridge-line-too-large', `pending=${buffer.length} bytes`)
          send({ op: 'error', message: '消息过大' })
          try { socket.destroy() } catch {}
          return
        }
        let index
        while ((index = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, index).trim()
          buffer = buffer.slice(index + 1)
          if (line.length === 0) continue
          if (line.length > MAX_BRIDGE_LINE) {
            diag('bridge-line-too-large', `line=${line.length} bytes`)
            send({ op: 'error', message: '消息过大' })
            try { socket.destroy() } catch {}
            return
          }
          let message
          try {
            message = JSON.parse(line)
          } catch (error) {
            diag('bridge-bad-json', error)
            send({ op: 'error', message: '消息不是合法 JSON' })
            continue
          }
          void handle(message).catch((error) => {
            diag('bridge-handler-failed', error)
            send({ op: 'error', message: error instanceof Error ? error.message : String(error) })
          })
        }
        if (buffer.length > MAX_BRIDGE_LINE) {
          diag('bridge-line-too-large', `tail=${buffer.length} bytes`)
          send({ op: 'error', message: '消息过大' })
          try { socket.destroy() } catch {}
        }
      })
      socket.on('error', (error) => { diag('socket-error', error) })
      socket.on('close', () => {
        sockets.delete(socket)
        detach(false)
      })
    })

    server.on('error', (error) => {
      diag('bridge-server-error', error)
      ctx.logger?.warn?.(`dsh-windows-terminal: 本地桥接服务错误：${error instanceof Error ? error.message : String(error)}`)
    })
    server.listen(0, '127.0.0.1', () => {
      let tempFile = ''
      try {
        fs.mkdirSync(STATE_DIR, { recursive: true })
        const address = server.address()
        const port = typeof address === 'object' && address !== null ? address.port : 0
        // 先写临时文件再原子替换，避免 CLI 读到半截 endpoint.json。
        tempFile = `${ENDPOINT_FILE}.${process.pid}.tmp`
        fs.writeFileSync(tempFile, JSON.stringify({ version: 2, port, token, pid: process.pid }), { mode: 0o600 })
        fs.renameSync(tempFile, ENDPOINT_FILE)
        tempFile = ''
        ctx.logger?.info?.(`dsh-windows-terminal: 独立终端服务已监听 127.0.0.1:${port}`)
      } catch (error) {
        if (tempFile !== '') { try { fs.unlinkSync(tempFile) } catch {} }
        diag('endpoint-write-failed', error)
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
      } catch (error) {
        if (error && error.code !== 'ENOENT') diag('endpoint-cleanup-failed', error)
      }
    }
  }, 'dsh-windows-terminal.bridge')
}
