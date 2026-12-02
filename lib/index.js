/**
 * dsh-sidekick-lens — host half.
 *
 * Two jobs, deliberately kept apart:
 *
 *  1. Watch: fold the live session's events into the three-line view
 *     (`lib/narrative.js`) and hand it to the right-sidebar panel over an SSE
 *     feed. Nothing here talks to the model.
 *
 *  2. Intervene: expose three separate HTTP doors, matching the three things a
 *     person may want to do while watching —
 *       /ask   — a detached model call. Read-only, no session, no inbox, no
 *                tools: it cannot influence the main agent even by accident.
 *       /steer — `agent.steer(message)`: lands in the next-step inbox slot and
 *                is read at the next step boundary. The running tool call is
 *                not interrupted.
 *       /stop  — `agent.cancel({kind:'user'}, {keepInbox:true})`: aborts the
 *                current turn and keeps queued work, then reports what was kept
 *                and what was cut.
 *
 * Every door answers HTTP 200 with `{ok:false, message}` on failure, because a
 * broken sidebar must never look like a broken conversation.
 */

import { randomUUID } from 'node:crypto'
import {
  applyAgentError,
  applyAgentStatus,
  applySessionEvent,
  applyStream,
  buildDigest,
  buildRequest,
  buildTree,
  buildView,
  clockText,
  createLensState,
  cut,
  explainPrompt,
  sentence,
} from './narrative.js'
import {
  appendSteward,
  parseSteward,
  shouldSummarise,
  stewardInput,
  stewardPrompt,
} from './steward.js'
import {
  readSummarySettings,
  settingsFail,
  settingsNamespace,
  validatePatch,
} from './settings.js'

export const name = 'dsh-sidekick-lens'
export const inject = ['webServer']

const STREAM_PATH = '/__sidekick_lens/stream'
const VIEW_PATH = '/__sidekick_lens/view'
const ASK_PATH = '/__sidekick_lens/ask'
const STEER_PATH = '/__sidekick_lens/steer'
const STOP_PATH = '/__sidekick_lens/stop'
const SUMMARISE_PATH = '/__sidekick_lens/summarise'
const SETTINGS_API_PATH = '/__sidekick_lens/settings'

const MAX_BODY = 32 * 1024
const MAX_SESSIONS = 16
const MAX_SEED_EVENTS = 400
// A replay window has to reach back to the last thing the user actually asked
// for. In one live session the most recent request sat 911 events before the
// end of the log, so a flat 400-event tail replayed a requestless stretch: the
// panel came back from a reload with no request, no checklist and a progress
// counter reset to 「第 1 / 1 件」 about work that was 240 steps deep.
const MAX_SEED_REWIND = 4000

/** True for the events that are the user actually asking for something. */
function isRequest(event) {
  if (event?.type !== 'user/message') return false
  const source = event.data?.source ?? {}
  return source.kind === 'user' && source.form !== 'notice'
}

/** The slice of the log a replay should start from: recent enough to be cheap,
 * far enough back to include the request it is describing. */
export function seedWindow(events) {
  const count = events.length
  let start = Math.max(0, count - MAX_SEED_EVENTS)
  for (let index = count - 1; index >= Math.max(0, count - MAX_SEED_REWIND); index -= 1) {
    if (!isRequest(events[index])) continue
    // Never narrow the window: a request asked for ten events ago still wants
    // the ordinary 400-event tail around it.
    start = Math.min(start, index)
    break
  }
  return events.slice(start)
}

/**
 * How many requests the log served before the replayed window opens.
 *
 * Without it a replay restarts the counter at 1 and the panel says 「第 1 / 1
 * 件」 about the fifth thing the user asked for — the numbers have to keep
 * counting even when the story behind them was not replayed.
 */
export function requestsBefore(events, window) {
  const end = Math.max(0, events.length - window.length)
  let served = 0
  for (let index = 0; index < end; index += 1) {
    if (isRequest(events[index])) served += 1
  }
  return served
}
const STREAM_THROTTLE_MS = 350
const PING_MS = 15_000
const IDLE_SETTLE_MS = 3_000

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/**
 * One form field, shaped the way the host's settings service requires.
 *
 * `plainSchema()` calls `schema.toJSON()` before `new z(...)`, so a bare
 * `{type, meta}` object throws "schema.toJSON is not a function" the moment a
 * save is attempted — the form renders fine (it reads our own route) and only
 * the write blows up. Adding `toJSON()` makes each field a schema the service
 * can project, without importing schemastery into the plugin.
 */
function field(type, meta) {
  return {
    type,
    meta,
    toJSON() {
      return { type: this.type, meta: { ...this.meta } }
    },
  }
}

/**
 * The fields the settings form renders.
 *
 * Every field carries `meta.volatile: true`. That flag is load-bearing: the
 * host's `volatileForm()` keeps only volatile fields, so a schema without them
 * produces no form at all and the entry is skipped by the settings page. The
 * flag also means a save takes effect live — no plugin reload.
 *
 * `summaryProvider` / `summaryModel` cannot default to anything smarter than
 * "follow the session model": the Host exposes no price field, so picking "the
 * cheapest model" automatically is not something the code can honestly do.
 * Credentials live in the Host's model settings, never here — this only names
 * which configured provider/model to use.
 */
