/**
 * dsh-sidekick-lens — the steward layer.
 *
 * The panel used to *compose* its own copy from rules: a tool call became
 * 「改完了「旁白逻辑」」, a queue item became 「下一件是…」. That is why it read as
 * fragments — the words were ours, not a reading of the work. This module
 * replaces that with a model that is asked, periodically, one narrow question:
 * *what small things has this conversation finished so far?*
 *
 * Everything here is pure: prompt construction, response parsing, and the
 * append-only folding of summaries. No I/O, no timers, no context — so the
 * whole thing is testable without a Host, exactly like `narrative.js`.
 */

/**
 * The steward is asked for facts it can only know from the digest it is given.
 * Kept deliberately short: this runs on a cheap model, repeatedly, and a long
 * prompt would cost more than the summary is worth.
 */
export function stewardPrompt() {
  return [
    '你是这次对话的记录员。你只做一件事：把「到目前为止已经真正做完的小事」整理成一条条记录。',
    '',
    '规则：',
    '1. 只写**已经做完**的事。不要写正在进行、计划、下一步、待办 —— 那些一律不写。',
    '2. 一条记录只讲一件小事，用大白话，不超过 28 个字，句末不要句号。',
    '3. 每条都要说清「对什么东西做了什么」：不要只写「改好了」，要写「改好了旁白逻辑」。',
    '4. 这些记录是**一条往下接的线**，不是一堆互不相干的碎片。这一笔如果接着上一笔记的那件事做，就用「接着」「顺着」「之后就」起句，把两条缝上；如果换了一件事，就直接写新事，不要硬接。',
    '5. 一轮里最多只有一条可以用承接词起句，其余的直接说事。',
    '6. 不要写工具名、函数名、文件绝对路径；需要提到文件时用口语叫法（例如「登录页」「说明文档」）。',
    '7. 只要这次进展里出现了**新做完的事**，就输出 1 到 3 条。',
    '8. 如果这次进展里没有任何新做完的事，只输出一行：NONE',
    '9. 不要输出编号、不要 Markdown、不要解释、不要任何前缀，一行一条。',
    '',
    '交卷前，先当一次读者（这一步不能省）：',
    '把你刚写的几条单独拿出来连起来读，假装你没看过这段对话、也不懂代码。出现下面任何一种情况，就回去改，改完再交，只交改好的版本：',
    '- 看完说不出「对什么东西做了什么」，比如只有「改好了」「跑通了」；',
    '- 用了「它」「这个」「那里」「上面」，可这一条自己没说清指的是什么，读者得回头看上一笔才知道；',
    '- 有行话（回归测试、边界情况、重构、打包、灰度…），换成不懂代码的人也懂的说法；换不掉就写它做成了什么；',
    '- 后一条接不上前一条，又没交代换成了哪件事。',
    '',
    '例子（注意第 1 条是怎么接住上一笔的）：',
    '上一笔记下的：读完了登录页的校验逻辑',
    '这次的新进展：改好了登录页的校验逻辑，跑了一遍测试都过了。',
    '输出：',
    '顺着它改好了登录页的校验逻辑',
    '改完跑了测试，全过',
  ].join('\n')
}

/**
 * Build the user turn the steward reads.
 *
 * Only the recent window and the last few summaries: the record itself is the
 * memory, so re-sending the whole history every few minutes would be the one
 * way to make this expensive.
 */
export function stewardInput(digest, recentSummaries, options = {}) {
  const limit = typeof options.limit === 'number' && options.limit > 0 ? options.limit : 8
  const known = Array.isArray(recentSummaries) ? recentSummaries.slice(-limit) : []
  const lines = []
  if (known.length > 0) {
    // 单独把「上一笔」点出来：模型看不到记录本身，只给它一串列表，它就会把
    // 新的一条写成新公告；明确点名上一笔，它才有东西可以接。
    lines.push(`你上一笔记下的是：${known[known.length - 1]}`)
    lines.push('已经记下的（不要重复它们）：')
    for (const item of known) lines.push(`- ${item}`)
    lines.push('如果这次的新进展是接着上一笔做的，写出来的第一条就用承接的说法；不是就直说新事。')
    lines.push('')
  }
  lines.push('这次的新进展：')
  lines.push(String(digest ?? '').slice(0, 2600))
  return lines.join('\n')
}

/**
 * Things that are literally the labels this feature refuses to produce.
 *
 * No `\b` here: JavaScript word boundaries are defined against ASCII word
 * characters, so `\b` after 「正在做」 never matches — the guard silently did
 * nothing and plans went straight into the record.
 */
const FORBIDDEN = /^(正在做|正在|待做|待办|下一步|接下来|准备|计划|todo|next|doing)/i

/**
 * The words that sew one entry onto the one before it.
 *
 * 记录读起来断断续续，根因不在措辞而在连接：每条都是独立公告。承接词是允许的，
 * 但一条记录里最多一条 —— 十条「接着」比十条孤立句子更像噪声。
 */
const CONNECTIVE = /^(接着|顺着|随后|紧接着|之后就|接上)(?:它|这一步|那一步|刚才那处|这几处)?\s*/

/**
 * 只有动作、没有对象的一条记录。
 *
 * 这是读者测试里唯一能被机器判定的一刀：模型可以自称「我检查过了」，但
 * 「改好了」这种条目对任何读者都不成立 —— 读者不知道改好了什么。宁可这一笔
 * 不记（记录承诺的失败方式是「还没记上」，不是「记了句看不懂的」）。
 */
