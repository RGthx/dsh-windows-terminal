import test from 'node:test'
import assert from 'node:assert/strict'
import {
  WAIT_DEFAULTS,
  decideWait,
  isEchoOnly,
  isPromptLine,
  lastContentLine,
  lastLineIsPrompt,
  promptKind,
} from '../lib/wait.mjs'

const base = (over = {}) => ({
  running: true,
  mode: 'send',
  now: 2000,
  waitStartedAt: 1000,
  lastActivity: 1800,
  sawActivity: true,
  activity: 'unknown',
  promptReady: false,
  echoOnly: false,
  timeoutMs: 12000,
  ...over,
})

test('提示符识别：PowerShell / cmd / Git Bash / WSL 默认提示符', () => {
  assert.equal(isPromptLine('pwsh', '(base) PS C:\\Users\\rgthx> '), true)
  assert.equal(isPromptLine('pwsh', 'PS>'), true)
  assert.equal(isPromptLine('powershell', 'C:\\Windows\\System32>'), true)
  assert.equal(isPromptLine('pwsh', 'PS C:\\> Start-Sleep 2; echo done'), false)
  assert.equal(isPromptLine('cmd', 'C:\\Users\\rgthx>'), true)
  assert.equal(isPromptLine('cmd', '>'), true)
  assert.equal(isPromptLine('cmd', 'some output >'), false)
  assert.equal(isPromptLine('git-bash', '$ '), true)
  assert.equal(isPromptLine('git-bash', 'rgthx@host MINGW64 /c/Users/rgthx$ '), true)
  assert.equal(isPromptLine('git-bash', '$ echo hi'), false)
  assert.equal(isPromptLine('wsl:Ubuntu-24.04', 'rgthx@host:/mnt/c/Users$ '), true)
  assert.equal(isPromptLine('wsl:Ubuntu-24.04', 'root@host:/# '), true)
  assert.equal(isPromptLine('pwsh', 'hello world'), false)
  assert.equal(isPromptLine('pwsh', ''), false)
  assert.equal(promptKind('wsl:docker-desktop'), 'posix')
  assert.equal(lastContentLine(['a', '', '  ']), 'a')
  assert.equal(lastLineIsPrompt('pwsh', ['old', '(base) PS C:\\x> ']), true)
})

test('isEchoOnly：只有命令回显才算，额外输出/提示符都不算', () => {
  assert.equal(isEchoOnly(['(base) PS C:\\x> Start-Sleep 2; echo done'], 'Start-Sleep 2; echo done'), true)
  assert.equal(isEchoOnly(['(base) PS C:\\x> Start-Sleep 2; echo done', ''], 'Start-Sleep 2; echo done'), true)
  assert.equal(isEchoOnly(['(base) PS C:\\x> Start-Sleep 2; echo done', 'done'], 'Start-Sleep 2; echo done'), false)
  assert.equal(isEchoOnly(['(base) PS C:\\x>'], 'echo hi'), false)
  assert.equal(isEchoOnly(['foo', 'line one', 'line two'], 'line one\nline two'), true)
  assert.equal(isEchoOnly(['(base) PS C:\\x>'], ''), false)
})

test('send：提示符回来且已安静 → prompt', () => {
  const decision = decideWait(base({ promptReady: true, now: 2000, lastActivity: 1800 }))
  assert.deepEqual(decision, { done: true, result: 'prompt' })
})

test('send：发送前的旧提示符不算结果（必须见过新输出）', () => {
  const early = decideWait(base({ promptReady: true, sawActivity: false, now: 1300, lastActivity: 1150 }))
  assert.equal(early.done, false)
  const later = decideWait(base({ promptReady: true, sawActivity: false, now: 2500, lastActivity: 2350 }))
  assert.deepEqual(later, { done: true, result: 'no_output' })
})

test('send：只看到命令回显时继续等提示符（Start-Sleep 场景）', () => {
  const quiet = decideWait(base({ echoOnly: true, sawActivity: true, now: 5000, lastActivity: 1100, waitStartedAt: 1000 }))
  assert.equal(quiet.done, false)
  const prompt = decideWait(base({ echoOnly: false, promptReady: true, now: 5200, lastActivity: 5000, waitStartedAt: 1000 }))
  assert.deepEqual(prompt, { done: true, result: 'prompt' })
})

test('send：有额外输出但没有提示符（Read-Host 场景）→ 安静后 inferred_idle', () => {
  const decision = decideWait(base({ echoOnly: false, sawActivity: true, now: 1800, lastActivity: 1250, waitStartedAt: 1000 }))
  assert.deepEqual(decision, { done: true, result: 'inferred_idle' })
})

