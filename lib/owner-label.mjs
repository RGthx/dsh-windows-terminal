/**
 * 把终端归属元数据格式化成用户可读的标签（纯逻辑，可单测）。
 *
 * 输入字段：
 *  - short: 归属会话短 id（去掉 session- 前缀后的前 8 位）
 *  - agent: 智能体名称（主智能体 lead，子智能体为名字/路径如 iso-probe-4）
 *  - parent: 子智能体的父名称（lead 或父路径）
 *  - title: 对话标题（子智能体为所属顶层对话的标题）
 *  - origin: session.header.origin（'subagent' 等）
 *  - depth: 子智能体层级（session.header.delegationDepth：1=直接子代理，2=二级子智能体，3=三级……）
 *  - siblingIndex / siblingCount: 同一父智能体下第几个子代理 / 共几个（DSH 父会话的 subagentCatalog 顺序）
 *  - known: 是否记录了名称/标题元数据
 *  - userOwned: 用户终端
 */
function clean(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

const CN_NUMBERS = ['', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十']

/** 层级标签：直接子代理（depth 1 或缺省）显示“子智能体”；更深显示“二级/三级…子智能体”。 */
export function levelLabel(depth) {
  const n = Number.isInteger(depth) && depth > 0 ? depth : null
  if (n === null || n <= 1) return '子智能体'
  return `${n <= 10 ? CN_NUMBERS[n] : n}级子智能体`
}

export function formatOwnerLabel(input = {}) {
  if (input.userOwned === true) {
    return {
      short: null,
      dialogueTitle: null,
      agentName: null,
      parentName: null,
      isSubagent: false,
      agentLabel: '用户终端',
      depth: null,
      levelLabel: null,
      known: true,
      text: '用户终端（用户创建）',
    }
  }
  const short = clean(input.short)
  const agent = clean(input.agent)
  const parent = clean(input.parent)
  const title = clean(input.title)
  const isSubagent = Boolean(parent) || input.origin === 'subagent'
  const known = input.known !== false && (agent !== null || isSubagent || title !== null)
  if (!known) {
    return {
      short,
      dialogueTitle: null,
      agentName: agent,
      parentName: parent,
      isSubagent: false,
      agentLabel: 'Agent',
      depth: null,
      levelLabel: null,
      known: false,
      text: short ? `Agent 终端 · #${short}` : 'Agent 终端',
    }
  }
  if (isSubagent) {
    const agentLabel = agent ?? '子智能体'
    const depth = Number.isInteger(input.depth) && input.depth > 0 ? input.depth : null
    const level = levelLabel(depth)
    const siblingIndex = Number.isInteger(input.siblingIndex) && input.siblingIndex > 0 ? input.siblingIndex : null
    const siblingCount = Number.isInteger(input.siblingCount) && input.siblingCount > 0 ? input.siblingCount : null
    // 只有多个同级子代理同时出现在终端列表里时才显示序号（1/3、2/3…）；单个子代理不添噪。
    const ordinal = siblingIndex !== null && siblingCount !== null && siblingCount > 1 && siblingIndex <= siblingCount ? ` ${siblingIndex}/${siblingCount}` : ''
    const role = parent ? `${level}${ordinal} ${agentLabel}（父 ${parent}）` : `${level}${ordinal} ${agentLabel}`
    return {
      short,
      dialogueTitle: title,
      agentName: agent,
      parentName: parent,
      isSubagent: true,
      agentLabel,
      depth,
      levelLabel: level,
      siblingIndex,
      siblingCount,
      known: true,
      text: `对话${title ? `「${title}」` : '（未命名）'} · ${role}${short ? ` · #${short}` : ''}`,
    }
  }
  const agentLabel = agent ?? 'lead'
  const role = agent ? `主智能体 ${agentLabel}` : '主智能体'
  return {
    short,
    dialogueTitle: title,
    agentName: agent,
    parentName: parent,
    isSubagent: false,
    agentLabel,
    depth: 0,
    levelLabel: null,
    siblingIndex: null,
    siblingCount: null,
    known: true,
    text: `对话${title ? `「${title}」` : '（未命名）'} · ${role}${short ? ` · #${short}` : ''}`,
  }
}