const ACTION_ONLY = /^(?:改|修|写|看|读|跑|测|做|补|加|删|换|调|装|发|验|查|整理|更新|优化|重构|完成|搞定)(?:好|完|通|成|掉|上|过|出|好掉)?(?:了)?$/

/** 开头是一个没着落的指代：读者得回头看上一笔才知道「它」是谁。 */
const LEADING_PRONOUN = /^(?:它|他|她|这个|那个|这里|那里|上面|刚才那个|那处|这处)\s*/

/**
 * Parse the steward's answer into summary lines.
 *
 * The model is told to answer 「NONE」 when nothing was finished; anything else
 * is split one-per-line, stripped of list markers, and filtered. Filtering here
 * rather than trusting the prompt matters: a cheap model will occasionally slip
 * a plan into a facts list, and showing that would break the one promise the
 * record makes — that everything in it actually happened.
 */
export function parseSteward(text, options = {}) {
  const first = options.first === true
  const body = String(text ?? '').replace(/\r\n?/g, '\n')
  const lines = []
  let linked = false
  for (const raw of body.split('\n')) {
    let line = raw
      .replace(/```[a-z]*|```/gi, '')
      .replace(/^\s{0,3}(?:[-*+•]|\d+[.)、])\s*/, '')
      .replace(/^\s*(?:输出|记录)[:：]\s*/, '')
      .trim()
    if (line === '') continue
    if (/^NONE\.?$/i.test(line)) continue
    // 句末标点收掉：这些是记录条目，不是句子。
    line = line.replace(/[。；;，,]+$/, '').trim()
    // 承接词：一条记录最多一条；这是全表第一条时没有「上一笔」可接，抹掉。
    if (CONNECTIVE.test(line)) {
      if (first || linked) line = line.replace(CONNECTIVE, '').trim()
      else linked = true
    }
    if (line === '') continue
    // 读者测试（机器能判的那两刀）：掐掉没着落的「它」，再拒收只有动作没有对象的条目。
    // 提示词已经要求模型自己先读一遍，但它偶尔会自己给自己盖章；这两刀不看模型怎么说。
    line = line.replace(LEADING_PRONOUN, '').trim()
    if (line === '' || ACTION_ONLY.test(line)) continue
    // 长度：太短的没有信息量，太长的不是「一件小事」。
    if (line.length < 3 || line.length > 40) continue
    // 计划语气不是「做完的事」，一律丢。
    if (FORBIDDEN.test(line)) continue
    // 只收中文：这是中文面板，英文行是模型跑偏或思考残留。
    if (!/[\u4e00-\u9fff]/.test(line)) continue
    lines.push(line)
  }
  // 一轮最多三条：再多就不是摘要，是把日志又抄了一遍。
  return lines.slice(0, 3)
}

/**
 * Append new lines to the record, dropping ones already recorded.
 *
 * The record is append-only by contract: nothing here ever rewrites or reorders
 * what came before. `seen` is compared on the normalised text so that a model
 * repeating yesterday's line in slightly different punctuation does not create
 * a duplicate entry.
 */
export function appendSteward(record, lines, at) {
  const list = Array.isArray(record) ? record.slice() : []
  const seen = new Set(list.map((item) => normalise(item.text)))
  const added = []
  for (const line of Array.isArray(lines) ? lines : []) {
    const key = normalise(line)
    if (key === '' || seen.has(key)) continue
    seen.add(key)
    added.push({ at: toTime(at), text: line })
  }
  if (added.length === 0) return { record: list, added }
  return { record: [...list, ...added], added }
}

function normalise(text) {
  return String(text ?? '')
    .replace(/[\s　]/g, '')
    // 同一个事实，接不接上一笔都算同一件：否则「顺着它改好了登录页」会和后面
    // 那句「改好了登录页」各占一行，记录里出现两条一样的账。
    .replace(CONNECTIVE, '')
    .replace(/[。；;，,、！!？?：:]+/g, '')
    .toLowerCase()
}

function toTime(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : Date.now()
}

/**
 * When to ask again.
 *
 * The contract is 「间歇性」, not 「每一次事件」: a summary on every tool result
 * would be a model call every few seconds. `stepsSince` counts finished steps,
 * `msSince` guards against a burst of steps earning several summaries in one
 * minute, and `minSteps` keeps the very first summary from firing on a session
 * that has done nothing yet.
 */
export function shouldSummarise(state, options = {}) {
  const minSteps = typeof options.minSteps === 'number' ? options.minSteps : 4
  const everySteps = typeof options.everySteps === 'number' ? options.everySteps : 4
  const minGapMs = typeof options.minGapMs === 'number' ? options.minGapMs : 45_000
  const done = typeof state?.stepsDone === 'number' ? state.stepsDone : 0
  const lastStep = typeof state?.lastSummaryStep === 'number' ? state.lastSummaryStep : 0
  const lastAt = typeof state?.lastSummaryAt === 'number' ? state.lastSummaryAt : 0
  const now = toTime(options.now)
  const since = done - lastStep
  // 首次要攒够 minSteps；之后按 everySteps 走。取两者较小的那个当门槛：
  // 否则把 everySteps 调到 1（想看每一次进展）时，仍然要等够 minSteps 才动。
  const gate = lastStep === 0 ? Math.min(minSteps, everySteps) : everySteps
  if (since < gate) return false
  if (lastAt !== 0 && now - lastAt < minGapMs) return false
  return true
}
