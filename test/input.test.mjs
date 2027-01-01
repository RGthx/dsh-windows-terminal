import test from 'node:test'
import assert from 'node:assert/strict'
import { isUserInputSequence } from '../lib/input.mjs'

const USER_SEQUENCES = [
  ['\x1b[A', 'up arrow'],
  ['\x1b[1;5C', 'ctrl+right'],
  ['\x1b[H', 'home'],
  ['\x1b[F', 'end'],
  ['\x1b[Z', 'shift+tab'],
  ['\x1b[1~', 'home (vt)'],
  ['\x1b[3~', 'delete'],
  ['\x1b[5~', 'page up'],
  ['\x1b[6~', 'page down'],
  ['\x1b[15~', 'F5'],
  ['\x1b[24~', 'F12'],
  ['\x1b[3;5~', 'ctrl+delete'],
  ['\x1b[1;2P', 'shift+F1'],
  ['\x1b[1;2Q', 'shift+F2'],
  ['\x1b[1;2S', 'shift+F4'],
  ['\x1b[200~', 'bracketed paste start'],
  ['\x1b[201~', 'bracketed paste end'],
]

const TERMINAL_SEQUENCES = [
  ['\x1b[6n', 'cursor position query'],
  ['\x1b[1;1R', 'cursor position report'],
  ['\x1b[12;40R', 'cursor position report'],
  ['\x1b[?25h', 'show cursor mode set'],
  ['\x1b[?2004h', 'bracketed paste mode set'],
  ['\x1b[?1;2c', 'primary device attributes'],
  ['\x1b[>0;276;0c', 'secondary device attributes'],
  ['\x1b[I', 'focus in'],
  ['\x1b[O', 'focus out'],
  ['\x1b[<0;10;5M', 'SGR mouse press'],
  ['\x1b[<0;10;5m', 'SGR mouse release'],
  ['\x1b[M', 'X10 mouse prefix'],
  ['\x1b[?1$p', 'DEC mode report'],
  ['\x1b]0;title\x07', 'OSC title reply'],
]

test('用户按键序列被判为 typed', () => {
  for (const [sequence, name] of USER_SEQUENCES) {
    assert.equal(isUserInputSequence(sequence), true, name)
  }
})

test('终端应答/报告不会被当作用户输入', () => {
  for (const [sequence, name] of TERMINAL_SEQUENCES) {
    assert.equal(isUserInputSequence(sequence), false, name)
  }
})

test('带修饰键的 F3（ESC[1;2R）与光标位置报告冲突，故意不判为 typed', () => {
  assert.equal(isUserInputSequence('\x1b[1;2R'), false)
})
