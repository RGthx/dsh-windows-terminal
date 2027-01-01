#!/usr/bin/env node
/**
 * dsh-term — dsh-windows-terminal 独立持久终端的 Windows Terminal 客户端（TUI 风格）。
 * 零额外依赖，Node 18+。底部常驻状态栏 + 单键功能键，不需要学组合键前缀。
 */
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import { isUserInputSequence } from '../lib/input.mjs'

const ENDPOINT_FILE = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'dsh-windows-terminal', 'endpoint.json')

const HELP = `dsh-term — dsh-windows-terminal 插件（独立持久终端）的 Windows Terminal 客户端

用法:
  node dsh-term.mjs new [--shell <id>]
      让插件新建一个用户终端并立即在 Windows Terminal 中接入；--shell 可指定 pwsh / powershell / cmd / git-bash / wsl:<发行版>
  node dsh-term.mjs attach [终端 id 或唯一前缀]
      接入一个已存在的插件终端；省略 id 时列出终端供选择（只有一个时直接接入）
  node dsh-term.mjs list
      列出插件当前持有的终端（id 前缀、状态、控制者、归属、尺寸、标题、目录）
  node dsh-term.mjs read <终端 id 或唯一前缀> [行数]
      只读查看该终端当前屏幕（不接入、不影响控制权）
  node dsh-term.mjs open <终端 id 或唯一前缀>
      启动一个新的 Windows Terminal 窗口并接入该终端（与侧栏“打开 Windows Terminal”按钮相同）
  node dsh-term.mjs close <终端 id 或唯一前缀>
      关闭一个插件终端（与侧栏“关闭”按钮相同）
  node dsh-term.mjs doctor
      诊断：Node 版本、端点文件、桥接连接与 Host 诊断事件、Windows Terminal 配置状态
  node dsh-term.mjs wt-profile [status|install|remove]
      在 Windows Terminal 中注册/移除「DSH 终端」配置（fragment）；注册后新标签菜单里可直接打开

attach 后的按键（屏幕底部状态栏会一直显示当前可用按键）:
  F1   显示/隐藏按键帮助
  F2   把控制权交还给 Agent；若状态栏提示“交还确认”，再按一次 F2 确认
  F3   分离（不改动终端进程；可随时重新 attach）
  F5   重新接入并重绘屏幕
  （直接打字即可接管；其它按键与输入原样发给终端）`

function readEndpoint() {
  try {
    const ep = JSON.parse(fs.readFileSync(ENDPOINT_FILE, 'utf8'))
    if (!ep || !Number.isInteger(ep.port) || typeof ep.token !== 'string') throw new Error('bad endpoint')
    return ep
  } catch {
    console.error(`找不到 DSH 终端桥（${ENDPOINT_FILE}）。\n请确认 DSH 正在运行，且已安装并启用 dsh-windows-terminal 插件。`)
    process.exit(1)
  }
}

function connect() {
  return new Promise((resolve, reject) => {
    const ep = readEndpoint()
    const socket = net.connect({ host: '127.0.0.1', port: ep.port })
    let buffer = ''
    let connected = false
    let socketError = null
    const queue = []
    let waiter
    const push = (message) => {
      if (waiter) {
        const wake = waiter
        waiter = undefined
        wake({ ok: true, message })
      } else queue.push(message)
    }
    const failWaiter = (error) => {
      if (waiter) {
        const wake = waiter
        waiter = undefined
        wake({ ok: false, error })
      } else socketError = error
    }
    socket.setEncoding('utf8')
    socket.on('data', (chunk) => {
      buffer += chunk
      if (buffer.length > 64 * 1024 * 1024) {
        failWaiter(new Error('来自 DSH Host 的数据过大'))
        socket.destroy()
        return
      }
      let index
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index)
        buffer = buffer.slice(index + 1)
        if (!line.trim()) continue
        try { push(JSON.parse(line)) } catch { failWaiter(new Error('Host 返回了无法解析的消息')) }
      }
    })
    socket.on('error', (error) => {
      const wrapped = new Error(`无法连接 DSH 终端桥 127.0.0.1:${ep.port}（${error.code || error.message}）。端点文件可能已过期：请确认 DSH 正在运行且已启用 dsh-windows-terminal；可运行 dsh-term doctor 诊断。`)
      if (!connected) reject(wrapped)
      else failWaiter(wrapped)
    })
    socket.on('close', () => {
      if (connected) failWaiter(new Error('与 DSH 的连接已断开'))
    })
    socket.once('connect', () => {
      connected = true
      socket.write(JSON.stringify({ op: 'hello', token: ep.token, cliPath: fileURLToPath(import.meta.url) }) + '\n')
      const next = () => new Promise((res, rej) => {
        if (queue.length > 0) { res(queue.shift()); return }
        if (socketError) { const error = socketError; socketError = null; rej(error); return }
        if (socket.destroyed) { rej(new Error('与 DSH 的连接已断开')); return }
        waiter = (result) => { if (result.ok) res(result.message); else rej(result.error) }
      })
      resolve({
        socket,
        next,
        send: (message) => {
          if (socket.destroyed) return
          try { socket.write(JSON.stringify(message) + '\n') } catch {}
        },
      })
    })
  })
}