const FIELDS = {
  summaryProvider: field('string', {
    default: '',
    volatile: true,
    description: 'AI 小管家写总结用的模型提供方。留空则跟随当前默认模型。',
  }),
  summaryModel: field('string', {
    default: '',
    volatile: true,
    description: 'AI 小管家写总结用的模型名。与提供方一起填；留空则跟随当前默认模型。',
  }),
  summaryEverySteps: field('number', {
    default: 4,
    volatile: true,
    description: '每做完几步请模型写一次总结。调大更省 token，调小更实时。',
  }),
  summaryMinGapMs: field('number', {
    default: 45000,
    volatile: true,
    description: '两次总结之间至少隔多少毫秒，防止短时间连续触发。',
  }),
  // 对话框旁那枚开关写的就是这一项。没有 `volatile` 时设置服务会拒绝写入
  // （Config field "enabled" is not volatile），开关看起来能点，其实一次都没写进去。
  enabled: field('boolean', {
    default: true,
    volatile: true,
    description: '侧写开关。关掉后不再请模型写记录；已经记下的保留。',
  }),
}

const SCHEMA = {
  uid: 1,
  refs: {
    8: { type: 'string', meta: { default: '', volatile: true } },
    9: { type: 'string', meta: { default: '', volatile: true } },
    10: { type: 'number', meta: { default: 4, volatile: true } },
    11: { type: 'number', meta: { default: 45000, volatile: true } },
    12: { type: 'boolean', meta: { default: true, volatile: true } },
    13: {
      type: 'object',
      meta: { default: {}, volatile: true },
      dict: {
        summaryProvider: 8,
        summaryModel: 9,
        summaryEverySteps: 10,
        summaryMinGapMs: 11,
        enabled: 12,
      },
    },
  },
}

/**
 * Exported as the plugin's Config so Settings can render the rows. Validation
 * never throws: a rejected config would fail the startup entry and take the
 * whole app down, so an unreadable value falls back to its default instead.
 */
export const Config = {
  ...SCHEMA,
  type: 'object',
  dict: FIELDS,
  meta: { default: {} },
  toJSON() {
    return SCHEMA
  },
  '~standard': {
    version: 1,
    vendor: 'dsh-sidekick-lens',
    validate(value) {
      return { value: normalizeConfig(value) }
    },
  },
}

function text(value, fallback) {
  return typeof value === 'string' && value.trim() !== '' ? value : fallback
}

/** Read every setting defensively; a hand-edited config must not break the panel. */
function normalizeConfig(value) {
  const source = value !== null && typeof value === 'object' ? value : {}
  const number = (input, fallback) =>
    typeof input === 'number' && Number.isFinite(input) && input > 0 ? input : fallback
  return {
    summaryProvider: text(source.summaryProvider, ''),
    summaryModel: text(source.summaryModel, ''),
    summaryEverySteps: number(source.summaryEverySteps, 4),
    summaryMinGapMs: number(source.summaryMinGapMs, 45_000),
    // 对话框旁的开关。关掉时不再请模型写记录（这才是花钱的部分），
    // 面板照常连着、历史照常留着 —— 「关」不该等于「把已经记下的也弄没」。
    enabled: source.enabled !== false,
    // 提醒包装模板。仍被 /steer 使用，但它是进阶配置：只走 cordis.patch.yml，不进表单。
    steerTemplate: text(source.steerTemplate, '【侧边栏提醒】{text}'),
  }
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function sse(frame) {
  return `data: ${JSON.stringify(frame)}\n\n`
}

/** One plain sentence for a failure the user is allowed to see. Never a stack trace. */
function human(message) {
  return typeof message === 'string' && message.trim() !== '' ? message : '这边出了点问题，刷新一下侧边栏试试。'
}

function errorText(error) {
  if (error === null || error === undefined) return ''
  if (typeof error === 'string') return error
  if (typeof error.message === 'string') return error.message
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

/**
 * True when a browser made this request from somewhere other than this page.
 *
 * These routes are served by the DSH web server but sit outside its own access
 * check, so without this a page open in the same browser could read the session's
 * progress or fire the steer/stop doors. The panel is always same-origin, so a
 * foreign `Origin` — or a fetch that announces itself as cross-site — is not ours.
 *
 * Requests carrying neither header (curl, the test harness, a script on this
 * machine) pass on purpose: this guard is about a browser's cross-site reach, not
 * about authentication. Anyone who can run code as this user can talk to the Host
 * directly and does not need these routes.
 */
export function isCrossSite(headers) {
  const origin = headers?.origin
  if (typeof origin === 'string' && origin !== '') {
    const own = String(headers?.host ?? '')
    let host = ''
    try {
      host = new URL(origin).host
    } catch {
      return true
    }
    if (own === '' || host !== own) return true
  }
  const site = headers?.['sec-fetch-site']
  if (typeof site === 'string' && site === 'cross-site') return true
  return false
}

/**
 * The composition's trust fence, asked first on every route.
 *
 * `isCrossSite` above only reads the headers this module was given: it cannot
 * see a login token, and it cannot defeat DNS rebinding — a hostile page that
 * resolves its own name to 127.0.0.1 sends a same-origin `Host` and sails
 * through. The `connection` service owns both checks (`requestRejection`
 * returns 401 for an unauthenticated browser, 403 for a foreign Origin/Host),
 * and every shipped plugin's route carrier asks it before doing any work.
 *
 * Returns true when the request was already answered and the handler must
 * stop. A missing service (an older Host, a headless composition) falls back
 * to the header guard, so the routes keep working instead of vanishing.
 */
export function refusedByFence(ctx, req, res) {
  let rejection
  try {
    const connection = ctx.get('connection')
    if (connection !== null && connection !== undefined && typeof connection.requestRejection === 'function') {
      rejection = connection.requestRejection(req)
    }
  } catch {
    rejection = undefined
  }
  if (rejection !== undefined) {
    try {
      res.writeHead(rejection, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ ok: false, message: human('这个请求没有通过宿主的访问检查，没有执行。') }))
    } catch {
      /* the client hung up first */
    }
    return true
  }
  if (isCrossSite(req.headers)) {
    refuseCrossSite(res)
    return true
  }
  return false
}

