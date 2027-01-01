import test from 'node:test'
import assert from 'node:assert/strict'
import { ownerKey, ownerShort, terminalAccess } from '../lib/ownership.mjs'

test('ownerKey 取 agent.id（SessionId），缺失时返回 null', () => {
  assert.equal(ownerKey({ id: 'session-abc' }), 'session-abc')
  assert.equal(ownerKey({ id: 0 }), '0')
  assert.equal(ownerKey({}), null)
  assert.equal(ownerKey({ id: '' }), null)
  assert.equal(ownerKey(null), null)
  assert.equal(ownerKey(undefined), null)
})

test('ownerShort 只显示前 8 位', () => {
  assert.equal(ownerShort('abcdefgh-1234'), 'abcdefgh')
  assert.equal(ownerShort('abc'), 'abc')
  assert.equal(ownerShort('session-abcdefgh-1234'), 'abcdefgh')
  assert.equal(ownerShort(null), null)
  assert.equal(ownerShort(''), null)
})

test('同一 Agent 会话可写、可关闭自己的终端', () => {
  const term = { origin: 'agent', ownerId: 'session-a' }
  assert.deepEqual(terminalAccess(term, 'session-a'), { writable: true, closable: true, reason: null })
})

test('其它 Agent 会话只能只读', () => {
  const term = { origin: 'agent', ownerId: 'session-a' }
  assert.deepEqual(terminalAccess(term, 'session-b'), { writable: false, closable: false, reason: 'other-agent' })
})

test('用户终端对 Agent 只读且不可关闭', () => {
  for (const origin of ['user', 'cli', undefined]) {
    assert.deepEqual(terminalAccess({ origin, ownerId: null }, 'session-a'), { writable: false, closable: false, reason: 'user-owned' })
  }
})

test('旧终端（无 ownerId）或调用方无身份时保持可写（兼容）', () => {
  assert.deepEqual(terminalAccess({ origin: 'agent', ownerId: null }, 'session-a'), { writable: true, closable: true, reason: null })
  assert.deepEqual(terminalAccess({ origin: 'agent', ownerId: 'session-a' }, null), { writable: true, closable: true, reason: null })
})
