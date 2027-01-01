/**
 * 流式文本中的 ESC[6n（光标位置查询，CPR）拦截。
 *
 * 查询可能被 PTY 拆到多个 chunk（例如块尾只有 ESC[6）。这里保留最长的、
 * 仍是 ESC[6n 真前缀的尾部，等下一块拼起来再判断；否则查询会漏给 Windows
 * Terminal，它的回包经 ConPTY 中转后可能变成畸形输入并再次触发“误接管”。
 */
const CPR = '\x1b[6n'

/**
 * @param {string} carry 上一块留下的、最多 3 字节的 ESC[6n 前缀
 * @param {string} chunk 新到的文本
 * @returns {{ pieces: Array<{ kind: 'text', data: string } | { kind: 'cpr' }>, carry: string }}
 */
export function splitCpr(carry, chunk) {
  const text = String(carry ?? '') + String(chunk ?? '')
  const pieces = []
  let start = 0
  for (;;) {
    const index = text.indexOf(CPR, start)
    if (index === -1) break
    if (index > start) pieces.push({ kind: 'text', data: text.slice(start, index) })
    pieces.push({ kind: 'cpr' })
    start = index + CPR.length
  }
  let rest = text.slice(start)
  let nextCarry = ''
  for (let length = Math.min(CPR.length - 1, rest.length); length > 0; length--) {
    const suffix = rest.slice(rest.length - length)
    if (CPR.startsWith(suffix)) {
      nextCarry = suffix
      rest = rest.slice(0, rest.length - length)
      break
    }
  }
  if (rest.length > 0) pieces.push({ kind: 'text', data: rest })
  return { pieces, carry: nextCarry }
}

/** 把一次解析结果里的可见文本拼起来（丢弃已拦截的 CPR）。 */
export function visibleText(pieces) {
  let text = ''
  for (const piece of pieces) {
    if (piece.kind === 'text') text += piece.data
  }
  return text
}