/** Answer a request that came from another page, and go no further. */
function refuseCrossSite(res) {
  reply(res, 200, { ok: false, message: human('这个请求不是从侧边栏发来的，没有执行。') })
}

/** Read and cap a JSON request body. Resolves `null` for anything unusable. */
function readBody(req) {
  return new Promise((resolve) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY) {
        resolve(null)
        try {
          req.destroy()
        } catch {
          /* already gone */
        }
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      if (raw.trim() === '') {
        resolve({})
        return
      }
      try {
        const parsed = JSON.parse(raw)
        resolve(parsed !== null && typeof parsed === 'object' ? parsed : null)
      } catch {
        resolve(null)
      }
    })
    req.on('error', () => resolve(null))
  })
}

function reply(res, status, payload) {
  try {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify(payload))
  } catch {
    /* the client hung up first */
  }
}

function queryOf(req, fallbackPath) {
  try {
    return new URL(req.url || fallbackPath, 'http://127.0.0.1').searchParams
  } catch {
    return new URLSearchParams()
  }
}

/** Provider/model for the explain channel: config first, then the session default. */
/**
 * Which model writes the summaries.
 *
 * The Host exposes the current default selection but nothing about price, so
 * 「pick the cheapest automatically」 is not something this code can honestly
 * do — there is no price field to sort on. Instead the cheap model is named in
 * config (`summaryProvider` / `summaryModel`), and when it is left empty the
 * summary follows whatever the session already uses. That keeps the plugin
 * working out of the box and lets an operator pin a cheaper model without
 * touching code.
 */
function summaryRoute(ctx, settings) {
  return routeFor(ctx, settings.summaryProvider, settings.summaryModel)
}

/** Config first, then the session default. */
function routeFor(ctx, provider, model) {
  if (provider !== '' && model !== '') return { provider, model }
  try {
    const selection = ctx.get('agentDefaultModel')?.currentSelection?.()
    if (selection !== undefined && selection !== null) {
      return { provider: selection.provider, model: selection.model }
    }
  } catch {
    /* fall through */
  }
  return null
}

