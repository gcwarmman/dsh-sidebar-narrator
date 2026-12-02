/**
 * dsh-sidekick-lens — settings persistence for the in-app preferences page.
 *
 * The settings section the client renders must survive a reload, so the values
 * live in the profile's own `cordis.patch.yml` through the Host settings
 * service — the same store the native configuration editor writes. Writing
 * through `settings.update()` rather than a private file means:
 *
 *   - the values survive restarts and are visible in the YAML the user may
 *     already be hand-editing;
 *   - volatile fields take effect live (`normalizeConfig` reads the captured
 *     `config` object, which the loader keeps referencing);
 *   - no second source of truth to drift.
 *
 * Only the four summary knobs are exposed here. They are preferences (how the
 * panel behaves), not operational limits — those stay in the YAML by design,
 * the same split dsh-prompt-rewriter draws.
 */

/**
 * Resolve the settings namespace of this plugin instance.
 *
 * Mirrors dsh-prompt-rewriter's `settingsNamespace`: the entry id the Loader
 * gave this fiber (`sidekick-lens` for a bundle insert), falling back to the
 * profile-context entry id with any ancestor path stripped.
 */
export function settingsNamespace(ctx) {
  const entry = ctx.fiber?.entry
  const shortId = entry?.options?.id
  if (typeof shortId === 'string' && shortId.length > 0) return shortId
  const reported = ctx.get('profileContext')?.entryId
  if (typeof reported === 'string' && reported.length > 0) {
    const parts = reported.split(':')
    return parts[parts.length - 1]
  }
  return undefined
}

/**
 * The fields the form may write, with their shapes. Anything else in the
 * payload is refused rather than silently stored — an unknown key usually
 * means the client and the Host disagree about the form, and storing it would
 * make that disagreement durable.
 */
const WRITABLE = {
  summaryProvider: (v) => (typeof v === 'string' ? v.trim().slice(0, 120) : null),
  summaryModel: (v) => (typeof v === 'string' ? v.trim().slice(0, 120) : null),
  summaryEverySteps: (v) => (Number.isFinite(v) && v >= 1 && v <= 100 ? Math.round(v) : null),
  summaryMinGapMs: (v) => (Number.isFinite(v) && v >= 5000 && v <= 3_600_000 ? Math.round(v) : null),
  // 对话框旁边那个开关写的就是这一项。它是布尔值，不给默认值以外的解释空间：
  // 写成字符串 "false" 是客户端 bug，存下来会让「关掉」变成一个永远开着的关。
  enabled: (v) => (typeof v === 'boolean' ? v : null),
}

/**
 * Validate one patch. Returns `{ ok, patch }` or `{ ok: false, message }`.
 * Empty after validation means the client sent nothing writable, which is a
 * bug in the form rather than a user mistake — it still refuses, but names it.
 */
export function validatePatch(payload) {
  const source = payload !== null && typeof payload === 'object' ? payload : {}
  const patch = {}
  for (const [key, coerce] of Object.entries(WRITABLE)) {
    if (!(key in source)) continue
    const value = coerce(source[key])
    if (value === null) {
      return { ok: false, message: `设置项 ${key} 的值不合法。` }
    }
    patch[key] = value
  }
  if (Object.keys(patch).length === 0) {
    return { ok: false, message: '没有可保存的设置项。' }
  }
  return { ok: true, patch }
}

/**
 * Read the live preference values.
 *
 * `ctx.fiber.entry.options.config` is the Loader's live reference — a volatile
 * write lands there without a restart — layered over the activation config so
 * fields the form does not own still come back defined.
 */
export function readSummarySettings(ctx, config) {
  const live = ctx.fiber?.entry?.options?.config
  const source = live !== null && typeof live === 'object' ? { ...config, ...live } : config
  const number = (input, fallback) =>
    typeof input === 'number' && Number.isFinite(input) && input > 0 ? input : fallback
  return {
    summaryProvider: typeof source.summaryProvider === 'string' ? source.summaryProvider : '',
    summaryModel: typeof source.summaryModel === 'string' ? source.summaryModel : '',
    summaryEverySteps: number(source.summaryEverySteps, 4),
    summaryMinGapMs: number(source.summaryMinGapMs, 45_000),
    // 只有明确写成 false 才算关。多一个默认值以外的解释，就多一次「明明关了还在记」。
    enabled: source.enabled !== false,
  }
}

/** One JSON failure envelope. */
export function settingsFail(code, message) {
  return Response.json({ ok: false, code, message })
}
