/**
 * 终端归属与访问策略（纯逻辑，可单测）。
 *
 * - 用户创建的终端（origin !== 'agent'）：Agent 只读，不可写、不可关闭。
 * - Agent 终端带 ownerId 时：仅同一 Agent 会话可写、可发信号、可关闭；其它会话只读。
 * - 旧终端或调用方没有身份信息（ownerId / caller 为 null）时保持可写，避免升级后无法使用。
 */
export function ownerKey(agent) {
  if (agent === null || agent === undefined) return null
  const id = agent.id
  if (id === undefined || id === null) return null
  const key = String(id)
  return key.length > 0 ? key : null
}

export function ownerShort(owner) {
  if (owner === null || owner === undefined) return null
  const raw = String(owner)
  if (raw.length === 0) return null
  // DSH 的 SessionId 形如 "session-<uuid>"，直接截前 8 位会全部显示成 "session-"，没有区分度。
  const key = raw.replace(/^session[-_:]/u, '')
  const display = key.length > 0 ? key : raw
  return display.slice(0, 8)
}

export function terminalAccess(term, callerOwner) {
  if (!term || term.origin !== 'agent') return { writable: false, closable: false, reason: 'user-owned' }
  const owner = term.ownerId === undefined || term.ownerId === null || String(term.ownerId) === '' ? null : String(term.ownerId)
  const caller = callerOwner === undefined || callerOwner === null || String(callerOwner) === '' ? null : String(callerOwner)
  if (owner !== null && caller !== null && owner !== caller) {
    return { writable: false, closable: false, reason: 'other-agent' }
  }
  return { writable: true, closable: true, reason: null }
}