/** A steer message shaped exactly like the ones the session controller builds. */
function steerMessage(body) {
  return {
    id: `sidekick-${randomUUID()}`,
    role: 'user',
    content: [{ type: 'text', text: body }],
    source: { kind: 'user' },
  }
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

/**
 * Whether a frame is worth sending.
 *
 * Pulled out of `publish` because the bug it encodes is invisible in a smoke
 * test: `computeView` used to write `record.signature` itself, so by the time
 * the comparison ran both sides were the new signature and every push outside
 * an explicit `force` was silently dropped. The comparison must be `previous`
 * (captured before computing) against the freshly computed signature.
 */
export function shouldPush(previous, signature, force, lastPush, now) {
  if (force) return true
  if (previous === signature) return false
  return !(typeof lastPush === 'number' && now - lastPush < STREAM_THROTTLE_MS)
}

export function apply(ctx, config) {
  const settings = () => normalizeConfig(config)

  /** sessionId -> { state, view, connections:Set<res>, lastPush, signature } */
  const buckets = new Map()

  function seedFromSession(sessionId) {
    const state = createLensState(sessionId)
    // Ask the live agent how it is doing BEFORE replaying: `agent/status` only
    // fires on change, so a plugin reloaded mid-turn would otherwise believe the
    // agent is idle and show a green light while it is plainly working.
    let liveAgent
    try {
      liveAgent = ctx.get('agents')?.get?.(sessionId)
    } catch {
      liveAgent = undefined
    }
    if (liveAgent !== undefined && liveAgent !== null) {
      state.running = liveAgent.status === 'running'
    }
    try {
      const session = liveAgent?.session
      if (session === undefined || session === null || typeof session.snapshotEvents !== 'function') return state
      const events = session.snapshotEvents()
      const window = seedWindow(events)
      state.requestCount = requestsBefore(events, window)
      for (const event of window) {
        try {
          applySessionEvent(state, event, event?.time ?? Date.now())
        } catch {
          /* one unreadable event must not stop the replay */
        }
      }
      // The replay ends at whatever the log says; the live status is newer.
      if (liveAgent !== undefined && liveAgent !== null) state.running = liveAgent.status === 'running'
    } catch {
      /* a cold session simply starts empty; the panel then says it is idle */
    }
    return state
  }

  /**
   * Fill a bucket from the durable session log when the session is not attached.
   *
   * The in-memory buckets die with the plugin, so after a reload (or for a session
   * that is not running right now) the panel used to say 「还没干过活」 about work
   * that plainly happened. `sessionQuery.readSession` reads the same log the
   * conversation UI reads, so the panel can show real history again.
   */
  async function reseedFromLog(sessionId, record) {
    if (record.seeding !== undefined) return record.seeding
    const query = ctx.get('sessionQuery')
    if (query === undefined || query === null || typeof query.readSession !== 'function') return
    record.seeding = (async () => {
      try {
        const snapshot = await query.readSession(sessionId)
        const events = Array.isArray(snapshot?.events) ? snapshot.events : []
        if (events.length === 0) return
        // Only fill a bucket that is still empty: live events that arrived while we
        // were reading are newer and must win.
        if (record.state.stepsDone > 0 || record.state.current !== null) return
        const rebuilt = createLensState(sessionId)
        const window = seedWindow(events)
        rebuilt.requestCount = requestsBefore(events, window)
        for (const event of window) {
          try {
            applySessionEvent(rebuilt, event, event?.time ?? Date.now())
          } catch {
            /* skip an unreadable event, keep the rest */
          }
        }
        // Carry over anything the live feed already knows better than the log.
        rebuilt.running = record.state.running
        rebuilt.error = record.state.error ?? rebuilt.error
        rebuilt.cancelNote = record.state.cancelNote ?? rebuilt.cancelNote
        rebuilt.updatedAt = Math.max(rebuilt.updatedAt, record.state.updatedAt)
        record.state = rebuilt
        publish(sessionId, { force: true })
      } catch {
        /* an unreadable log is not an error the user needs to see */
      } finally {
        record.seeding = undefined
      }
    })()
    return record.seeding
  }

  function bucketFor(sessionId) {
    const existing = buckets.get(sessionId)
    if (existing !== undefined) {
      existing.touchedAt = Date.now()
      return existing
    }
    const created = {
      sessionId,
      state: seedFromSession(sessionId),
      view: null,
      connections: new Set(),
      lastPush: 0,
      signature: '',
      seeding: undefined,
      touchedAt: Date.now(),
      // 这支部队归谁指挥（'' 表示它是主队），以及它下面有哪几支小队。
      parentId: '',
      children: [],
      // 小管家：只增不改的总结记录 + 调度状态。
      // `entries` 全程保留，不覆盖；`busy` 防止一次还没回来就再发一次。
      entries: [],
      busy: false,
      lastSummaryStep: 0,
      lastSummaryAt: 0,
      lastSummaryError: '',
    }
    buckets.set(sessionId, created)
    // If the live agent was attached we already have the truth; otherwise go read
    // the durable log so a reloaded panel is not blind.
    if (created.state.stepsDone === 0 && created.state.current === null) {
      void reseedFromLog(sessionId, created)
    }
    if (buckets.size > MAX_SESSIONS) {
      let oldestId = null
      let oldestAt = Infinity
      for (const [id, record] of buckets) {
        if (record.connections.size > 0) continue
        if (record.touchedAt < oldestAt) {
          oldestAt = record.touchedAt
          oldestId = id
        }
      }
      if (oldestId !== null && oldestId !== sessionId) buckets.delete(oldestId)
    }
    return created
  }

  /** Signature of the visible content; unchanged signatures are never re-sent. */
  function signatureOf(view) {
    if (view === null) return ''
    const tree = Array.isArray(view.tree) ? view.tree : []
    return [
      view.light,
      view.running ? '1' : '0',
      view.position.index,
      view.position.total,
      view.rows.map((row) => `${row.key}:${row.text}:${row.source}`).join('|'),
      view.idle === null ? '' : view.idle.text,
      view.error === null ? '' : view.error.text,
      view.cancelNote === null ? '' : view.cancelNote.text,
      // 小队变动也算内容变了，否则子队跑完了父面板还停在旧图上。
      tree.map((item) => `${item.sessionId}:${item.light}:${item.doing}:${item.steps}`).join('|'),
      Array.isArray(view.timeline) ? view.timeline.length : 0,
      Array.isArray(view.timeline) && view.timeline.length > 0
        ? view.timeline[view.timeline.length - 1].text
        : '',
    ].join('\u0001')
  }

  /**
   * Ask the model what small things have been finished, and append the answer.
   *
   * This is the one place a summary comes from. It is deliberately narrow: read
   * a recent digest, write 1–3 facts about work that is *done*, append them.
   * Nothing is rewritten, so the record is a log the reader can scroll back
   * through rather than a status line that overwrites itself.
   *
   * Failure is silent by design — a broken summary call must never look like a
   * broken conversation. The record simply does not grow this round.
   */
  async function summarise(record, { force = false } = {}) {
    if (record.busy) return { ok: false, reason: 'busy' }
    const opts = settings()
    // 关着的时候连「现在就要一条」也不写：用户关它不是关给定时器看的，
    // 手动点一下又冒出来一条，等于没关。
    if (opts.enabled === false) return { ok: false, reason: 'off' }
    const state = record.state
    if (!force && !shouldSummarise(state, {
      now: Date.now(),
      everySteps: opts.summaryEverySteps,
      minGapMs: opts.summaryMinGapMs,
    })) return { ok: false, reason: 'not-yet' }

    const route = summaryRoute(ctx, opts)
    if (route === null) return { ok: false, reason: 'no-model' }

    const llm = ctx.get('llm')
    if (llm === undefined || llm === null || typeof llm.stream !== 'function') {
      return { ok: false, reason: 'no-llm' }
    }

    record.busy = true
    try {
      const digest = buildDigest(state, { now: Date.now() })
      const input = stewardInput(digest, record.entries.map((entry) => entry.text))
      let answer = ''
      for await (const chunk of llm.stream({
        provider: route.provider,
        model: route.model,
        system: stewardPrompt(),
        messages: [{ role: 'user', content: [{ type: 'text', text: input }] }],
        // 三条、每条二十来字，256 足够；调大纯属浪费。
        maxTokens: 256,
      })) {
        if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') answer += chunk.text
        if (chunk?.type === 'finish' && chunk.reason?.kind === 'error') {
          answer = ''
          break
        }
      }
      const lines = parseSteward(answer, { first: record.entries.length === 0 })
      const at = Date.now()
      if (lines.length > 0) {
        const { record: next, added } = appendSteward(record.entries, lines, at)
        record.entries = next
        if (added.length > 0) record.lastSummaryAt = at
      }
      // 无论这次有没有新增，都记下「问到哪一步了」：否则同一段进展会被反复重问。
      record.lastSummaryStep = typeof state.stepsDone === 'number' ? state.stepsDone : 0
      record.lastSummaryError = ''
      publish(record.sessionId, { force: true })
      return { ok: true, added: lines.length }
    } catch (error) {
      record.lastSummaryError = errorText(error)
      return { ok: false, reason: 'failed' }
    } finally {
      record.busy = false
    }
  }

  function computeView(record) {
    const opts = settings()
    const view = buildView(record.state, Date.now())
    // 子队也画在同一张图上：指挥官要的是全局，不是自己那一格。
    view.tree = buildTree(record.children, (childId) => {
      const child = buckets.get(childId)
      return child === undefined ? null : { state: child.state, view: child.view, children: child.children }
    })
    // 小管家写下的记录：只增不改，从早到晚。面板直接渲染它。
    view.entries = record.entries.slice()
    view.summarising = record.busy === true
    // 开关状态跟着每一帧走：对话框那边点一下，面板这边立刻知道自己该停。
    view.enabled = opts.enabled !== false
    record.view = view
    return view
  }

  /** Recompute and push to every listener of this session. */
  function publish(sessionId, { force = false } = {}) {
    const record = buckets.get(sessionId)
    if (record === undefined) return
    const previous = record.signature
    const view = computeView(record)
    const signature = signatureOf(view)
    // 和「上一帧」比，不是和「刚刚算出来的这一帧」比：computeView 曾经顺手把
    // signature 写成新值，于是这里永远相等，节流之外的推送全被吃掉。
    record.signature = signature
    if (!shouldPush(previous, signature, force, record.lastPush, Date.now())) return
    record.lastPush = Date.now()
    const frame = sse({ type: 'view', view })
    for (const res of record.connections) {
      try {
        res.write(frame)
      } catch {
        record.connections.delete(res)
      }
    }
  }

  const dispose = ctx.effect(() => {
    const disposers = []

    const on = (event, listener) => {
      disposers.push(ctx.on(event, listener, { global: true }))
    }

    /**
     * Every live session is folded, not only the top-level one.
     *
     * The panel used to treat a subagent as a single tool call (`派了个小助手去`)
     * and never looked at the child's own session, so a commander watched one
     * soldier and called it an overview. A child session is a normal session: it
     * has its own id, its own events and its own `header.parentSession`. Folding
     * all of them costs the same work per event and gives the panel the tree.
     */
    const sessionIdOf = (agent) => (typeof agent?.id === 'string' ? agent.id : '')

    /** The parent session id a session was created under, or '' for a root. */
    function parentOf(session) {
      try {
        const parent = session?.header?.parentSession
        return typeof parent === 'string' ? parent : ''
      } catch {
        return ''
      }
    }

    /**
     * Remember a session's place in the tree, and keep its parent's list current.
     *
     * Recorded on the first event we see from either side, because a child may
     * report before its parent ever hears about it — and a parent's panel must
     * not depend on which one spoke first.
     */
    function noteChild(sessionId, parentId) {
      if (parentId === '' || parentId === sessionId) return
      const record = bucketFor(sessionId)
      if (record.parentId === parentId) return
      record.parentId = parentId
      const parent = bucketFor(parentId)
      if (!parent.children.includes(sessionId)) {
        parent.children = [...parent.children, sessionId]
      }
      // The parent's tree changed; its panel has to redraw even if its own rows did not.
      publish(parentId, { force: true })
    }

    /**
     * A child's own progress is the parent's news too.
     *
     * Without this the commander's panel only redrew when the commander itself
     * did something, so a squad could finish, fail, or go quiet and the tree
     * above it would still show the last reading.
     */
    function publishUp(sessionId) {
      const record = buckets.get(sessionId)
      const parentId = typeof record?.parentId === 'string' ? record.parentId : ''
      if (parentId !== '') publish(parentId)
    }

    // ---- Watch: fold events into the three-line view ----------------------

    on('agent/status', (payload) => {
      const sessionId = sessionIdOf(payload?.agent)
      if (sessionId === '') return
      const record = bucketFor(sessionId)
      applyAgentStatus(record.state, payload.status, Date.now())
      publish(sessionId, { force: true })
      publishUp(sessionId)
    })

    on('agent/error', (payload) => {
      const sessionId = sessionIdOf(payload?.agent)
      if (sessionId === '') return
      const record = bucketFor(sessionId)
      applyAgentError(record.state, payload.error, Date.now())
      publish(sessionId, { force: true })
      publishUp(sessionId)
    })

    on('agent/assistant-stream', (payload) => {
      const sessionId = sessionIdOf(payload?.agent)
      if (sessionId === '') return
      const record = bucketFor(sessionId)
      applyStream(record.state, payload.frame, Date.now())
      publish(sessionId)
    })

    on('session/event', (session, event) => {
      const sessionId = typeof session?.id === 'string' ? session.id : ''
      if (sessionId === '') return
      const record = bucketFor(sessionId)
      // A child reports here too. Learning the edge from the child's own header is
      // what makes the tree independent of which side spoke first.
      noteChild(sessionId, parentOf(session))
      try {
        applySessionEvent(record.state, event, Date.now())
      } catch {
        /* an unexpected event shape must not break the feed */
      }
      const force = event?.type === 'turn/start' || event?.type === 'turn/end' || event?.type === 'tool/result'
      publish(sessionId, { force })
      publishUp(sessionId)
      // 每完成一步之后都问一次「该写总结了吗」，但 `shouldSummarise` 会按步数
      // 与最小间隔决定要不要真的调模型 —— 这里只负责敲门，不负责开灯。
      if (event?.type === 'tool/result' || event?.type === 'turn/end') {
        void summarise(record)
      }
    })

    // ---- Route: 设置读写（供设置对话框里的「侧写」页）----------------------
    //
    // GET 回当前值，POST 保存改动。写走宿主的 settings 服务，落到 profile 的
    // cordis.patch.yml —— 与原生配置编辑器同一个存储，不另立第二份真相。

    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: SETTINGS_API_PATH,
      handler: async (req, res) => {
        if (refusedByFence(ctx, req, res)) return
        let settingsService
        try {
          settingsService = ctx.get('settings')
        } catch {
          settingsService = undefined
        }
        if (settingsService === undefined || settingsService === null) {
          reply(res, 200, { ok: false, code: 'SETTINGS_UNAVAILABLE', message: '当前运行环境未提供设置服务，请在配置文件里改。' })
          return
        }
        const ns = settingsNamespace(ctx)
        if (ns === undefined || ns === '') {
          reply(res, 200, { ok: false, code: 'SETTINGS_UNAVAILABLE', message: '无法定位插件配置项，请在配置文件里改。' })
          return
        }
        try {
          if (req.method === 'GET') {
            reply(res, 200, { ok: true, values: readSummarySettings(ctx, config) })
            return
          }
          if (req.method !== 'POST') {
            res.writeHead(405)
            res.end()
            return
          }
          const body = await readBody(req)
          if (body === null) {
            reply(res, 200, { ok: false, code: 'BAD_REQUEST', message: '请求格式不对。' })
            return
          }
          const checked = validatePatch(body)
          if (!checked.ok) {
            reply(res, 200, { ok: false, code: 'BAD_REQUEST', message: checked.message })
            return
          }
          await settingsService.update(ns, checked.patch)
          // 开关翻转要立刻反映到面板上：等下一次会话事件才推送，用户会以为没点上。
          // 只翻 `enabled` 时强制推一帧，其它字段（模型、节奏）不用动画面。
          if ('enabled' in checked.patch) {
            for (const live of buckets.values()) publish(live.sessionId, { force: true })
          }
          reply(res, 200, { ok: true, values: { ...readSummarySettings(ctx, config), ...checked.patch } })
        } catch (error) {
          reply(res, 200, {
            ok: false,
            code: error?.code === 'SETTINGS_CONFLICT' ? 'CONFLICT' : 'WRITE_FAILED',
            message: error instanceof Error && error.message !== ''
              ? `保存失败：${error.message}`
              : '保存失败，请重试。',
          })
        }
      },
    }))

    // ---- Route: the SSE feed ---------------------------------------------

    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: STREAM_PATH,
      handler: async (req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405)
          res.end()
          return
        }
        if (refusedByFence(ctx, req, res)) return
        const params = queryOf(req, STREAM_PATH)
        const sessionId = params.get('session') ?? ''
        if (sessionId === '') {
          res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
          res.end('missing session')
          return
        }

        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-store',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        })
        res.write(': connected\n\n')

        const record = bucketFor(sessionId)
        record.connections.add(res)
        const opts = settings()

        // Wait for the durable-log reseed (a warm bucket resolves immediately) so
        // the very first paint already shows real history instead of 「还没干过活」.
        if (record.seeding !== undefined) {
          try {
            await record.seeding
          } catch {
            /* the snapshot below still renders whatever we have */
          }
        }

        // First frame is a full snapshot: the panel renders in one paint.
        try {
          res.write(sse({
            type: 'snapshot',
            view: computeView(record),
            settings: opts,
          }))
        } catch {
          record.connections.delete(res)
          return
        }

        const ping = setInterval(() => {
          try {
            res.write(': ping\n\n')
          } catch {
            /* gone */
          }
          // The three rows can change without any event: 「正在做」 carries how long
          // the current call has been in flight, and a call that hangs for twenty
          // minutes produces no events at all. Without this tick the panel would
          // keep showing the sentence it had when the call started, which is exactly
          // the moment the number matters most.
          publish(sessionId)
        }, PING_MS)
        if (typeof ping.unref === 'function') ping.unref()

        res.on('close', () => {
          clearInterval(ping)
          record.connections.delete(res)
          record.touchedAt = Date.now()
        })
      },
    }))

    // ---- Route: one-shot view (used when EventSource is unavailable) ------

    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: VIEW_PATH,
      handler: async (req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405)
          res.end()
          return
        }
        if (refusedByFence(ctx, req, res)) return
        const sessionId = queryOf(req, VIEW_PATH).get('session') ?? ''
        if (sessionId === '') {
          reply(res, 200, { ok: false, message: '没带上会话编号。' })
          return
        }
        try {
          const record = bucketFor(sessionId)
          // A cold bucket may still be reading the durable log; answering before
          // that lands would tell the user 「还没干过活」 about visible history.
          if (record.seeding !== undefined) await record.seeding
          reply(res, 200, { ok: true, view: computeView(record), settings: settings() })
        } catch {
          reply(res, 200, { ok: false, message: human('这会儿读不到进展，刷新一下侧边栏试试。') })
        }
      },
    }))

    // ---- Route: 让模型现在写一次总结 ---------------------------------------
    //
    // 平时由事件流按节奏自动触发；这条路由是为了「我想现在就要一条」，
    // 以及让测试与脚本能在不等待节奏的情况下验证累积行为。

    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: SUMMARISE_PATH,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405)
          res.end()
          return
        }
        if (refusedByFence(ctx, req, res)) return
        const body = await readBody(req)
        if (body === null) {
          reply(res, 200, { ok: false, message: human('请求格式不对，再试一次。') })
          return
        }
        const sessionId = typeof body.session === 'string' ? body.session : ''
        if (sessionId === '') {
          reply(res, 200, { ok: false, message: '没带上会话编号。' })
          return
        }
        const record = bucketFor(sessionId)
        const result = await summarise(record, { force: body.force === true })
        if (result.ok !== true) {
          reply(res, 200, {
            ok: false,
            reason: result.reason ?? '',
            message: result.reason === 'no-model' || result.reason === 'no-llm'
              ? '现在没有可用的模型来写总结，先去设置里挑一个。'
              : result.reason === 'off'
                ? '侧写现在是关着的。在对话框那一行把它打开，再让它记。'
                : result.reason === 'busy'
                  ? '上一条总结还在写，等一下。'
                  : '这次没有新做完的事，记录没有变化。',
            entries: record.entries,
          })
          return
        }
        reply(res, 200, { ok: true, added: result.added, entries: record.entries })
      },
    }))

    // ---- Door 1: 问解释助手 (read-only, detached model call) --------------

    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: ASK_PATH,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405)
          res.end()
          return
        }
        if (refusedByFence(ctx, req, res)) return
        const body = await readBody(req)
        if (body === null) {
          reply(res, 200, { ok: false, message: human('这条问题太长或格式不对，换个短点的说法。') })
          return
        }
        const sessionId = typeof body.session === 'string' ? body.session : ''
        const question = typeof body.question === 'string' ? body.question.trim().slice(0, 500) : ''
        if (question === '') {
          reply(res, 200, { ok: false, message: human('先写一句想问的。') })
          return
        }

        const record = sessionId === '' ? null : buckets.get(sessionId) ?? bucketFor(sessionId)
        const digest = record === null
          ? '还没有可观察的进展。'
          : buildDigest(record.state, {
            now: Date.now(),
            extra: typeof body.context === 'string' ? cut(body.context, 400) : '',
            // 问「战况」的人问的是全局：只看主队这一步，答不了「我的三支小队
            // 各自走到哪了」。子队的信息以纯文本附在摘要末尾。
            squads: squadDigest(record),
          })

        const route = explanationRoute(ctx, settings())
        if (route === null) {
          reply(res, 200, { ok: false, message: '现在没有可用的模型来回答，先去设置里挑一个。' })
          return
        }

        const system = explainPrompt(digest, {
          running: record === null ? false : record.state.running === true,
        })

        let answer = ''
        try {
          const llm = ctx.get('llm')
          if (llm === undefined || llm === null || typeof llm.stream !== 'function') {
            reply(res, 200, { ok: false, message: '模型这会儿连不上，稍等一下再问。' })
            return
          }
          for await (const chunk of llm.stream({
            provider: route.provider,
            model: route.model,
            system,
            messages: [{ role: 'user', content: [{ type: 'text', text: question }] }],
            maxTokens: 320,
          })) {
            if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') answer += chunk.text
            if (chunk?.type === 'finish' && chunk.reason?.kind === 'error') {
              answer = ''
              break
            }
          }
        } catch {
          answer = ''
        }

        if (answer.trim() === '') {
          reply(res, 200, { ok: false, message: '模型这次没给回话，再问一次试试。' })
          return
        }
        reply(res, 200, { ok: true, answer: cut(answer.trim(), 1200), question })
      },
    }))

    // ---- Door 2: 告诉 Agent (steer — read at the next step boundary) ------

    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: STEER_PATH,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405)
          res.end()
          return
        }
        if (refusedByFence(ctx, req, res)) return
        const body = await readBody(req)
        if (body === null) {
          reply(res, 200, { ok: false, message: human('这条提醒太长或格式不对，说短一点。') })
          return
        }
        const sessionId = typeof body.session === 'string' ? body.session : ''
        const note = typeof body.text === 'string' ? body.text.trim().slice(0, 400) : ''
        if (note === '') {
          reply(res, 200, { ok: false, message: human('先写一句要提醒的。') })
          return
        }

        const agent = sessionId === '' ? undefined : ctx.get('agents')?.get?.(sessionId)
        if (agent === undefined || agent === null) {
          reply(res, 200, { ok: false, message: '这个会话现在没在跑，提醒发不出去。回到对话里说一句更稳。' })
          return
        }

        const template = settings().steerTemplate
        const payload = template.includes('{text}') ? template.replace(/\{text\}/g, note) : `${template}${note}`
        const wasRunning = agent.status === 'running'

        // The receipt: a steer is fire-and-forget from the Host's point of view —
        // `agent.steer` only promises the message landed in the inbox slot. The
        // panel used to say 「提醒放进去了」 and then nothing, so a commander could
        // not tell 「它采纳了」 from 「它根本没看」. Recording the send lets the fold
        // below mark the moment the agent actually reads it.
        const record = bucketFor(sessionId)
        const receipt = {
          text: cut(note, 80),
          full: payload,
          sentAt: Date.now(),
          // pending → 等它读 / read → 它读到了 / stale → 太久没消息，如实说不知道
          state: 'pending',
          readAt: 0,
        }
        record.state.pendingSteers = [...(record.state.pendingSteers ?? []), receipt].slice(-4)

        try {
          agent.steer(steerMessage(payload))
        } catch (error) {
          record.state.pendingSteers = record.state.pendingSteers.filter((item) => item !== receipt)
          reply(res, 200, { ok: false, message: human(`提醒没送进去：${errorText(error)}`) })
          return
        }

        record.state.steers = [...record.state.steers, cut(note, 80)].slice(-4)
        publish(sessionId, { force: true })

        reply(res, 200, {
          ok: true,
          running: wasRunning,
          message: wasRunning
            ? '提醒放进去了。它手上这一步不会被打断，做完这一步就会看到。'
            : '它现在闲着，这条提醒会直接开一步来读。',
        })
      },
    }))

    // ---- Door 3: 先停一下 (cancel + honest kept/aborted report) ----------

    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: STOP_PATH,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405)
          res.end()
          return
        }
        if (refusedByFence(ctx, req, res)) return
        const body = await readBody(req)
        if (body === null) {
          reply(res, 200, { ok: false, message: human('请求格式不对，再点一次。') })
          return
        }
        const sessionId = typeof body.session === 'string' ? body.session : ''
        const agent = sessionId === '' ? undefined : ctx.get('agents')?.get?.(sessionId)
        if (agent === undefined || agent === null) {
          reply(res, 200, { ok: false, message: '这个会话现在没在跑，没有可停的步骤。' })
          return
        }
        if (agent.status !== 'running') {
          reply(res, 200, { ok: false, message: '它现在本来就不在跑，没有东西要停。' })
          return
        }

        const record = bucketFor(sessionId)
        const before = buildView(record.state, Date.now())

        // What is being cut, described before we cut it.
        const abortedLine = before.rows.find((row) => row.key === 'doing')?.text ?? '手上这一步'

        try {
          agent.cancel({ kind: 'user' }, { keepInbox: true })
        } catch (error) {
          reply(res, 200, { ok: false, message: human(`没停下来：${errorText(error)}`) })
          return
        }

        // Wait briefly for quiescence so the report is about the real end state.
        try {
          const idle = agent.whenIdle?.()
          if (idle !== undefined && idle !== null && typeof idle.then === 'function') {
            await Promise.race([
              idle.catch(() => undefined),
              new Promise((resolve) => {
                const timer = setTimeout(resolve, IDLE_SETTLE_MS)
                if (typeof timer.unref === 'function') timer.unref()
              }),
            ])
          }
        } catch {
          /* quiescence timing out is fine; the report below still stands */
        }

        const after = buildView(record.state, Date.now())
        publish(sessionId, { force: true })

        const keptParts = []
        if (after.stepsDone > 0) keptParts.push(`已经做完的 ${after.stepsDone} 步`)
        if (after.files.length > 0) keptParts.push(`动过的 ${after.files.length} 个文件（${after.files.slice(-3).join('、')}）`)
        const elapsed = after.lastTurn?.durationMs ?? 0
        if (elapsed > 0) keptParts.push(`这一轮已经跑的 ${clockText(elapsed)}`)

        reply(res, 200, {
          ok: true,
          kept: keptParts.length === 0 ? '这一步之前还没有落地的改动，所以没什么要保的。' : `${keptParts.join('、')}都留着。`,
          aborted: `停掉的是：${cut(abortedLine, 80)}`,
          next: '想换个方向，直接在下边说一句；什么也不说也行，它不会自己接着跑。',
          view: after,
        })
      },
    }))

    return () => {
      for (const disposeRoute of disposers) {
        try {
          disposeRoute?.()
        } catch {
          /* already disposed */
        }
      }
      for (const record of buckets.values()) {
        for (const res of record.connections) {
          try {
            res.end()
          } catch {
            /* gone */
          }
        }
        record.connections.clear()
      }
      buckets.clear()
    }
  }, 'sidekick-lens: host feed and doors')

  /**
   * The squads, as plain lines for the explain door.
   *
   * The digest is pure text by contract, so the tree is flattened here rather
   * than changing its shape. Without this the explainer answers 「它在改一个
   * 文件」 while three delegated squads are the actual work.
   */
  function squadDigest(record) {
    const children = Array.isArray(record?.children) ? record.children : []
    if (children.length === 0) return ''
    const lines = []
    for (const childId of children) {
      const child = buckets.get(childId)
      if (child === undefined) continue
      const request = buildRequest(child.state, Date.now())
      const doingRow = (child.view?.rows ?? []).find?.((row) => row.key === 'doing')
      const where = child.state.running ? (typeof doingRow?.text === 'string' ? doingRow.text : '在跑') : '没在动'
      const landed = request === null ? '' : `，${request.what}`
      lines.push(`- 一支小队：${request === null ? '刚派出去' : request.text}；现在${where}${landed}`)
    }
    if (lines.length === 0) return ''
    return `派出去的小队（${lines.length} 支）：\n${lines.join('\n')}`
  }

  return dispose
}
