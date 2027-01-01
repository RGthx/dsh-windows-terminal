import test from 'node:test'
import assert from 'node:assert/strict'
import { formatOwnerLabel } from '../lib/owner-label.mjs'

test('用户终端显示为“用户终端（用户创建）”', () => {
  const info = formatOwnerLabel({ userOwned: true })
  assert.equal(info.text, '用户终端（用户创建）')
  assert.equal(info.short, null)
})

test('主智能体：对话标题 + 主智能体 lead + 短 id 兜底', () => {
  const info = formatOwnerLabel({ agent: 'lead', title: '优化 dsh-windows-terminal 终端插件', short: '444d047d' })
  assert.equal(info.text, '对话「优化 dsh-windows-terminal 终端插件」 · 主智能体 lead · #444d047d')
  assert.equal(info.isSubagent, false)
  assert.equal(info.dialogueTitle, '优化 dsh-windows-terminal 终端插件')
})

test('子智能体：显示所属对话、子代理名和父名称', () => {
  const info = formatOwnerLabel({ agent: 'iso-probe-4', parent: 'lead', origin: 'subagent', depth: 1, title: '优化 dsh-windows-terminal 终端插件', short: 'abcdef12' })
  assert.equal(info.text, '对话「优化 dsh-windows-terminal 终端插件」 · 子智能体 iso-probe-4（父 lead） · #abcdef12')
  assert.equal(info.isSubagent, true)
  assert.equal(info.parentName, 'lead')
  assert.equal(info.depth, 1)
})

test('多个平级子智能体：显示同父下第几个 / 共几个', () => {
  const first = formatOwnerLabel({ agent: 'label-probe', parent: 'lead', origin: 'subagent', depth: 1, siblingIndex: 1, siblingCount: 4 })
  const second = formatOwnerLabel({ agent: 'label-probe-2', parent: 'lead', origin: 'subagent', depth: 1, siblingIndex: 2, siblingCount: 4 })
  const fourth = formatOwnerLabel({ agent: 'reviewer', parent: 'lead', origin: 'subagent', depth: 1, siblingIndex: 4, siblingCount: 4 })
  assert.equal(first.text, '对话（未命名） · 子智能体 1/4 label-probe（父 lead）')
  assert.equal(second.text, '对话（未命名） · 子智能体 2/4 label-probe-2（父 lead）')
  assert.equal(fourth.text, '对话（未命名） · 子智能体 4/4 reviewer（父 lead）')
  assert.equal(second.siblingIndex, 2)
  assert.equal(second.siblingCount, 4)
})

test('只有一个同级子智能体时不显示 1/1', () => {
  const info = formatOwnerLabel({ agent: 'solo', parent: 'lead', origin: 'subagent', depth: 1, siblingIndex: 1, siblingCount: 1 })
  assert.equal(info.text, '对话（未命名） · 子智能体 solo（父 lead）')
})

test('子智能体没有父名称时省略“父”', () => {
  const info = formatOwnerLabel({ agent: 'agent-2', origin: 'subagent', short: 'abc' })
  assert.equal(info.text, '对话（未命名） · 子智能体 agent-2 · #abc')
  assert.equal(info.depth, null)
})

test('子智能体层级：直接子代理 / 二级 / 三级 / 四级及更深', () => {
  assert.equal(formatOwnerLabel({ agent: 'a', parent: 'lead', origin: 'subagent', depth: 1 }).text, '对话（未命名） · 子智能体 a（父 lead）')
  assert.equal(formatOwnerLabel({ agent: 'a/b', parent: 'a', origin: 'subagent', depth: 2 }).text, '对话（未命名） · 二级子智能体 a/b（父 a）')
  assert.equal(formatOwnerLabel({ agent: 'a/b/c', parent: 'a/b', origin: 'subagent', depth: 3 }).text, '对话（未命名） · 三级子智能体 a/b/c（父 a/b）')
  assert.equal(formatOwnerLabel({ agent: 'a/b/c/d', parent: 'a/b/c', origin: 'subagent', depth: 4 }).text, '对话（未命名） · 四级子智能体 a/b/c/d（父 a/b/c）')
  assert.equal(formatOwnerLabel({ agent: 'a/b/c/d/e', parent: 'a/b/c/d', origin: 'subagent', depth: 5 }).text, '对话（未命名） · 五级子智能体 a/b/c/d/e（父 a/b/c/d）')
  assert.equal(formatOwnerLabel({ agent: 'a/b/c/d/e/f', parent: 'a/b/c/d/e', origin: 'subagent', depth: 12 }).text, '对话（未命名） · 12级子智能体 a/b/c/d/e/f（父 a/b/c/d/e）')
})

test('主智能体标题缺失时显示“未命名”', () => {
  const info = formatOwnerLabel({ agent: 'lead', short: '444d047d' })
  assert.equal(info.text, '对话（未命名） · 主智能体 lead · #444d047d')
})

test('没有任何元数据的老终端退化为 Agent 终端 + 短 id', () => {
  const info = formatOwnerLabel({ known: false, short: '444d047d' })
  assert.equal(info.text, 'Agent 终端 · #444d047d')
  assert.equal(info.known, false)
  assert.equal(formatOwnerLabel({}).text, 'Agent 终端')
})

test('标题/名称空白会被裁剪，空字符串按缺失处理', () => {
  const info = formatOwnerLabel({ agent: '  lead  ', title: '   ', short: '  ' })
  assert.equal(info.text, '对话（未命名） · 主智能体 lead')
})
