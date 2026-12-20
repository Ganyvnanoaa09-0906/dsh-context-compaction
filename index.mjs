/**
 * @local/context-compaction — bounded (map-reduce) context compaction for DSH.
 *
 * The shipped `@deepseek-ai/dsh-compaction-basic` backend summarizes an older
 * span with ONE model call that replays that span verbatim. A span larger than
 * the model window therefore cannot be compacted at all: the summarization
 * request itself overflows, so a session can never recover.
 *
 * This bundle wraps the compaction backend that each Agent preset mounts and
 * replaces its documented `summarize()` hook with:
 *
 *   1. the same single warm-prefix call when the span fits the window, so
 *      normal sessions keep the shipped behaviour (and KV-cache reuse), or
 *   2. a bounded map-reduce pass when it does not: the span is projected to
 *      text, split into chunks that each fit the window, summarized chunk by
 *      chunk (bounded concurrency), merged level by level, and finally
 *      rendered with a per-session template (`engineering` or `narrative`).
 *
 * Everything else stays upstream: pressure policy, retention, the durable
 * compaction/start..summary..end transaction, shrink validation and token
 * accounting are untouched, so a failure here leaves the session as it was.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/* ------------------------------------------------------------------------- */
/* Backend bookkeeping symbols (module-generation independent)               */
/* ------------------------------------------------------------------------- */

const ORIGINAL_SUMMARIZE = Symbol.for('@local/context-compaction/original-summarize')
const PATCHED_BY = Symbol.for('@local/context-compaction/patched-by')

/* ------------------------------------------------------------------------- */
/* Instructions                                                              */
/* ------------------------------------------------------------------------- */
/** The shipped engineering checkpoint instruction (kept byte-identical). */
const ENGINEERING_FINAL = [
  'You are now acting as a compaction engine for this AI coding assistant. Condense the conversation ABOVE into a structured checkpoint that lets another model resume the work with no loss of essential context.',
  '',
  'Output EXACTLY the Markdown structure below: keep every section, in order. Use terse bullets, not prose paragraphs. Write "(none)" for an empty section — never drop a section.',
  '',
  '## Primary Request and Intent',
  "- [the user's original and evolving goals; quote verbatim where the exact wording matters]",
  '',
  '## Key Technical Concepts',
  '- [technologies, frameworks, patterns, and conventions in play]',
  '',
  '## Files and Code',
  '- [exact path: why it matters, key changes or snippets]',
  '',
  '## Errors and Fixes',
  '- [error: how it was resolved, plus any related user feedback]',
  '',
  '## Pending Jobs',
  '- [explicitly requested work not yet completed]',
  '',
  '## Current Work',
  '- [precisely what was in progress at this checkpoint]',
  '',
  '## Next Step',
  '- [the single next action, directly in line with the most recent request, or "(none)"]',
  '',
  '## Critical Context',
  '- [decisions and their rationale, constraints, user preferences, open questions, data needed to continue]',
  '',
  'Rules:',
  '- Write concise English engineering prose. Preserve exact file paths, commands, error strings, identifiers, numeric values, function signatures, and syntax fragments.',
  '- Capture user feedback and explicit instructions faithfully, especially corrections.',
  '- Do NOT mention this summarization request or that the context was compacted.',
  '- Output only the checkpoint text: do not call any tool or take any other action.',
  '- If the conversation already contains a <compacted-summary> block, it is a PRIOR checkpoint. Do not copy it forward verbatim: preserve still-true facts, drop stale ones, and merge newer information into a single consolidated summary under the same structure.',
].join('\n')

/** Narrative checkpoint instruction: keeps story continuity instead of code. */
const NARRATIVE_FINAL = [
  '你现在是这段长对话的压缩引擎。请把 ABOVE 的对话压缩成一份结构化的“剧情纪要”，让后续的模型能在不丢失关键信息的前提下直接接着写下去。',
  '',
  '严格按下述 Markdown 结构输出，章节顺序固定。每条都用简短的要点或短句，不要写大段散文；某章节没有内容就写“（无）”，但不要删除章节。',
  '',
  '## 当前局面',
  '- [最后场景的地点、时间、在场人物、情绪与张力，以及紧接着正在发生什么]',
  '',
  '## 人物',
  '- [称呼/姓名：身份、关系、性格、说话方式、当前状态与已经暴露的秘密]',
  '',
  '## 核心设定',
  '- [世界观、规则、专有名词、关键机制；保持原文用词]',
  '',
  '## 剧情时间线',
  '- [按发生顺序，一句话一件事，保留因果与转折；标出仍未解决的冲突]',
  '',
  '## 伏笔与待兑现',
  '- [尚未回收的伏笔、承诺、悬而未决的问题]',
  '',
  '## 文风约定',
  '- [叙述口吻、视角、篇幅习惯、常用梗与口癖；用户明确表达过的偏好与纠正]',
  '',
  '规则：',
  '- 用与原对话相同的语言书写（原对话是中文就用中文）。',
  '- 保留专有名词、人名、数字、时间点，以及原话里关键的那几句措辞，不要翻译或改写风格。',
  '- 只写对话中已经发生或已经确立的内容：不要续写剧情，不要编造新设定。',
  '- 不要提及“压缩、总结、上下文”这类元信息，也不要输出任何解释性文字。',
  '- 如果 ABOVE 已经包含 <compacted-summary> 段落，那是上一版纪要：保留仍然成立的事实，删掉已经过时的部分，把新信息合并进同一份结构。',
  '- 只输出纪要本身：不要调用工具，不要做任何其他动作。',
  '- **整份纪要控制在 1200 字左右，最多 1500 字**：宁可省略修饰、合并同类项，也不要逐段复述；写得越短越好，写不完也绝不要展开。',
].join('\n')