/** 按终端显示宽度截断（中文等宽字符近似按 2 列计）。 */
function fitWidth(text, cols) {
  let result = ''
  let width = 0
  for (const ch of text) {
    const cw = /[\u1100-\uffff]/.test(ch) ? 2 : 1
    if (width + cw > cols) break
    result += ch
    width += cw
  }
  return result
}

function printList(terminals) {
  if (!Array.isArray(terminals) || terminals.length === 0) {
    console.log('当前没有存活的插件终端。让 Agent 用 wt_open 打开一个，或运行 dsh-term new 新建一个。')
    return
  }
  console.log('ID前缀   状态   控制  来源  归属      尺寸      标题 / 目录')
  for (const t of terminals) {
    const id = String(t.id)
    const owner = String(t.owner ?? '-').padEnd(8)
    const meta = `${String(t.state).padEnd(6)} ${String(t.control).padEnd(5)} ${String(t.origin).padEnd(5)} ${owner} ${String(t.cols) + 'x' + String(t.rows)}`
    console.log(`${id.slice(0, 8)}   ${meta}  ${t.title}  @ ${t.cwd ?? ''}`)
    const info = t.ownerInfo && typeof t.ownerInfo.text === 'string'
      ? t.ownerInfo.text
      : (t.owner ? `Agent 终端 · #${t.owner}` : (t.origin === 'user' ? '用户终端（用户创建）' : 'Agent 终端'))
    console.log(`            归属: ${info}`)
  }
  console.log('\n用 dsh-term attach <ID前缀> 接入。')
}

async function listCommand() {
  const c = await connect()
  try {
    const ready = await c.next()
    if (ready.op !== 'ready') { console.error(ready.message || '握手失败'); process.exitCode = 1; return }
    c.send({ op: 'list' })
    const message = await c.next()
    if (message.op !== 'list') { console.error(message.message || 'list 失败'); process.exitCode = 1; return }
    printList(message.terminals)
  } finally {
    c.socket.end()
  }
}

async function readCommand(arg, countArg) {
  if (!arg) { console.error('用法：dsh-term read <终端 id 或唯一前缀> [行数]'); process.exit(1) }
  const c = await connect()
  try {
    const ready = await c.next()
    if (ready.op !== 'ready') { console.error(ready.message || '握手失败'); process.exitCode = 1; return }
    c.send({ op: 'read', terminalId: arg, count: Number(countArg) || 40 })
    for (;;) {
      const m = await c.next()
      if (m.op === 'read') { console.log(m.page.text); return }
      if (m.op === 'error') { console.error(m.message || '读取失败'); process.exitCode = 1; return }
    }
  } finally {
    c.socket.end()
  }
}

