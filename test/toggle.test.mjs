/**
 * 对话框旁的开关：它写的是配置里的 `enabled`。
 *
 * 这个开关的承诺只有两条，都在这里钉住：
 *   1. 它只接受真正的布尔值 —— 字符串 "false" 存进去会让「关掉」变成一个永远开着的关；
 *   2. 没写过就是开着 —— 装了插件却被默认关掉，是比误开更坏的默认。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { readSummarySettings, validatePatch } from '../lib/settings.js'

/** A ctx whose live config is whatever the test passes. */
function ctxWith(live) {
  return { fiber: { entry: { options: { config: live } } } }
}

// ---------------------------------------------------------------------------
// 写入
// ---------------------------------------------------------------------------

test('patch: a boolean turns the switch', () => {
  assert.deepEqual(validatePatch({ enabled: false }), { ok: true, patch: { enabled: false } })
  assert.deepEqual(validatePatch({ enabled: true }), { ok: true, patch: { enabled: true } })
})

test('patch: a string is refused, not coerced', () => {
  // 存成 "false" 之后，`enabled !== false` 仍然为真 —— 用户按了关，它照旧记。
  assert.equal(validatePatch({ enabled: 'false' }).ok, false)
  assert.equal(validatePatch({ enabled: 0 }).ok, false)
  assert.equal(validatePatch({ enabled: null }).ok, false)
})

test('patch: the switch can be flipped alone, without the four form fields', () => {
  // 表单一次提交四行，开关只提交一行 —— 少了这一条，点一下就被判「没有可保存的设置项」。
  assert.deepEqual(validatePatch({ enabled: false }), { ok: true, patch: { enabled: false } })
  assert.equal(validatePatch({}).ok, false)
})

test('patch: an unknown key is still refused', () => {
  assert.equal(validatePatch({ enabled: false, somethingElse: 1 }).ok, true)
  assert.equal(validatePatch({ somethingElse: 1 }).ok, false)
})

// ---------------------------------------------------------------------------
// 读取
// ---------------------------------------------------------------------------

test('read: unset means on', () => {
  assert.equal(readSummarySettings(ctxWith(undefined), {}).enabled, true)
  assert.equal(readSummarySettings(ctxWith({}), {}).enabled, true)
})

test('read: only an explicit false turns it off', () => {
  assert.equal(readSummarySettings(ctxWith({}), { enabled: false }).enabled, false)
})

test('read: the live value wins over the activation config', () => {
  // volatile 写入落在 loader 的 live config 上；读到旧值就等于开关按了没反应。
  assert.equal(readSummarySettings(ctxWith({ enabled: false }), { enabled: true }).enabled, false)
  assert.equal(readSummarySettings(ctxWith({ enabled: true }), { enabled: false }).enabled, true)
})

test('read: the four existing knobs are untouched', () => {
  const values = readSummarySettings(ctxWith({ enabled: false }), { summaryEverySteps: 9 })
  assert.equal(values.summaryEverySteps, 9)
  assert.equal(values.summaryProvider, '')
  assert.equal(values.summaryMinGapMs, 45_000)
})