/**
 * The shipped engineering checkpoint instruction plus an explicit length bound.
 * The byte-identical form above stays the single-shot (shipped-parity) path; a
 * map-reduce merge needs a ceiling so one verbose answer cannot exceed the
 * output cap and fail the whole compaction.
 */
const ENGINEERING_FINAL_BOUNDED = [
  ENGINEERING_FINAL,
  '- Keep the whole checkpoint under about 900 words (hard ceiling 1200): merge related items, drop adjectives, and never restate the conversation.',
].join('\n')

/** Chunk-level notes: dense, structure-free, used before the final pass. */
const CHUNK_NOTES = {
  engineering: [
    'The ABOVE is ONE earlier portion of a much longer conversation. Condense only this portion into dense bullet notes for a later merge.',
    '',
    'Keep: goals and requests, decisions and their reasons, facts learned, file paths, commands, identifiers, error strings, numbers, and unfinished work.',
    'Drop: greetings, restated background, and anything already superseded inside this portion.',
    'Do not add anything that is not in the portion. Do not mention summarization. Output notes only.',
  ].join('\n'),
  narrative: [
    'ABOVE 是同一段长对话中的一个小片段。请只把这一段压缩成要点式的记录，供之后合并成完整纪要。',
    '',
    '保留：人物与关系、设定与规则、发生的事件与因果、伏笔、用户明确提出的要求、文风与口癖线索。',
    '保留专有名词与原话关键措辞。不要评论，不要续写，不要提及压缩。只输出要点。',
  ].join('\n'),
}

/** Level merge: combine consecutive partial notes without losing facts. */
const MERGE_NOTES = {
  engineering: [
    'The ABOVE are partial notes condensing consecutive portions of one long conversation, in order.',
    'Merge them into one set of notes: keep every fact, decision, identifier, error and open item; drop duplicates and superseded details; keep chronological order. Add nothing new. Output notes only.',
  ].join('\n'),
  narrative: [
    'ABOVE 是按顺序排列的若干段“片段记录”，它们来自同一段长对话的不同部分。',
    '请合并成一份记录：保留每个人物、设定、事件、因果与伏笔；去掉重复和已经被后文推翻的内容；保持时间顺序。不要添加新内容。只输出合并后的要点。',
  ].join('\n'),
}

/* ------------------------------------------------------------------------- */
/* Configuration                                                             */
/* ------------------------------------------------------------------------- */

const STYLES = new Set(['engineering', 'narrative'])
const LANGUAGES = new Set(['auto', 'zh', 'en'])

const DEFAULTS = {
  enabled: true,
  defaultStyle: 'engineering',
  defaultLanguage: 'auto',
  sessions: [],
  maxChunkTokens: 120000,
  chunkConcurrency: 3,
  mapOutputTokens: 1600,
  finalOutputTokens: 8000,
  safetyMarginTokens: 4096,
  singleShotRatio: 0.75,
  diagnostics: true,
  selfTest: false,
  selfTestScaleTokens: 0,
}

function positiveInteger(name, value, { allowZero = false } = {}) {
  const minimum = allowZero ? 0 : 1
  if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum) {
    throw new Error(`context-compaction: ${name} must be an integer >= ${minimum}`)
  }
  return value
}

function resolveConfig(raw) {
  const config = { ...DEFAULTS }
  if (raw !== undefined && raw !== null) {
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('context-compaction: config must be an object')
    }
    const known = new Set(Object.keys(DEFAULTS))
    for (const key of Object.keys(raw)) {
      if (!known.has(key)) throw new Error(`context-compaction: unknown config key "${key}"`)
    }
    for (const [key, value] of Object.entries(raw)) {
      if (value !== undefined) config[key] = value
    }
  }
  config.enabled = config.enabled !== false
  if (!STYLES.has(config.defaultStyle)) {
    throw new Error(`context-compaction: defaultStyle must be one of ${[...STYLES].join(', ')}`)
  }
  if (!LANGUAGES.has(config.defaultLanguage)) {
    throw new Error(`context-compaction: defaultLanguage must be one of ${[...LANGUAGES].join(', ')}`)
  }
  positiveInteger('maxChunkTokens', config.maxChunkTokens)
  positiveInteger('chunkConcurrency', config.chunkConcurrency)
  positiveInteger('mapOutputTokens', config.mapOutputTokens)
  positiveInteger('finalOutputTokens', config.finalOutputTokens)
  positiveInteger('safetyMarginTokens', config.safetyMarginTokens, { allowZero: true })
  if (typeof config.singleShotRatio !== 'number' || !(config.singleShotRatio > 0 && config.singleShotRatio <= 1)) {
    throw new Error('context-compaction: singleShotRatio must be a number in (0, 1]')
  }
  if (!Array.isArray(config.sessions)) {
    throw new Error('context-compaction: sessions must be an array')
  }
  if (typeof config.selfTest !== 'boolean') {
    throw new Error('context-compaction: selfTest must be a boolean')
  }
  positiveInteger('selfTestScaleTokens', config.selfTestScaleTokens, { allowZero: true })
  config.sessions = config.sessions.map((entry, index) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`context-compaction: sessions[${index}] must be an object`)
    }
    const allowed = new Set(['id', 'style', 'language', 'note'])
    for (const key of Object.keys(entry)) {
      if (!allowed.has(key)) {
        throw new Error(`context-compaction: sessions[${index}] has unknown key "${key}"`)
      }
    }
    if (typeof entry.id !== 'string' || entry.id.length === 0) {
      throw new Error(`context-compaction: sessions[${index}].id must be a non-empty string`)
    }
    if (entry.style !== undefined && !STYLES.has(entry.style)) {
      throw new Error(`context-compaction: sessions[${index}].style must be one of ${[...STYLES].join(', ')}`)
    }
    if (entry.language !== undefined && !LANGUAGES.has(entry.language)) {
      throw new Error(`context-compaction: sessions[${index}].language must be one of ${[...LANGUAGES].join(', ')}`)
    }
    return { ...entry }
  })
  return config
}