async function openCommand(arg) {
  if (!arg) { console.error('用法：dsh-term open <终端 id 或唯一前缀>'); process.exit(1) }
  const c = await connect()
  try {
    const ready = await c.next()
    if (ready.op !== 'ready') { console.error(ready.message || '握手失败'); process.exitCode = 1; return }
    c.send({ op: 'open', terminalId: arg })
    for (;;) {
      const m = await c.next()
      if (m.op === 'openResult') {
        if (m.ok) console.log('已打开 Windows Terminal 窗口')
        else { console.error(m.error || '打开失败'); process.exitCode = 1 }
        return
      }
      if (m.op === 'error') { console.error(m.message || '打开失败'); process.exitCode = 1; return }
    }
  } finally {
    c.socket.end()
  }
}

async function closeCommand(arg) {
  if (!arg) { console.error('用法：dsh-term close <终端 id 或唯一前缀>'); process.exit(1) }
  const c = await connect()
  try {
    const ready = await c.next()
    if (ready.op !== 'ready') { console.error(ready.message || '握手失败'); process.exitCode = 1; return }
    c.send({ op: 'close', terminalId: arg })
    for (;;) {
      const m = await c.next()
      if (m.op === 'closeResult') {
        if (m.ok) console.log(`已关闭终端 ${String(m.terminalId).slice(0, 8)}`)
        else { console.error(m.error || '关闭失败'); process.exitCode = 1 }
        return
      }
      if (m.op === 'error') { console.error(m.message || '关闭失败'); process.exitCode = 1; return }
    }
  } finally {
    c.socket.end()
  }
}

async function wtProfileCommand(action) {
  const c = await connect()
  try {
    const ready = await c.next()
    if (ready.op !== 'ready') { console.error(ready.message || '握手失败'); process.exitCode = 1; return }
    c.send({ op: 'wtProfile', action: action || 'status' })
    for (;;) {
      const m = await c.next()
      if (m.op === 'wtProfileResult') {
        if (!m.ok) { console.error(m.error || '操作失败'); process.exitCode = 1; return }
        console.log(`${m.installed ? '已注册' : '未注册'}：${m.path}`)
        if (m.installed) console.log('重启 Windows Terminal 后，新标签页下拉菜单里会出现「DSH 终端」配置。')
        return
      }
      if (m.op === 'error') { console.error(m.message || '操作失败'); process.exitCode = 1; return }
    }
  } finally {
    c.socket.end()
  }
}