test('send：submit=false 时不强等提示符，安静后返回', () => {
  const decision = decideWait(base({ echoOnly: false, sawActivity: true, now: 1800, lastActivity: 1250, waitStartedAt: 1000 }))
  assert.deepEqual(decision, { done: true, result: 'inferred_idle' })
})

test('send：没有任何输出 → no_output', () => {
  const waiting = decideWait(base({ sawActivity: false, now: 2000, waitStartedAt: 1000, lastActivity: 1000 }))
  assert.equal(waiting.done, false)
  const decision = decideWait(base({ sawActivity: false, now: 2500, waitStartedAt: 1000, lastActivity: 1000 }))
  assert.deepEqual(decision, { done: true, result: 'no_output' })
})

test('send：前台忙且安静 → busy；忙时不把类似提示符的输出当完成', () => {
  const decision = decideWait(base({ activity: 'busy', now: 2500, lastActivity: 1700, promptReady: true }))
  assert.deepEqual(decision, { done: true, result: 'busy' })
  const notYet = decideWait(base({ activity: 'busy', now: 2200, lastActivity: 1900, promptReady: true }))
  assert.equal(notYet.done, false)
})

test('send：忙且输出暂停后恢复，等提示符 → prompt', () => {
  const busy = decideWait(base({ activity: 'busy', now: 2500, lastActivity: 1700, waitStartedAt: 0 }))
  assert.equal(busy.result, 'busy')
  const done = decideWait(base({ activity: 'unknown', promptReady: true, now: 3010, lastActivity: 2800, waitStartedAt: 0 }))
  assert.deepEqual(done, { done: true, result: 'prompt' })
})

test('send：长时间无输出但只有回显 → 超时而不是错误地报 idle', () => {
  const decision = decideWait(base({ echoOnly: true, now: 13001, waitStartedAt: 1000, lastActivity: 1100, timeoutMs: 12000 }))
  assert.deepEqual(decision, { done: true, result: 'timeout' })
})

test('send：活动为 idle（权威空闲）时安静后返回 inferred_idle', () => {
  const decision = decideWait(base({ activity: 'idle', echoOnly: true, now: 1700, lastActivity: 1200, waitStartedAt: 1000 }))
  assert.deepEqual(decision, { done: true, result: 'inferred_idle' })
})

test('settle：当前已安静即返回；提示符优先', () => {
  assert.deepEqual(decideWait(base({ mode: 'settle', now: 5000, waitStartedAt: 5000, lastActivity: 4000 })), { done: true, result: 'inferred_idle' })
  assert.deepEqual(decideWait(base({ mode: 'settle', promptReady: true, now: 5000, waitStartedAt: 5000, lastActivity: 4800, sawActivity: false })), { done: true, result: 'prompt' })
  assert.deepEqual(decideWait(base({ mode: 'settle', activity: 'busy', now: 5000, waitStartedAt: 5000, lastActivity: 4300, sawActivity: false })), { done: true, result: 'busy' })
  assert.equal(decideWait(base({ mode: 'settle', activity: 'busy', now: 5000, waitStartedAt: 5000, lastActivity: 4800 })).done, false)
})

test('prompt 模式：只认提示符，busy/安静/超时都不算完成', () => {
  assert.equal(decideWait(base({ mode: 'prompt', echoOnly: true, now: 9000, waitStartedAt: 1000, lastActivity: 1100 })).done, false)
  assert.equal(decideWait(base({ mode: 'prompt', activity: 'busy', promptReady: true, now: 9000, waitStartedAt: 1000, lastActivity: 1000 })).done, false)
  assert.deepEqual(decideWait(base({ mode: 'prompt', promptReady: true, now: 5000, waitStartedAt: 1000, lastActivity: 4800, sawActivity: false })), { done: true, result: 'prompt' })
  assert.deepEqual(decideWait(base({ mode: 'prompt', echoOnly: true, now: 13001, waitStartedAt: 1000, lastActivity: 1100, timeoutMs: 12000 })), { done: true, result: 'timeout' })
})

test('终端退出时一律返回 session_exit', () => {
  for (const mode of ['send', 'settle', 'prompt']) {
    assert.deepEqual(decideWait(base({ mode, running: false })), { done: true, result: 'session_exit' })
  }
})

test('默认阈值保持预期', () => {
  assert.equal(WAIT_DEFAULTS.quietMs, 500)
  assert.equal(WAIT_DEFAULTS.promptQuietMs, 150)
  assert.equal(WAIT_DEFAULTS.busyQuietMs, 600)
  assert.equal(WAIT_DEFAULTS.noActivityMs, 1500)
})
