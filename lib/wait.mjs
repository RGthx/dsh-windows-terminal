/**
 * 等待判定的纯逻辑：给定终端可观察状态，决定 wt_send / wt_wait 是否已经可以返回。
 * 不读时钟、不接触终端或进程，方便用假时钟做确定性测试。
 *
 * wait 结果的含义：
 *  - prompt          识别到 shell 提示符已返回，命令已完成
 *  - inferred_idle   输出已经安静，但没识别到提示符（例如 Read-Host / ssh 等交互提示）
 *  - busy            前台仍有进程在跑，但输出暂时安静（例如等待授权的 git push）
 *  - no_output       发出输入后宽限期内什么输出都没有回来
 *  - timeout         超时仍未稳定
 *  - session_exit    终端进程已经退出
 */
export const WAIT_DEFAULTS = Object.freeze({
  quietMs: 500,
  promptQuietMs: 150,
  busyQuietMs: 600,
  noActivityMs: 1500,
})

const PROMPT_GLYPHS = /[❯➜λ»]\s*$/u

export function promptKind(shellId) {
  if (shellId === 'pwsh' || shellId === 'powershell') return 'powershell'
  if (shellId === 'cmd') return 'cmd'
  if (shellId === 'git-bash' || (typeof shellId === 'string' && shellId.startsWith('wsl:'))) return 'posix'
  return 'generic'
}

/** 渲染后的逻辑行里最后一条非空行。 */
export function lastContentLine(lines) {
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index]
    if (typeof line === 'string' && line.trim().length > 0) return line
  }
  return ''
}

/** 单行文本是否以 shell 提示符结尾（各 shell 识别默认提示符与常见符号型主题）。 */
export function isPromptLine(shellId, raw) {
  const line = String(raw ?? '').replace(/\s+$/u, '')
  if (line.length === 0) return false
  const kind = promptKind(shellId)
  if (kind === 'powershell') {
    return /\bPS\s*[^>]*>$/u.test(line) || /^[A-Za-z]:\\[^>]*>$/u.test(line) || PROMPT_GLYPHS.test(line)
  }
  if (kind === 'cmd') return /^(?:[A-Za-z]:\\[^>]*)?>$/u.test(line)
  if (kind === 'posix') return /[$#%>]$/u.test(line) || PROMPT_GLYPHS.test(line)
  return /[>$#%]$/u.test(line) || PROMPT_GLYPHS.test(line)
}

export function lastLineIsPrompt(shellId, lines) {
  return isPromptLine(shellId, lastContentLine(lines))
}

/**
 * 屏幕最后一条非空行是否只是对刚发送文本的回显（没有任何额外输出/提示符）。
 * 例如 PowerShell 的 `PS C:\x> Start-Sleep 2; echo done`。
 */
export function isEchoOnly(lines, sentText) {
  if (typeof sentText !== 'string' || sentText.length === 0) return false
  const parts = sentText.split(/\r?\n/).filter((part) => part.trim().length > 0)
  if (parts.length === 0) return false
  const typed = parts[parts.length - 1].replace(/\s+$/u, '')
  if (typed.length === 0) return false
  const line = lastContentLine(lines).replace(/\s+$/u, '')
  return line.length >= typed.length && line.endsWith(typed)
}

/**
 * @param {object} state
 * @param {boolean} state.running
 * @param {number} state.now 当前时间
 * @param {number} state.waitStartedAt 本次 wait 开始时间（超时基准）
 * @param {number} state.lastActivity 最后一次可见输出的时间
 * @param {boolean} state.sawActivity 本次 wait 开始后是否出现过可见输出
 * @param {'busy'|'idle'|'unknown'} state.activity 终端前台活动（Windows 上 idle 罕见）
 * @param {boolean} state.promptReady 屏幕最后一条非空行是否为 shell 提示符
 * @param {boolean} [state.echoOnly] 最后一行是否只是命令回显（仅 send 模式有意义）
 * @param {'send'|'settle'|'prompt'} [state.mode]
 * @param {number} [state.quietMs]
 * @param {number} [state.promptQuietMs]
 * @param {number} [state.busyQuietMs]
 * @param {number} [state.noActivityMs]
 * @param {number} [state.timeoutMs]
 * @returns {{ done: boolean, result?: 'prompt'|'inferred_idle'|'busy'|'no_output'|'timeout'|'session_exit' }}
 */
export function decideWait(state) {
  const mode = state.mode ?? 'send'
  const quietMs = state.quietMs ?? WAIT_DEFAULTS.quietMs
  const promptQuietMs = state.promptQuietMs ?? WAIT_DEFAULTS.promptQuietMs
  const busyQuietMs = state.busyQuietMs ?? WAIT_DEFAULTS.busyQuietMs
  const noActivityMs = state.noActivityMs ?? WAIT_DEFAULTS.noActivityMs
  const timeoutMs = state.timeoutMs ?? 12000
  const quiet = Math.max(0, state.now - state.lastActivity)
  const waited = Math.max(0, state.now - state.waitStartedAt)
  const sawActivity = state.sawActivity === true
  const activity = state.activity === 'busy' || state.activity === 'idle' ? state.activity : 'unknown'
  const promptReady = state.promptReady === true
  const echoOnly = state.echoOnly === true

  if (state.running === false) return { done: true, result: 'session_exit' }

  // 1. 提示符回来且 quiet 足够 → 命令完成。send 模式必须见过新输出，避免把发送前的旧提示符当结果。
  if (promptReady && activity !== 'busy' && quiet >= promptQuietMs && (mode !== 'send' || sawActivity)) {
    return { done: true, result: 'prompt' }
  }

  // 2. send 模式发出输入后什么输出都没回来（例如密码提示关闭回显）：避免无谓等到超时。
  if (mode === 'send' && !sawActivity && waited >= noActivityMs) {
    return { done: true, result: activity === 'busy' ? 'busy' : 'no_output' }
  }

  // 3. 前台有进程且已经安静：如实返回 busy，让 Agent 决定继续 wt_wait 还是 wt_read。
  if (activity === 'busy' && mode !== 'prompt') {
    if ((sawActivity || mode !== 'send') && quiet >= busyQuietMs) return { done: true, result: 'busy' }
  }

  // 4. 没有等提示符的场景才使用“安静”兜底。
  if (mode !== 'prompt') {
    if (activity === 'idle') {
      if ((sawActivity || mode !== 'send') && quiet >= quietMs) return { done: true, result: 'inferred_idle' }
    } else if (activity === 'unknown') {
      if (mode === 'settle') {
        if (quiet >= quietMs) return { done: true, result: 'inferred_idle' }
      } else if (sawActivity && quiet >= quietMs && !echoOnly) {
        // 有额外输出（不是只有命令回显）但没识别到提示符：例如 Read-Host 的提问行。
        // 只有回显时继续等提示符，这样 Start-Sleep 之类的“先安静、后出结果”不会被提前返回。
        return { done: true, result: 'inferred_idle' }
      }
    }
  }

  if (waited >= timeoutMs) return { done: true, result: 'timeout' }
  return { done: false }
}
