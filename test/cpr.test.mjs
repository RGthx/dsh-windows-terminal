import test from 'node:test'
import assert from 'node:assert/strict'
import { splitCpr, visibleText } from '../lib/cpr.mjs'

const CPS = '\x1b[6n'
const SAMPLE = 'before' + CPS + 'mid' + CPS + CPS + 'after\x1b[?25l> '
const VISIBLE = 'beforemidafter\x1b[?25l> '

function run(chunks) {
  let carry = ''
  const pieces = []
  for (const chunk of chunks) {
    const result = splitCpr(carry, chunk)
    carry = result.carry
    pieces.push(...result.pieces)
  }
  return { text: visibleText(pieces), cprs: pieces.filter((piece) => piece.kind === 'cpr').length, carry }
}

test('整块输入：拦截所有 CPR，其余文本原样保留', () => {
  const result = run([SAMPLE])
  assert.equal(result.cprs, 3)
  assert.equal(result.text, VISIBLE)
  assert.equal(result.carry, '')
})

test('每个可能的单点拆分都能把 ESC[6n 拼回来', () => {
  for (let index = 1; index < SAMPLE.length; index++) {
    const result = run([SAMPLE.slice(0, index), SAMPLE.slice(index)])
    assert.equal(result.cprs, 3, `split at ${index}`)
    assert.equal(result.text, VISIBLE, `split at ${index}`)
    assert.equal(result.carry, '', `split at ${index}`)
  }
})

test('逐字节输入也能正确拦截', () => {
  const result = run([...SAMPLE])
  assert.equal(result.cprs, 3)
  assert.equal(result.text, VISIBLE)
  assert.equal(result.carry, '')
})

test('块尾扣留仍可能是 ESC[6n 前缀的部分', () => {
  assert.deepEqual(splitCpr('', 'abc\x1b'), { pieces: [{ kind: 'text', data: 'abc' }], carry: '\x1b' })
  assert.deepEqual(splitCpr('', 'abc\x1b['), { pieces: [{ kind: 'text', data: 'abc' }], carry: '\x1b[' })
  assert.deepEqual(splitCpr('', 'abc\x1b[6'), { pieces: [{ kind: 'text', data: 'abc' }], carry: '\x1b[6' })
  assert.deepEqual(splitCpr('', 'abc\x1b[6\n'), { pieces: [{ kind: 'text', data: 'abc\x1b[6\n' }], carry: '' })
})

test('被拆开的前缀最终不是 CPR 时原样放行', () => {
  assert.deepEqual(run(['a\x1b[6', 'x']), { text: 'a\x1b[6x', cprs: 0, carry: '' })
  assert.deepEqual(run(['a\x1b[', 'A']), { text: 'a\x1b[A', cprs: 0, carry: '' })
  assert.deepEqual(run(['a\x1b', ']0;title\x07']), { text: 'a\x1b]0;title\x07', cprs: 0, carry: '' })
})

test('其它转义序列不被扣留', () => {
  const result = splitCpr('', '\x1b[?25l\x1b[1;1R\x1b]0;t\x07')
  assert.equal(result.carry, '')
  assert.equal(visibleText(result.pieces), '\x1b[?25l\x1b[1;1R\x1b]0;t\x07')
})

test('连续 CPR 与纯 CPR 块', () => {
  assert.deepEqual(run([CPS, CPS]), { text: '', cprs: 2, carry: '' })
  assert.deepEqual(run(['a', CPS, CPS, 'b']), { text: 'ab', cprs: 2, carry: '' })
})

test('随机分块（确定性）下结果不变', () => {
  let seed = 0x12345678
  const random = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed / 0x100000000
  }
  for (let round = 0; round < 200; round++) {
    const chunks = []
    let rest = SAMPLE
    while (rest.length > 0) {
      const size = 1 + Math.floor(random() * 5)
      chunks.push(rest.slice(0, size))
      rest = rest.slice(size)
    }
    const result = run(chunks)
    assert.equal(result.cprs, 3, `round ${round}`)
    assert.equal(result.text, VISIBLE, `round ${round}`)
    assert.equal(result.carry, '', `round ${round}`)
  }
})