/** Resolve the template used for one session (§ config.defaultStyle). */
function personaFor(config, sessionId) {
  const entry = config.sessions.find(candidate => candidate.id === sessionId)
  return {
    style: entry?.style ?? config.defaultStyle,
    language: entry?.language ?? config.defaultLanguage,
    matched: entry !== undefined,
  }
}

/* ------------------------------------------------------------------------- */
/* Token estimation (CJK aware)                                              */
/* ------------------------------------------------------------------------- */

function isCjk(codePoint) {
  return (
    (codePoint >= 0x2e80 && codePoint <= 0x303f) // CJK punctuation, radicals
    || (codePoint >= 0x3040 && codePoint <= 0x30ff) // kana
    || (codePoint >= 0x3400 && codePoint <= 0x4dbf) // CJK ext A
    || (codePoint >= 0x4e00 && codePoint <= 0x9fff) // CJK
    || (codePoint >= 0xf900 && codePoint <= 0xfaff) // compatibility ideographs
    || (codePoint >= 0xfe30 && codePoint <= 0xfe4f)
    || (codePoint >= 0xff00 && codePoint <= 0xffef) // fullwidth forms
    || (codePoint >= 0x1f300 && codePoint <= 0x1faff) // emoji
    || (codePoint >= 0x20000 && codePoint <= 0x2fa1f)
  )
}

/**
 * Deliberately conservative: the harness's own 4-characters-per-token heuristic
 * underprices CJK text by roughly 4x, which is exactly the direction that makes
 * a chunk overflow. CJK counts as one token per character.
 */
export function estimateTokens(text) {
  if (typeof text !== 'string' || text.length === 0) return 0
  let cjk = 0
  let other = 0
  for (const character of text) {
    if (isCjk(character.codePointAt(0))) cjk += 1
    else other += 1
  }
  return cjk + Math.ceil(other / 3.5)
}

const MESSAGE_OVERHEAD_TOKENS = 8

function blockToText(block) {
  if (block === null || typeof block !== 'object') return ''
  switch (block.type) {
    case 'text':
      return typeof block.text === 'string' ? block.text : ''
    case 'image':
      return '[图片]'
    case 'file':
      return `[文件：${block.attachment?.name ?? '未命名'}]`
    case 'tool-call':
      return `[工具调用 ${block.name}] ${truncate(String(block.arguments ?? ''), 2000)}`
    default:
      return ''
  }
}

function truncate(text, limit) {
  return text.length <= limit ? text : `${text.slice(0, limit)}…[已截断]`
}

/** Price one message with the same accounting the chunk planner uses. */
export function estimateMessageTokens(message) {
  const blocks = Array.isArray(message?.content) ? message.content : []
  let tokens = MESSAGE_OVERHEAD_TOKENS
  for (const block of blocks) tokens += estimateTokens(blockToText(block))
  return tokens
}

function estimateMessagesTokens(messages) {
  let tokens = 0
  for (const message of messages) tokens += estimateMessageTokens(message)
  return tokens
}

/**
 * Price what a replayed single call would actually send, reasoning included.
 * Chunk budgeting prices the projected text; the single-shot decision must not
 * undercount blocks the projection drops.
 */
function estimateRawMessagesTokens(messages) {
  let tokens = 0
  for (const message of messages) {
    const blocks = Array.isArray(message?.content) ? message.content : []
    tokens += MESSAGE_OVERHEAD_TOKENS
    for (const block of blocks) {
      if (block?.type === 'reasoning') tokens += estimateTokens(String(block.text ?? ''))
      else tokens += estimateTokens(blockToText(block))
    }
  }
  return tokens
}

/* ------------------------------------------------------------------------- */
/* Text projection and chunk planning                                        */
/* ------------------------------------------------------------------------- */

/**
 * Project durable history onto plain request messages the summarizer can read:
 * text only, tool traffic rendered as text, system/developer heads dropped
 * (they are never compacted and stay in front of the checkpoint anyway).
 *
 * Every projected message is role `user`. An `assistant` message in a request
 * must carry `source` metadata (`dsh-llm` reads `message.source.replayState`
 * while filtering replay state per adapter), so a synthesized assistant turn
 * without durable provenance would throw before dispatch. The speaker is
 * encoded in the text instead, which is enough for a summarizer.
 */
export function projectToTextMessages(messages) {
  const projected = []
  for (const message of messages) {
    const role = message?.role
    if (role === 'system' || role === 'developer') continue
    const blocks = Array.isArray(message?.content) ? message.content : []
    const texts = []
    for (const block of blocks) {
      const text = blockToText(block)
      if (text.length > 0) texts.push(truncate(text, 20000))
    }
    if (texts.length === 0) continue
    const label = role === 'assistant' ? '【助手】' : role === 'tool' ? '【工具结果】' : '【用户】'
    projected.push({ role: 'user', content: [{ type: 'text', text: `${label}\n${texts.join('\n')}` }] })
  }
  return projected
}