async function doctorCommand() {
  let ok = true
  console.log(`     CLI: ${fileURLToPath(import.meta.url)}`)
  const nodeMajor = Number(process.versions.node.split('.')[0])
  console.log(`${nodeMajor >= 18 ? 'OK  ' : 'FAIL'} Node: ${process.version}（要求 >= 18）`)
  if (nodeMajor < 18) ok = false
  console.log(`${process.platform === 'win32' ? 'OK  ' : 'FAIL'} 平台: ${process.platform} ${process.arch}`)
  if (process.platform !== 'win32') ok = false
  let endpoint
  try {
    endpoint = JSON.parse(fs.readFileSync(ENDPOINT_FILE, 'utf8'))
    if (!endpoint || !Number.isInteger(endpoint.port) || typeof endpoint.token !== 'string') throw new Error('endpoint.json 格式不正确')
    console.log(`OK   端点文件: ${ENDPOINT_FILE}（127.0.0.1:${endpoint.port}）`)
  } catch (error) {
    console.log(`FAIL 端点文件: ${ENDPOINT_FILE} 不可用（${error instanceof Error ? error.message : String(error)}）。请确认 DSH 正在运行且已启用 dsh-windows-terminal`)
    process.exitCode = 1
    return
  }
  let c
  try {
    c = await connect()
    const ready = await c.next()
    if (!ready || ready.op !== 'ready') throw new Error(ready?.message || '握手失败')
    console.log(`OK   终端桥: 已连接（${ready.bridge} v${ready.version}）`)
  } catch (error) {
    console.log(`FAIL 终端桥: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
    return
  }
  try {
    c.send({ op: 'diagnostics' })
    const m = await c.next()
    if (m.op === 'diagnostics' && m.data) {
      const d = m.data
      console.log(`OK   Host: pid=${d.pid}，node=${d.node}，终端数=${d.terminalCount}，已运行 ${d.uptimeSec}s`)
      if (d.http) {
        if (d.http.registered) console.log(`OK   面板 HTTP 接口: 已注册 /api/wt-term（${d.http.source || 'unknown'}）`)
        else {
          ok = false
          console.log(`FAIL 面板 HTTP 接口: 未注册${d.http.error ? '（' + d.http.error + '）' : ''}${d.http.source ? '（' + d.http.source + '）' : ''}`)
        }
      }
      if (d.debugLogFile) console.log(`     调试日志（DSH_WT_DEBUG 已开启）: ${d.debugLogFile}`)
      const entries = Array.isArray(d.diagnostics) ? d.diagnostics : []
      console.log(`     最近诊断事件（${entries.length}）:`)
      if (entries.length === 0) console.log('       (无)')
      for (const entry of entries.slice(-10)) {
        console.log(`       ${entry.t}  ${entry.event}${entry.detail ? '  ' + entry.detail : ''}`)
      }
    } else if (m.op === 'error') {
      console.log(`     无法读取 Host 诊断：${m.message || '未知错误'}（Host 可能还是旧版本）`)
    }
    c.send({ op: 'wtProfile', action: 'status' })
    for (;;) {
      const w = await c.next()
      if (w.op === 'wtProfileResult') {
        if (w.ok) console.log(`${w.installed ? 'OK  ' : 'WARN'} Windows Terminal 配置: ${w.installed ? '已注册' : '未注册（可选；需要时运行 dsh-term wt-profile install）'}${w.path ? ' ' + w.path : ''}`)
        else console.log(`WARN Windows Terminal 配置: ${w.error || '检查失败'}`)
        break
      }
      if (w.op === 'error') { console.log(`WARN Windows Terminal 配置: ${w.message || '检查失败'}`); break }
    }
  } catch (error) {
    console.log(`FAIL 诊断信息读取: ${error instanceof Error ? error.message : String(error)}`)
    ok = false
  } finally {
    c.socket.end()
  }
  console.log(ok ? '\n结论：基础连接正常。' : '\n结论：发现需要处理的问题（见上）。')
  if (!ok) process.exitCode = 1
}

/** attach 不带参数时：列出插件终端并让用户选一个（供 Windows Terminal 的「DSH 终端」配置文件使用）。 */
async function pickTerminalId() {
  const c = await connect()
  let list = []
  try {
    const ready = await c.next()
    if (ready.op !== 'ready') { console.error(ready.message || '握手失败'); process.exit(1) }
    c.send({ op: 'list' })
    const message = await c.next()
    if (message.op !== 'list') { console.error(message.message || 'list 失败'); process.exit(1) }
    list = Array.isArray(message.terminals) ? message.terminals : []
  } finally {
    c.socket.end()
  }
  if (list.length === 0) {
    console.error('当前没有存活的插件终端。可在 DSH 侧栏「Windows 终端」面板点“新建终端”，或运行 dsh-term new。')
    process.exit(1)
  }
  if (list.length === 1) return String(list[0].id)
  if (!process.stdin.isTTY) {
    const running = list.find((t) => t.state === 'running')
    if (running !== undefined) return String(running.id)
    console.error('没有可接入的运行中终端。')
    process.exit(1)
  }
  console.log('选择要接入的 DSH 终端：')
  list.forEach((t, i) => {
    const ctl = t.control === 'agent' ? 'Agent 控制中' : '你已接管'
    console.log(`  ${i + 1}) ${t.title}  [${t.state} · ${ctl}]  #${String(t.id).slice(0, 8)}  ${t.cwd || ''}`)
  })
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  const answer = (await rl.question('输入编号或 id 前缀（直接回车取消）: ')).trim()
  rl.close()
  if (answer.length === 0) { console.error('已取消'); process.exit(0) }
  if (/^\d+$/.test(answer)) {
    const picked = list[Number(answer) - 1]
    if (picked === undefined) { console.error('编号无效'); process.exit(1) }
    return String(picked.id)
  }
  return answer
}

const FKEYS = [
  // xterm (ESC O P..S / ESC [ 11~..15~) 与 Windows ConPTY 默认的 ESC [ [ A..E 都接受
  ['F1', ['\x1bOP', '\x1b[11~', '\x1b[[A']],
  ['F2', ['\x1bOQ', '\x1b[12~', '\x1b[[B']],
  ['F3', ['\x1bOR', '\x1b[13~', '\x1b[[C']],
  ['F4', ['\x1bOS', '\x1b[14~', '\x1b[[D']],
  ['F5', ['\x1b[15~', '\x1b[[E']],
]