/** Join planned chunk messages into the one user turn the summarizer sends. */
export function chunkPayload(chunk, index, total) {
  const header = `【第 ${index + 1}/${total} 段】`
  const body = chunk.map(message => message.content.map(blockToText).join('\n')).join('\n\n')
  return [{ role: 'user', content: [{ type: 'text', text: `${header}\n\n${body}` }] }]
}

function splitOversizedMessage(message, budget) {
  const text = message.content.map(blockToText).join('\n')
  const pieces = []
  let start = 0
  while (start < text.length) {
    // Grow the window until it would exceed the budget, then cut.
    let low = 1
    let high = text.length - start
    let best = 1
    while (low <= high) {
      const middle = Math.floor((low + high) / 2)
      if (estimateTokens(text.slice(start, start + middle)) <= budget) {
        best = middle
        low = middle + 1
      } else {
        high = middle - 1
      }
    }
    let end = start + best
    // Prefer a natural break so a sentence is not cut in half.
    const window = text.slice(start, end)
    const breakAt = Math.max(window.lastIndexOf('\n'), window.lastIndexOf('。'), window.lastIndexOf('. '))
    if (breakAt > Math.floor(best * 0.5)) end = start + breakAt + 1
    pieces.push({ role: message.role, content: [{ type: 'text', text: text.slice(start, end) }] })
    start = end
  }
  return pieces.length > 0 ? pieces : [message]
}

/** Split projected messages into chunks that each fit `budget` estimated tokens. */
export function planChunks(messages, budget) {
  const chunks = []
  let current = []
  let currentTokens = 0
  const flush = () => {
    if (current.length > 0) chunks.push(current)
    current = []
    currentTokens = 0
  }
  for (const message of messages) {
    const tokens = estimateMessageTokens(message)
    if (tokens > budget) {
      flush()
      for (const piece of splitOversizedMessage(message, budget)) chunks.push([piece])
      continue
    }
    if (currentTokens + tokens > budget) flush()
    current.push(message)
    currentTokens += tokens
  }
  flush()
  return chunks
}

/* ------------------------------------------------------------------------- */
/* Model call                                                                */
/* ------------------------------------------------------------------------- */

function finishError(reason) {
  if (reason === undefined || reason === null) return undefined
  if (reason.kind === 'error' || reason.kind === 'aborted') {
    const failure = reason.failure ?? {}
    const error = new Error(typeof failure.message === 'string' ? failure.message : 'summarization request failed')
    error.code = typeof failure.code === 'string' ? failure.code : 'LLM_FAILURE'
    return error
  }
  if (reason.kind === 'max-tokens') {
    const error = new Error('summarization truncated at the token cap (incomplete checkpoint)')
    error.code = 'MAX_TOKENS'
    return error
  }
  return undefined
}

/** Assemble one streamed call into its text, ignoring reasoning. */
async function collectText(stream, { tolerateTruncation = false } = {}) {
  const byIndex = new Map()
  let finish
  let usage
  for await (const chunk of stream) {
    switch (chunk?.type) {
      case 'text-delta': {
        const entry = byIndex.get(chunk.index) ?? { type: 'text', text: '' }
        entry.text += chunk.text
        byIndex.set(chunk.index, entry)
        break
      }
      case 'block-end': {
        if (chunk.block?.type === 'text') byIndex.set(chunk.index, { type: 'text', text: chunk.block.text })
        break
      }
      case 'usage':
        usage = chunk.usage
        break
      case 'finish':
        finish = chunk.reason
        break
      default:
        break
    }
  }
  const error = finishError(finish)
  const truncated = error !== undefined && error.code === 'MAX_TOKENS'
  if (error !== undefined && !(tolerateTruncation && truncated)) throw error
  const blocks = [...byIndex.entries()].sort((a, b) => a[0] - b[0]).map(entry => entry[1])
  const text = blocks.map(block => block.text).join('').trim()
  if (text.length === 0) {
    const empty = new Error('summarization produced no text summary content')
    empty.code = 'EMPTY_SUMMARY'
    throw empty
  }
  return { text, usage, truncated }
}

/* ------------------------------------------------------------------------- */
/* Backend introspection                                                     */
/* ------------------------------------------------------------------------- */

function routedTarget(agent) {
  const config = agent?.session?.requestHeader?.()?.config
  if (config === undefined || config === null) return undefined
  if (typeof config.provider !== 'string' || config.provider.length === 0) return undefined
  if (typeof config.model !== 'string' || config.model.length === 0) return undefined
  return { provider: config.provider, model: config.model }
}

/** Mirror compaction-basic's owned-policy resolution without importing it. */
function policyFor(engine, target) {
  const base = engine?.config
  if (base === undefined || base === null) return undefined
  const override = Array.isArray(base.modelPolicies)
    ? base.modelPolicies.find(policy => policy.provider === target.provider && policy.model === target.model)
    : undefined
  return {
    summarizationProvider: override?.summarizationProvider ?? base.summarizationProvider ?? '',
    summarizationModel: override?.summarizationModel ?? base.summarizationModel ?? '',
    maxTokens: override?.maxTokens ?? base.maxTokens,
  }
}