async function attachCommand(arg, createNew = false, shellId) {
  if (!arg && !createNew) arg = await pickTerminalId()
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error('attach 需要在交互式终端（如 Windows Terminal）中运行。')
    process.exit(1)
  }
  const c = await connect()
  const first = await c.next().catch(() => undefined)
  if (!first || first.op !== 'ready') { console.error(first?.message || 'DSH 终端桥握手失败'); process.exit(1) }

  const out = process.stdout
  /** 远端终端占满 (rows-1) 行，最底一行留给本客户端的状态栏。 */
  const remoteSize = () => ({ cols: Math.max(2, out.columns || 120), rows: Math.max(1, (out.rows || 30) - 1) })

  if (createNew) {
    const d = remoteSize()
    c.send({ op: 'create', cols: d.cols, rows: d.rows, cwd: process.cwd(), ...(shellId ? { shellId } : {}) })
    const created = await c.next().catch(() => undefined)
    if (!created || created.op !== 'created') { console.error(created?.message || '创建终端失败'); process.exit(1) }
    arg = created.terminalId
  }

  let terminalId = arg
  let active = false
  let finished = false
  let exited = false
  let writable = false
  let control = 'agent'
  let origin = 'agent'
  let pendingConfirm = false
  let detachRequested = false
  let helpOpen = false
  let snapshotSize = { cols: 0, rows: 0 }
  let flashText = ''
  let flashTimer
  let resizeTimer
  let pending = Buffer.alloc(0)

  const titleText = () => {
    if (pendingConfirm) return 'DSH 终端 · 按 F2 确认交还'
    if (origin === 'user') return 'DSH 终端 · 用户终端'
    if (exited) return 'DSH 终端 · 已退出'
    return control === 'user' ? 'DSH 终端 · 你已接管（F2交还）' : 'DSH 终端 · Agent 控制中'
  }
  const setTitle = () => { if (active) out.write('\x1b]0;' + titleText() + '\x07') }

  const statusText = () => {
    if (flashText) return ` ${flashText} `
    if (helpOpen) return ' F1 关闭帮助 | F2 交还Agent | F3 分离 | F5 重绘 | 直接打字即可接管 '
    if (pendingConfirm) return ' 交还确认：前台有程序在运行或无法判断，再按 F2 确认交还 | F3 分离 '
    if (exited) return ' 终端已退出 '
    if (origin === 'user') return ' 用户终端 · 直接打字操作 | F3 分离 | F5 重绘 | F1 帮助 '
    if (control === 'user') return ' 你已接管 · F2 交还Agent | F3 分离 | F5 重绘 | F1 帮助 '
    return ' Agent 控制中 · 直接输入即可接管 | F3 分离 | F5 重绘 | F1 帮助 '
  }
  const drawBar = () => {
    if (!active) return
    const cols = out.columns || 120
    const rows = out.rows || 30
    const text = fitWidth(statusText(), Math.max(1, cols))
    out.write(`\x1b7\x1b[${rows};1H\x1b[2K\x1b[7m${text}\x1b[0m\x1b8`)
  }
  const flash = (text) => {
    if (!active) return
    clearTimeout(flashTimer)
    flashText = text
    drawBar()
    flashTimer = setTimeout(() => { flashText = ''; drawBar() }, 2600)
  }

  const restore = () => {
    clearTimeout(flashTimer)
    clearTimeout(resizeTimer)
    try { process.stdin.setRawMode(false) } catch {}
    process.stdin.pause()
    process.stdin.off('data', onInput)
    out.off('resize', onResize)
    if (active) out.write('\x1b[0m\x1b[r\x1b[?1049l')
  }
  const finish = (message) => {
    if (finished) return
    finished = true
    restore()
    try { c.socket.destroy() } catch {}
    if (message) console.log(message)
    process.exit(0)
  }
  const enter = () => {
    if (active) return
    active = true
    out.write('\x1b[?1049h\x1b[2J\x1b[H')
    process.stdin.setRawMode(true)
    process.stdin.resume()
    process.stdin.on('data', onInput)
    out.on('resize', onResize)
  }
  const requestAttach = () => {
    const d = remoteSize()
    c.send({ op: 'attach', terminalId, cols: d.cols, rows: d.rows })
  }
  const onResize = () => {
    if (!active || finished) return
    clearTimeout(resizeTimer)
    resizeTimer = setTimeout(() => { if (active && !finished) requestAttach() }, 150)
  }
  const sendInput = (buf, typed = true) => {
    if (finished || buf.length === 0) return
    c.send({ op: 'input', data: buf.toString('utf8'), typed })
  }
  const sendHandBack = (confirmed) => { c.send({ op: 'handBack', confirmed }) }

  const handleKey = (name) => {
    if (name === 'F1') { helpOpen = !helpOpen; drawBar() }
    else if (name === 'F2') { if (pendingConfirm) sendHandBack(true); else sendHandBack(false) }
    else if (name === 'F3') { detachRequested = true; c.send({ op: 'detach' }) }
    else if (name === 'F5') { pendingConfirm = false; helpOpen = false; requestAttach() }
    else if (name === 'F4') { /* 预留 */ }
  }
  const matchFunctionKey = (buf) => {
    for (const [name, seqs] of FKEYS) {
      for (const seq of seqs) {
        if (buf.length >= seq.length && buf.toString('latin1', 0, seq.length) === seq) return { name, length: seq.length }
      }
    }
    return null
  }
  function onInput(chunk) {
    if (finished) return
    pending = Buffer.concat([pending, Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')])
    for (;;) {
      if (pending.length === 0) return
      if (pending[0] !== 0x1b) {
        let i = pending.indexOf(0x1b, 1)
        if (i === -1) i = pending.length
        sendInput(pending.subarray(0, i))
        pending = pending.subarray(i)
        continue
      }
      // ESC 开头：先识别被本客户端截获的功能键（完整序列）
      const hit = matchFunctionKey(pending)
      if (hit) {
        pending = pending.subarray(hit.length)
        handleKey(hit.name)
        if (finished) return
        continue
      }
      if (pending.length === 1) return // 等 ESC 序列的剩余字节
      const second = pending[1]
      if (second === 0x5d || second === 0x50 || second === 0x5f || second === 0x5e) {
        // OSC（ESC ]，BEL 或 ST 结束）与 DCS/APC/PM（ESC P/_/^，ST 结束）：终端应答，绝不算用户输入
        let end = -1
        for (let i = 2; i < pending.length; i++) {
          if (pending[i] === 0x07 && second === 0x5d) { end = i + 1; break }
          if (pending[i] === 0x1b) {
            if (i + 1 >= pending.length) return // 可能是 ST（ESC \）的前半，等后续字节
            if (pending[i + 1] === 0x5c) { end = i + 2; break }
          }
        }
        if (end === -1) {
          if (pending.length > 8192) { sendInput(pending.subarray(0, 1), false); pending = pending.subarray(1); continue }
          return
        }
        sendInput(pending.subarray(0, end), false)
        pending = pending.subarray(end)
        continue
      }
      if (second === 0x5b) { // CSI: ESC [ params* final
        let i = 2
        while (i < pending.length && pending[i] >= 0x20 && pending[i] < 0x40) i++
        if (i >= pending.length) return // 不完整的 CSI，等后续字节
        const end = i + 1
        const seq = pending.subarray(0, end)
        const text = seq.toString('latin1')
        if (text === '\x1b[M') { // 旧式 X10 鼠标：后面还跟 3 个字节
          if (pending.length < end + 3) return
          sendInput(pending.subarray(0, end + 3), false)
          pending = pending.subarray(end + 3)
          continue
        }
        // 若命中功能键已在前面处理；未命中的完整 CSI 原样转发；只有用户按键才算 typed
        sendInput(seq, isUserInputSequence(text))
        pending = pending.subarray(end)
        continue
      }
      if (second === 0x4f) { // SS3: ESC O <final>
        if (pending.length < 3) return
        sendInput(pending.subarray(0, 3), true)
        pending = pending.subarray(3)
        continue
      }
      // 其它 ESC 序列：先转发 ESC，后续字节照常处理；连着的两个 ESC 视为终端应答碎片，不算用户输入
      sendInput(pending.subarray(0, 1), second !== 0x1b)
      pending = pending.subarray(1)
      continue
    }
  }

  const d0 = remoteSize()
  c.send({ op: 'attach', terminalId, cols: d0.cols, rows: d0.rows })

  for (;;) {
    let m
    try {
      m = await c.next()
    } catch {
      finish('[DSH] 与 DSH 的连接已断开。')
      break
    }
    if (m.op === 'attached') {
      if (m.terminalId) terminalId = m.terminalId
      enter()
      continue
    }
    if (m.op === 'error') {
      if (!active) { console.error(m.message || 'attach 失败'); process.exitCode = 1; c.socket.destroy(); break }
      flash(m.message || '出错')
      continue
    }
    if (m.op === 'frame') {
      const f = m.frame
      if (f.type === 'snapshot') {
        writable = f.writable
        control = f.info.control
        origin = f.info.origin
        exited = f.info.state !== 'running'
        pendingConfirm = false
        snapshotSize = { cols: f.info.cols, rows: f.info.rows }
        const rows = out.rows || 30
        out.write(`\x1b[1;${Math.max(1, rows - 1)}r\x1b[2J\x1b[1;1H` + f.screen)
        drawBar()
        setTitle()
        if (exited) { finish(`[DSH] 终端已退出（exit code ${f.info.exitCode}）。`); break }
      } else if (f.type === 'output') {
        out.write(f.data)
        drawBar()
      } else if (f.type === 'state') {
        writable = f.writable
        control = f.info.control
        origin = f.info.origin
        exited = f.info.state !== 'running'
        setTitle()
        drawBar()
        if (exited) { finish(`[DSH] 终端已退出（exit code ${f.info.exitCode}）。`); break }
        if (f.info.cols !== snapshotSize.cols || f.info.rows !== snapshotSize.rows) requestAttach()
      } else if (f.type === 'ack' && f.refusal) {
        writable = false
        flash('只读：控制权不在本窗口')
      }
      continue
    }
    if (m.op === 'handBackResult') {
      if (!m.ok) flash(m.error || '交还失败')
      else if (m.outcome === 'needs-confirmation') { pendingConfirm = true; drawBar(); setTitle() }
      else if (m.outcome === 'returned') { pendingConfirm = false; flash('已交还给 Agent'); setTitle() }
      else { flash('当前终端不能交还（用户终端归你所有）') }
      continue
    }
    if (m.op === 'detached') {
      finish(detachRequested ? '[已从 DSH 终端分离。可随时用 dsh-term attach 重新接入。]' : '[DSH 终端连接已结束。]')
      break
    }
    if (m.op === 'closed') {
      finish(m.error ? `[DSH] 连接结束：${m.error}` : '[DSH] 终端连接已结束。')
      break
    }
  }
  if (process.exitCode) process.exit(process.exitCode)
}

async function main() {
  const [, , command, ...rest] = process.argv
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    console.log(HELP)
  } else if (command === 'list' || command === 'ls') {
    await listCommand()
  } else if (command === 'new') {
    let shellId
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--shell' && rest[i + 1] !== undefined) { shellId = rest[i + 1]; i++ }
      else if (rest[i].startsWith('--shell=')) shellId = rest[i].slice('--shell='.length)
    }
    await attachCommand(undefined, true, shellId)
  } else if (command === 'attach') {
    await attachCommand(rest[0])
  } else if (command === 'read' || command === 'peek') {
    await readCommand(rest[0], rest[1])
  } else if (command === 'open') {
    await openCommand(rest[0])
  } else if (command === 'close') {
    await closeCommand(rest[0])
  } else if (command === 'doctor') {
    await doctorCommand()
  } else if (command === 'wt-profile') {
    await wtProfileCommand(rest[0])
  } else {
    console.error(`未知命令：${command}\n`)
    console.log(HELP)
    process.exitCode = 1
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