function summarizationTarget(agent, policy) {
  if (policy !== undefined && policy.summarizationProvider.length > 0 && policy.summarizationModel.length > 0) {
    return { provider: policy.summarizationProvider, model: policy.summarizationModel }
  }
  const routed = routedTarget(agent)
  if (routed !== undefined) return routed
  const options = agent?.options ?? {}
  if (typeof options.provider === 'string' && options.provider.length > 0
    && typeof options.model === 'string' && options.model.length > 0) {
    return { provider: options.provider, model: options.model }
  }
  return undefined
}

/* ------------------------------------------------------------------------- */
/* Summarization                                                             */
/* ------------------------------------------------------------------------- */

async function runPool(items, limit, worker) {
  const results = new Array(items.length)
  let cursor = 0
  const runners = new Array(Math.min(limit, items.length)).fill(null).map(async () => {
    while (true) {
      const index = cursor
      cursor += 1
      if (index >= items.length) return
      results[index] = await worker(items[index], index)
    }
  })
  await Promise.all(runners)
  return results
}

function groupByBudget(texts, budget) {
  const groups = []
  let current = []
  let tokens = 0
  for (const text of texts) {
    const cost = estimateTokens(text)
    if (current.length > 0 && tokens + cost > budget) {
      groups.push(current)
      current = []
      tokens = 0
    }
    current.push(text)
    tokens += cost
  }
  if (current.length > 0) groups.push(current)
  return groups
}

/**
 * Replace one compaction backend's `summarize()` hook with a bounded
 * implementation. The shipped single call is used whenever the selected span
 * fits; otherwise the span is condensed chunk by chunk and merged.
 */
export function createSummarizer({ config, log, llm }) {
  return async function summarize(input, agent, signal, engine, original, forced) {
    const messages = Array.isArray(input?.messages) ? input.messages : []
    const session = agent?.session
    const sessionId = session?.id
    const persona = personaFor(config, sessionId)
    const initial = { sessionId, style: persona.style, matched: persona.matched, messages: messages.length }

    if (typeof original !== 'function') {
      log('fallback', { ...initial, reason: 'backend-missing-hook' })
      throw new Error('context-compaction: compaction backend has no summarize() hook')
    }
    if (typeof llm?.stream !== 'function') {
      log('fallback', { ...initial, reason: 'no-llm-service' })
      return original.call(engine, input, agent, signal)
    }

    const target = summarizationTarget(agent, policyFor(engine, targetOf(agent)))
    if (target === undefined) {
      log('fallback', { ...initial, reason: 'no-target' })
      return original.call(engine, input, agent, signal)
    }

    let window
    let defaultMaxTokens
    try {
      const info = await llm.resolveModelInfo(target.provider, target.model, signal)
      window = info?.context?.contextWindow
      defaultMaxTokens = info?.defaultMaxTokens
    } catch (error) {
      log('fallback', { ...initial, reason: 'model-info-failed', message: describe(error) })
      return original.call(engine, input, agent, signal)
    }
    if (typeof window !== 'number' || !Number.isFinite(window) || window <= 0) {
      log('fallback', { ...initial, reason: 'no-context-window' })
      return original.call(engine, input, agent, signal)
    }

    const header = session?.requestHeader?.()
    const routedCompletion = header?.config?.maxTokens ?? defaultMaxTokens ?? 0
    const policy = policyFor(engine, target)
    const policyMax = typeof policy?.maxTokens === 'number' && policy.maxTokens > 0 ? policy.maxTokens : undefined
    const completion = Math.min(policyMax ?? config.finalOutputTokens, config.finalOutputTokens)
    const budget = Math.min(
      config.maxChunkTokens,
      Math.floor((window - completion - config.safetyMarginTokens) * 0.6),
    )
    const plan = {
      ...initial,
      target,
      window,
      routedCompletion,
      completion,
      budget,
      estimated: estimateRawMessagesTokens(messages),
      projected: estimateMessagesTokens(messages),
    }

    if (budget < 1000 && forced === undefined) {
      log('fallback', { ...plan, reason: 'budget-too-small' })
      return original.call(engine, input, agent, signal)
    }

    const singleShotCeiling = Math.floor((window - completion - config.safetyMarginTokens) * config.singleShotRatio)
    if (forced === undefined && plan.estimated <= singleShotCeiling) {
      log('single-shot', { ...plan, ceiling: singleShotCeiling })
      return singleShot({ llm, config, log, persona, input, agent, signal, target, completion })
    }

    const forcedBudget = forced === undefined ? budget : forced.budget
    const forcedCompletion = forced === undefined ? completion : forced.completion
    log('map-reduce', { ...plan, budget: forcedBudget, ceiling: singleShotCeiling, forced: forced !== undefined })
    return mapReduce({
      llm,
      config,
      log,
      persona,
      input,
      agent,
      signal,
      target,
      budget: forcedBudget,
      completion: forcedCompletion,
      plan: { ...plan, budget: forcedBudget },
    })
  }
}

function targetOf(agent) {
  return routedTarget(agent) ?? {}
}

function describe(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

async function callModel({ llm, agent, signal, target, completion, instruction, messages, tools, toolHistory, tolerateTruncation = false, reasoningEffort }) {
  for (const message of messages) {
    // `dsh-llm` filters replay state through `message.source.replayState` for
    // every assistant turn, so a synthesized assistant message without durable
    // provenance fails before dispatch. Fail with a clear cause instead.
    if (message?.role === 'assistant' && message.source === undefined) {
      throw new Error('context-compaction: synthesized assistant messages must carry source metadata')
    }
  }
  const options = {
    provider: target.provider,
    model: target.model,
    messages: [
      ...messages,
      { role: 'user', content: [{ type: 'text', text: instruction }] },
    ],
    maxTokens: completion,
    purpose: 'compaction',
    ...(tools === undefined ? {} : { tools }),
    ...(toolHistory === undefined ? {} : { toolHistory }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    ...(agent?.session?.id === undefined ? {} : { sessionId: agent.session.id }),
    ...(signal === undefined ? {} : { signal }),
  }
  const { text, usage, truncated } = await collectText(llm.stream(options), { tolerateTruncation })
  return { text, usage, truncated, provider: target.provider, model: target.model, maxTokens: completion }
}

/**
 * One call, retried once if the model spent its whole output cap on reasoning
 * (an empty or truncated body). A reasoning-heavy model can otherwise turn a
 * summarization request into a guaranteed failure.
 */
async function callModelResilient(args, log, sessionId) {
  try {
    return await callModel(args)
  } catch (error) {
    if (args.signal?.aborted === true) throw error
    const empty = error?.code === 'EMPTY_SUMMARY' || error?.code === 'MAX_TOKENS'
    if (empty) {
      log('retry', { sessionId, code: error.code, message: describe(error) })
      return callModel({
        ...args,
        completion: Math.max(args.completion * 2, 4000),
        reasoningEffort: 'low',
      })
    }
    // A route that does not advertise the requested effort rejects the call
    // before provider I/O; retry once without the hint.
    if (args.reasoningEffort !== undefined) {
      log('retry-no-effort', { sessionId, code: error?.code, message: describe(error) })
      const { reasoningEffort, ...rest } = args
      void reasoningEffort
      return callModel(rest)
    }
    throw error
  }
}

function summaryResult(call) {
  return {
    summary: [{ type: 'text', text: call.text }],
    rawOutput: [{ type: 'text', text: call.text }],
    llmStreamCall: true,
    provider: call.provider,
    model: call.model,
    maxTokens: call.maxTokens,
    ...(call.usage === undefined ? {} : { usage: call.usage }),
  }
}

async function singleShot({ llm, config, log, persona, input, agent, signal, target, completion }) {
  const instruction = persona.style === 'narrative' ? NARRATIVE_FINAL : ENGINEERING_FINAL
  const header = agent?.session?.requestHeader?.()
  const tools = input.tools === undefined ? undefined : [...input.tools]
  const toolHistory = header === undefined ? undefined : agent?.session?.toolHistory?.()
  const call = await callModelResilient({
    llm,
    agent,
    signal,
    target,
    completion,
    instruction,
    messages: input.messages ?? [],
    tools,
    toolHistory,
  }, log, agent?.session?.id)
  return summaryResult(call)
}

async function mapReduce({ llm, config, log, persona, input, agent, signal, target, budget, completion, plan }) {
  const projected = projectToTextMessages(input.messages ?? [])
  if (projected.length === 0) throw new Error('context-compaction: nothing to condense')
  const chunks = planChunks(projected, budget)
  const total = chunks.length
  log('plan', { ...plan, chunks: total })

  const mapInstruction = CHUNK_NOTES[persona.style]
  const mapCompletion = Math.min(completion, config.mapOutputTokens)

  const started = Date.now()
  const notes = await runPool(chunks, config.chunkConcurrency, async (chunk, index) => {
    if (signal?.aborted === true) throw signal.reason ?? new Error('aborted')
    const call = await callModelResilient({
      llm,
      agent,
      signal,
      target,
      completion: mapCompletion,
      instruction: mapInstruction,
      messages: chunkPayload(chunk, index, total),
      tolerateTruncation: true,
      reasoningEffort: 'low',
    }, log, plan.sessionId)
    log('chunk', {
      sessionId: plan.sessionId,
      index: index + 1,
      total,
      inputTokens: estimateMessagesTokens(chunk),
      outputTokens: estimateTokens(call.text),
      truncated: call.truncated === true,
      ms: Date.now() - started,
    })
    return call.text
  })

  const mergeInstruction = persona.style === 'narrative' ? MERGE_NOTES.narrative : MERGE_NOTES.engineering
  let level = notes
  let round = 0
  while (estimateTokens(level.join('\n\n')) > budget && round < 8) {
    const groups = groupByBudget(level, budget)
    // Nothing to combine: re-summarizing single notes would neither shrink the
    // text nor terminate, so hand the remaining notes to the final pass.
    if (groups.length <= 1 || groups.every(group => group.length === 1)) break
    const merged = await runPool(groups, config.chunkConcurrency, async group => {
      if (group.length === 1) return group[0]
      if (signal?.aborted === true) throw signal.reason ?? new Error('aborted')
      const call = await callModelResilient({
        llm,
        agent,
        signal,
        target,
        completion: mapCompletion,
        instruction: mergeInstruction,
        messages: [{ role: 'user', content: [{ type: 'text', text: group.join('\n\n') }] }],
        tolerateTruncation: true,
        reasoningEffort: 'low',
      }, log, plan.sessionId)
      return call.text
    })
    level = merged
    round += 1
    log('merge', { sessionId: plan.sessionId, round, groups: groups.length, tokens: estimateTokens(level.join('\n\n')) })
  }

  const finalInstruction = persona.style === 'narrative' ? NARRATIVE_FINAL : ENGINEERING_FINAL_BOUNDED
  const finalCall = await finalPass({
    llm,
    agent,
    signal,
    target,
    completion,
    instruction: finalInstruction,
    notes: level.join('\n\n'),
    log,
    sessionId: plan.sessionId,
  })
  log('done', {
    sessionId: plan.sessionId,
    chunks: total,
    rounds: round,
    summaryTokens: estimateTokens(finalCall.text),
    truncated: finalCall.truncated === true,
    sourceTokens: plan.estimated,
    ms: Date.now() - started,
  })
  return summaryResult(finalCall)
}

/**
 * Write the checkpoint from the merged notes.
 *
 * A truncated checkpoint used to fail the whole compaction, which on an
 * over-window session means it can never be compacted at all. So: ask for a
 * bounded length, tolerate a truncated body, and retry once with a much larger
 * cap. Only a body with almost no content is an error. The recent history stays
 * verbatim behind the checkpoint, so a short summary never loses the live scene.
 */
async function finalPass({ llm, agent, signal, target, completion, instruction, notes, log, sessionId }) {
  const messages = [{ role: 'user', content: [{ type: 'text', text: notes }] }]
  const attempt = capacity => callModel({
    llm,
    agent,
    signal,
    target,
    completion: capacity,
    instruction,
    messages,
    tolerateTruncation: true,
    reasoningEffort: 'low',
  })
  const retryCapacity = Math.max(completion * 2, 16000)
  let call
  try {
    call = await attempt(completion)
  } catch (error) {
    if (error?.code !== 'EMPTY_SUMMARY') throw error
    log('final-empty', { sessionId, capacity: completion, retryCapacity })
    call = await attempt(retryCapacity)
  }
  if (call.truncated === true) {
    log('final-truncated', { sessionId, capacity: completion, tokens: estimateTokens(call.text) })
    const retry = await attempt(retryCapacity)
    if (estimateTokens(retry.text) > estimateTokens(call.text)) call = retry
  }
  const tokens = estimateTokens(call.text)
  if (tokens < 200) {
    throw new Error(`context-compaction: final checkpoint is too short (${tokens} estimated tokens)`)
  }
  return call
}

/* ------------------------------------------------------------------------- */
/* Diagnostics                                                               */
/* ------------------------------------------------------------------------- */

function createLog(config, ctx) {
  if (!config.diagnostics) return () => {}
  let file
  try {
    const home = process.env.DSH_HOME
      ?? (process.env.USERPROFILE !== undefined
        ? path.join(process.env.USERPROFILE, '.dsh')
        : path.join(os.homedir(), '.dsh'))
    const dir = path.join(home, 'logs')
    fs.mkdirSync(dir, { recursive: true })
    file = path.join(dir, 'context-compaction.jsonl')
  } catch {
    return () => {}
  }
  return (event, details) => {
    try {
      const line = JSON.stringify({ t: new Date().toISOString(), event, ...details })
      fs.appendFileSync(file, `${line}\n`, 'utf8')
      if (event === 'engine-patched' || event === 'error' || event === 'plan' || event === 'done') {
        ctx?.logger?.info?.(`context-compaction: ${line}`)
      }
    } catch {
      /* diagnostics never break compaction */
    }
  }
}

/* ------------------------------------------------------------------------- */
/* Plugin                                                                    */
/* ------------------------------------------------------------------------- */

/** Synthetic history used by `selfTest` to exercise the real provider path. */
const SELF_TEST_TEXT = [
  'A姐把空单砸进 Cloudflare 的盘口，半小时后买下了整整一柜服务器，翠翠在旁边替她掏耳朵，谁也没提这笔钱最后进了谁的口袋。',
  '梁叔叔在深圳的办公室里盯着财报，先是一愣，随后打电话让财务把长期合同逐条核对，又让人去查有没有神秘量化基金在做空。',
  '达里奥把红酒杯摔在地上，通知风控把 A姐的账号标成高危，可她的模型已经在下一秒钟换掉了三个出口。',
]

export const name = 'context-compaction'

export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  const log = createLog(config, ctx)
  // Symbol bookkeeping survives Cordis service proxying and module reloads, and
  // is how a reload recognizes an already-wrapped backend.
  const generation = Symbol('context-compaction-generation')
  log('plugin-loaded', {
    defaultStyle: config.defaultStyle,
    sessions: config.sessions.map(entry => entry.id),
    maxChunkTokens: config.maxChunkTokens,
  })
  if (!config.enabled) {
    log('disabled', {})
    return
  }

  const llm = ctx.llm
  const summarize = createSummarizer({ config, log, llm })

  /** Find the compaction backend that serves one Agent. */
  const engineFor = (agent) => {
    // The preset subtree publishes its services into a scope realm, so the
    // documented reader is the preset registry, not the agent context.
    const registry = ctx.get('agentPresets')
    if (registry !== undefined && registry !== null && typeof registry.serviceFor === 'function') {
      try {
        const viaPreset = registry.serviceFor(agent, 'compaction')
        if (viaPreset !== undefined && viaPreset !== null) return { engine: viaPreset, via: 'preset' }
      } catch (error) {
        log('error', { event: 'serviceFor', sessionId: agent?.session?.id, message: describe(error) })
      }
    }
    try {
      const viaAgent = agent?.ctx?.get?.('compaction')
      if (viaAgent !== undefined && viaAgent !== null) return { engine: viaAgent, via: 'agent-ctx' }
    } catch (error) {
      log('error', { event: 'agent-ctx', sessionId: agent?.session?.id, message: describe(error) })
    }
    const viaHost = ctx.get('compaction')
    if (viaHost !== undefined && viaHost !== null) return { engine: viaHost, via: 'host' }
    return { engine: undefined, via: undefined, hasRegistry: registry !== undefined && registry !== null }
  }

  const patchEngine = (agent) => {
    const found = engineFor(agent)
    const engine = found.engine
    if (engine === undefined || engine === null) {
      log('engine-missing', {
        sessionId: agent?.session?.id,
        hasRegistry: found.hasRegistry === true,
        hasAgentCtx: agent?.ctx !== undefined && agent?.ctx !== null,
      })
      return
    }
    if (engine[PATCHED_BY] === generation) return
    // The shipped hook is captured exactly once, so a reload replaces the
    // wrapper instead of chaining another one onto it.
    const original = engine[ORIGINAL_SUMMARIZE] ?? engine.summarize
    if (typeof original !== 'function') {
      log('engine-shape-mismatch', { sessionId: agent?.session?.id, via: found.via })
      return
    }
    engine[ORIGINAL_SUMMARIZE] = original
    // Instance-level override of the documented `summarize()` hook: the backend
    // resolves it through `this.summarize(...)` on every compaction, so the
    // replacement wins without touching the durable transaction around it.
    engine.summarize = function patchedSummarize(input, owner, signal) {
      const activeAgent = owner ?? agent
      return summarize(input, activeAgent, signal, engine, original).catch((error) => {
        log('error', { event: 'summarize', sessionId: activeAgent?.session?.id, message: describe(error) })
        throw error
      })
    }
    engine[PATCHED_BY] = generation
    const sessionId = agent?.session?.id
    const persona = personaFor(config, sessionId)
    log('engine-patched', {
      sessionId,
      via: found.via,
      style: persona.style,
      language: persona.language,
      matched: persona.matched,
      backend: engine.constructor?.name ?? 'unknown',
    })
  }

  // Live agents already exist when a bundle is installed or a profile reloads.
  let live = []
  try {
    const registry = ctx.get('agents') ?? ctx.agents
    live = registry === undefined || registry === null ? [] : (registry.list() ?? [])
  } catch {
    live = []
  }
  log('agents-enumerated', { count: live.length })
  for (const agent of live) patchEngine(agent)

  ctx.on('agent/created', (payload) => { patchEngine(payload?.agent) })
  // Patch as early as possible in a turn: a preset revision's engine is shared
  // by every agent on that revision, and a reload must reach it before that
  // turn's automatic compaction runs.
  ctx.on('session/event', (session, event) => {
    const type = event?.type
    if (type !== 'turn/start' && type !== 'user/message') return
    let agent
    try {
      agent = ctx.get('agents')?.get?.(session?.id)
    } catch {
      agent = undefined
    }
    if (agent !== undefined && agent !== null) patchEngine(agent)
  })
  ctx.on('agent/pre-step', (payload, next) => {
    patchEngine(payload?.agent)
    return next()
  }, { prepend: true })

  /** Optional one-off check that the patched path really reaches the provider. */
  async function runSelfTest() {
    const probe = live.find(agent => personaFor(config, agent?.session?.id).matched) ?? live[0]
    if (probe === undefined) {
      log('self-test-skipped', { reason: 'no-live-agent' })
      return
    }
    const found = engineFor(probe)
    if (found.engine === undefined || found.engine === null) {
      log('self-test-skipped', { reason: 'no-engine' })
      return
    }
    const original = found.engine[ORIGINAL_SUMMARIZE]
    if (typeof original !== 'function') {
      log('self-test-skipped', { reason: 'not-patched' })
      return
    }
    const persona = personaFor(config, probe.session?.id)
    const perCopy = estimateMessagesTokens([{
      role: 'user',
      content: [{ type: 'text', text: `${SELF_TEST_TEXT[0]}（片段 1）` }],
    }])
    const copies = config.selfTestScaleTokens > 0
      ? Math.max(1, Math.ceil(config.selfTestScaleTokens / perCopy))
      : 1
    const messages = Array.from({ length: copies }, (_, index) => ({
      role: 'user',
      id: `self-test-${index}`,
      source: { kind: 'user' },
      content: [{
        type: 'text',
        text: `${SELF_TEST_TEXT[index % SELF_TEST_TEXT.length]}（片段 ${index + 1}）`,
      }],
    }))
    const scaled = config.selfTestScaleTokens > 0
    const forced = scaled
      ? { budget: config.maxChunkTokens, completion: config.finalOutputTokens }
      : { budget: 100, completion: 4000 }
    log('self-test-start', {
      sessionId: probe.session?.id,
      style: persona.style,
      copies,
      estimated: estimateMessagesTokens(messages),
      budget: forced.budget,
    })
    try {
      const result = await summarize(
        { messages },
        probe,
        undefined,
        found.engine,
        original,
        forced,
      )
      const text = (result.summary ?? []).map(block => block.text ?? '').join('')
      log('self-test-ok', {
        sessionId: probe.session?.id,
        provider: result.provider,
        model: result.model,
        summaryChars: text.length,
        head: text.slice(0, 240),
      })
    } catch (error) {
      log('self-test-failed', { sessionId: probe.session?.id, message: describe(error) })
    }
  }

  if (config.selfTest) void runSelfTest()
}

/** Summarization calls run through this plugin's own `llm` service handle. */
apply.inject = ['llm']

export default apply
