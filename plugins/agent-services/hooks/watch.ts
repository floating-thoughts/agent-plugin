import type { EngineInterface } from 'claude-code'
import { overNext, overOut, overrideActive, overrideLets } from './override'
import { RX_INPUT_MAX, riskyPattern, rulesLive, rulesTable } from './rules'
import { receiptHeld } from './receipt'
import { agentWaits, keepGoingStop, taskNoteAgain, taskTick } from './task_wire'
import { resumeSubagentStop } from './resume'
import { evidenceJobEnd } from './evidence'
import { jobSubagentStop } from './jobs'
import { reportSubagentStop, startedBy } from './failure_report'
import { vaultMask } from './vault'
import { NOTE_PREFIX } from './review'
import { continueVia } from './stall'
import { isFinished, isSilencedHere } from './quiet'
import { stillSaidAt, stillSaidReset } from './watchdog'
import { hwHint, hwHintResetForTest } from './hw_hint'

type Obj = Record<string, any>
type Rule = { pattern?: string; tool?: string; first_alert_minutes?: number; repeat_minutes?: number; never?: boolean; foreground?: boolean; until?: string; reason?: string }
type Texts = Record<string, string>
type Table = {
  timers?: { threshold_minutes?: number; repeat_minutes?: number; wall_retry_minutes?: number; wall_tries?: number; tick_seconds?: number }
  auto_background?: Texts & { seconds?: number; tools?: string[] }
  rules?: Rule[]
  kept?: string
  self_check?: Texts & { still_minutes?: number }
  stall?: { auto_task_still_minutes?: number }
  keep_going?: { each_prompt?: string }
  shells?: Texts
  wall?: Texts
  alerts?: { lines?: Record<string, number>; by_reset?: Record<string, number>; labels?: Record<string, string>; note?: string; toast?: string; unknown_reset?: string }
}
type Timer = { first: number; every: number; wallRetry: number; wallTries: number; tickMs: number; autoMs: number | null; rules: Rule[] }
type Limits = { first: number; every: number } | null
type Task = { id: string; startedAt: number; description?: string }
type AutoTask = { id: string; tool: string; command: string; agentId: string | null; output: string; startedAt: number; backgroundedAt: number; endsWithCaller: boolean; isChecked: boolean; user?: boolean; description?: string }
type Wall = { at: number; tries: number; resumed: boolean; resetAt: number | null }

let tasks: Task[] = []
let shellAsked: Record<string, number> = {}
let shellOwner: Record<string, string> = {}
let autoTasks: AutoTask[] = []
let longAsked: Record<string, true> = {}
let walled: Record<string, Wall> = {}
let alertsGiven: string[] = []
let ticking = false
let loadedAt = Date.now()
let listedAt = -Infinity
let shellsQueued = false
let shellsPrompt = ''

function table(): Table | null {
  const t = rulesTable<Table>('watch')
  return t && typeof t === 'object' ? t : null
}

function oneLine(text: string): string {
  const s = vaultMask(String(text ?? '')).replace(/[\s\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').trim()
  return s.length > 160 ? s.slice(0, 159) + '\u2026' : s
}

function fill(text: string | undefined, vars: Record<string, string | number>): string {
  let out = String(text ?? '')
  for (const [k, v] of Object.entries(vars)) out = out.split(`{${k}}`).join(String(v))
  return out
}

const minutesOf = (v: unknown, fallback: number): number => (typeof v === 'number' && v > 0 ? v * 60_000 : fallback)
const mins = (ms: number): number => Math.max(0, Math.round(ms / 60_000))

function timerOf(t: Table): Timer {
  const x = t.timers ?? {}
  const sec = t.auto_background?.seconds
  return {
    first: minutesOf(x.threshold_minutes, 30 * 60_000),
    every: minutesOf(x.repeat_minutes, 30 * 60_000),
    wallRetry: minutesOf(x.wall_retry_minutes, 20 * 60_000),
    wallTries: typeof x.wall_tries === 'number' && x.wall_tries >= 0 ? x.wall_tries : 36,
    tickMs: typeof x.tick_seconds === 'number' && x.tick_seconds >= 1 ? x.tick_seconds * 1000 : 15_000,
    autoMs: typeof sec === 'number' && sec >= 0 ? (sec > 0 ? sec * 1000 : null) : 60_000,
    rules: Array.isArray(t.rules) ? t.rules.filter((r): r is Rule => !!r && typeof r === 'object' && !Array.isArray(r)) : [],
  }
}


export function untilOf(s: unknown): number | null {
  const m = typeof s === 'string' ? /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?$/.exec(s.trim()) : null
  if (!m) return null
  const [y, mo, d] = [Number(m[1]), Number(m[2]) - 1, Number(m[3])]
  return m[4] === undefined ? new Date(y, mo, d + 1).getTime() : new Date(y, mo, d, Number(m[4]), Number(m[5])).getTime()
}

function test(pattern: string, text: string, whole = false): boolean | null {
  if (typeof pattern !== 'string' || riskyPattern(pattern)) return null
  try {
    return new RegExp(whole ? `^(?:${pattern})$` : pattern, 'i').test(String(text).slice(0, RX_INPUT_MAX))
  } catch {
    return null
  }
}

type Subject = { id: string; description?: string; tool?: string; text?: string }

function holds(r: Rule, s: Subject, at: number): boolean {
  const isForeground = s.tool !== undefined
  const text = isForeground ? `${s.tool}\n${s.text ?? ''}` : `${s.description ?? ''}\n${s.id}`
  const until = untilOf(r.until)
  if (until !== null && until <= at) return false
  if (r.tool && (!isForeground || test(r.tool, s.tool ?? '', true) !== true)) return false
  return !(r.pattern && test(r.pattern, text) !== true)
}

export function limitsFor(s: Subject, at: number): Limits {
  const t = table()
  if (!t) return null
  const timer = timerOf(t)
  for (const r of timer.rules) {
    if (r.foreground === true || !holds(r, s, at)) continue
    return r.never ? null : { first: minutesOf(r.first_alert_minutes, timer.first), every: minutesOf(r.repeat_minutes, timer.every) }
  }
  return { first: timer.first, every: timer.every }
}

export function autoBackgroundMs(call: { tool: string; text: string }, at: number): number | null {
  const t = table()
  if (!t) return null
  const timer = timerOf(t)
  const tools = Array.isArray(t.auto_background?.tools) ? t.auto_background!.tools : ['Bash', 'PowerShell']
  if (timer.autoMs === null || !tools.includes(call.tool)) return null
  return timer.rules.some((r) => r.foreground === true && holds(r, { id: '', tool: call.tool, text: call.text }, at)) ? null : timer.autoMs
}


function writtenTo(text: unknown): string | undefined {
  return /Output is being written to:\s*(.+?\.output)\b/.exec(typeof text === 'string' ? text : '')?.[1]
}

export function backgroundedOf(result: unknown, text: unknown): { id: string; output: string; endsWithCaller: boolean } | null {
  const r = (result ?? {}) as Obj
  if (typeof r.timedOutAfterMs !== 'number' || typeof r.backgroundTaskId !== 'string' || r.backgroundTaskId === '') return null
  const output = typeof r.backgroundOutputPath === 'string' && r.backgroundOutputPath !== '' ? r.backgroundOutputPath : (writtenTo(text) ?? '')
  return { id: r.backgroundTaskId, output, endsWithCaller: r.backgroundEndsWithFinalResponse === true }
}

function startedOf(result: unknown, text: unknown): { id: string; output: string } | null {
  const r = (result ?? {}) as Obj
  const id = typeof r.backgroundTaskId === 'string' && r.backgroundTaskId !== ''
    ? r.backgroundTaskId
    : /Command running in background with ID:\s*(b[a-z0-9]{8})\b/.exec(typeof text === 'string' ? text : '')?.[1]
  if (!id) return null
  const output = typeof r.backgroundOutputPath === 'string' && r.backgroundOutputPath !== '' ? r.backgroundOutputPath : (writtenTo(text) ?? '')
  return { id, output }
}

export function shellIdsIn(result: unknown): string[] {
  const text = typeof result === 'string' ? result : JSON.stringify(result ?? '')
  return [...new Set(text.match(/\b[b][a-z0-9]{8}\b/g) ?? [])]
}

function callText(e: Obj): string {
  return ['command', 'description', 'prompt', 'url'].map((k) => (typeof e[k] === 'string' ? e[k] : '')).join('\n')
}

export async function watchBash($: EngineInterface, e: Obj, next: (e: Obj) => Promise<Obj>): Promise<Obj> {
  let t: Table | null = null
  let startedAt = 0
  let auto: number | null = null
  try {
    await rulesLive()
    t = table()
    if (t) {
      startedAt = await $.clock.now()
      if (e.run_in_background !== true) auto = autoBackgroundMs({ tool: String(e.tool), text: callText(e) }, startedAt)
    }
  } catch {
    t = null
  }
  if (!t) return next(e)
  const text = t.auto_background?.long_timeout
  if (auto !== null && typeof e.timeout === 'number' && Number.isFinite(e.timeout) && e.timeout > auto
    && typeof text === 'string' && text !== '') {
    const key = `${e.agentId ?? ''}\n${String(e.tool)}\n${typeof e.command === 'string' ? e.command : ''}`
    if (!longAsked[key] && !overrideLets(false)) {
      longAsked[key] = true
      return { deny: `${NOTE_PREFIX}: ${fill(text, {
        tool: String(e.tool),
        minutes: Math.max(1, Math.round(e.timeout / 60_000)),
        seconds: Math.round(auto / 1000),
      })}` }
    }
  }
  const ran = await next(e)
  try {
    if (!ran || ran.deny !== undefined) return ran
    const took = backgroundedOf(ran.result, ran.text) ? null : await tookMs($, e, startedAt)
    let done = ran
    const command = vaultMask(typeof e.command === 'string' ? e.command : '').replace(/\s+/g, ' ').trim().slice(0, 200)
    const moved = auto !== null ? backgroundedOf(ran.result, ran.text) : null
    if (moved !== null) {
      const task: AutoTask = {
        id: moved.id,
        tool: String(e.tool),
        command,
        agentId: e.agentId ?? null,
        output: moved.output,
        startedAt,
        backgroundedAt: await $.clock.now(),
        endsWithCaller: moved.endsWithCaller,
        isChecked: false,
        ...(typeof e.description === 'string' && e.description ? { description: e.description } : {}),
      }
      autoTasks = [...autoTasks.filter((x) => x.id !== task.id), task]
      if (e.agentId) shellOwner[task.id] = e.agentId
      ensureTick($, t)
      const caller = task.endsWithCaller && typeof t.auto_background?.caller === 'string' ? t.auto_background.caller.trim() : ''
      if (caller) done = { ...done, context: [...(done.context ?? []), `${NOTE_PREFIX}: ${caller}`] }
    }
    const started = e.run_in_background === true && (e.tool === 'Bash' || e.tool === 'PowerShell') ? startedOf(ran.result, ran.text) : null
    if (started !== null) {
      autoTasks = [...autoTasks.filter((x) => x.id !== started.id), {
        id: started.id, tool: String(e.tool), command, agentId: e.agentId ?? null, output: started.output,
        startedAt, backgroundedAt: startedAt, endsWithCaller: false, isChecked: false, user: true,
        ...(typeof e.description === 'string' && e.description ? { description: e.description } : {}),
      }]
      ensureTick($, t)
    }
    if (e.agentId && (e.tool === 'Monitor' || e.run_in_background === true)) {
      for (const id of shellIdsIn(done.result)) shellOwner[id] = e.agentId
    }
    return withHwHint(e, done, took)
  } catch {
    return ran
  }
}

async function tookMs($: EngineInterface, e: Obj, startedAt: number): Promise<number | null> {
  return e.run_in_background === true ? null : e.asked ? 0 : (await $.clock.now()) - startedAt
}

function withHwHint(e: Obj, ran: Obj, took: number | null): Obj {
  try {
    if (!ran || ran.deny !== undefined) return ran
    const hint = hwHint(e, took)
    return hint ? { ...ran, context: [...(ran.context ?? []), `${NOTE_PREFIX}: ${hint}`] } : ran
  } catch {
    return ran
  }
}

async function growing($: EngineInterface, t: Table, owner: string | null, at: number): Promise<Set<string>> {
  const out = new Set<string>()
  const still = minutesOf(t.self_check?.still_minutes, 0)
  if (!still) return out
  for (const task of autoTasks) {
    if (task.agentId !== owner || task.user || task.isChecked || task.endsWithCaller || !task.output) continue
    try {
      if (at - Number((await $.fs.stat(task.output)).mtimeMs) < still) out.add(task.id)
    } catch {}
  }
  return out
}

function selfCheck(t: Table, owner: string | null, listed: unknown, at: number, atWork: Set<string>, onDue?: (due: AutoTask[]) => void): string | null {
  const running = Array.isArray(listed)
    ? new Set(listed.filter((x: Obj) => /running|pending/i.test(String(x?.status ?? ''))).map((x: Obj) => x.id))
    : null
  const due: AutoTask[] = []
  const keep: AutoTask[] = []
  for (const task of autoTasks) {
    if (task.agentId !== owner) keep.push(task)
    else if (running !== null && !running.has(task.id)) continue
    else if (task.user) keep.push(task)
    else if (atWork.has(task.id)) keep.push(task)
    else if (!task.isChecked && !(task.id in shellAsked)) due.push(task)
    else if (owner !== null && task.endsWithCaller) continue
    else keep.push(task)
  }
  autoTasks = [...keep, ...due.map((x) => ({ ...x, isChecked: true }))]
  if (!due.length) return null
  onDue?.(due)
  for (const task of due) shellAsked[task.id] = at
  const s = t.self_check ?? {}
  const lines = due.map((x) => fill(s.line, { tool: x.tool, command: x.command, task: x.id, minutes: mins(at - x.startedAt), output: x.output || s.no_output || '' }))
  return fill(s.text, { lines: lines.join('\n'), caller: due.some((x) => x.endsWithCaller) ? s.caller ?? '' : '' })
}

function selfCheckUngiven(due: readonly AutoTask[]): void {
  const ids = new Set(due.map((x) => x.id))
  autoTasks = autoTasks.map((x) => (ids.has(x.id) ? { ...x, isChecked: false } : x))
  for (const id of ids) delete shellAsked[id]
}

function ensureTick($: EngineInterface, t: Table): void {
  if (ticking) return
  ticking = true
  $.clock.every(timerOf(t).tickMs, () => void watchTick($).catch(() => undefined))
}

export async function watchStop($: EngineInterface, e: Obj, next: (e: Obj) => Promise<Obj>): Promise<Obj> {
  await rulesLive()
  const t = table()
  if (!t) return next(e)
  const at = await $.clock.now()
  delete walled['']
  shellsQueued = false
  const listed = (Array.isArray(e.background_tasks) ? e.background_tasks : []).filter(
    (x: Obj) => x?.type !== 'subagent' && /running|pending/i.test(String(x?.status ?? '')))
  const known = new Map(tasks.map((x) => [x.id, x]))
  tasks = listed.map((x: Obj) => {
    const seen = autoTasks.find((y) => y.id === x.id)
    return known.get(x.id) ?? { id: String(x.id), description: x.description || seen?.description || x.command || x.type, startedAt: seen?.startedAt ?? at }
  })
  listedAt = at
  if (tasks.length) ensureTick($, t)
  const done = await next(e)
  try {
    if (!done || done.block !== undefined) return done
    let due: AutoTask[] = []
    const check = selfCheck(t, null, e.background_tasks, at, await growing($, t, null, at), (x) => { due = x })
    if (check !== null) {
      if (!(await continueVia($, 'self_check', 'stop', { at })).ok) {
        selfCheckUngiven(due)
        return done
      }
      if (!overrideActive() && Array.isArray(e.background_tasks)) receiptHeld('jobs', due.length)
      return { ...done, block: check }
    }
    return await keepGoingStop($, e, done, (l) => alertsOf(l).length > 0)
  } catch {
    return done
  }
}

export function watchEnsureTick($: EngineInterface): void {
  try {
    const t = table()
    if (t) ensureTick($, t)
  } catch {
  }
}

export async function watchSubagentStop($: EngineInterface, e: Obj, next: (e: Obj) => Promise<Obj>): Promise<Obj> {
  await rulesLive()
  const t = table()
  if (!t) return next(e)
  const at = await $.clock.now()
  const id = typeof e.agent_id === 'string' ? e.agent_id : ''
  if (id && walled[id]?.resumed) delete walled[id]
  const done = await next(e)
  try {
    if (!done || done.block !== undefined || !id) return done
    const listed: Obj[] = Array.isArray(e.background_tasks) ? e.background_tasks : []
    const waits = listed.some((y) => y && y.wakes !== false && /running|pending/i.test(String(y.status ?? '')) &&
      (startedBy(id, String(y.id)) || autoTasks.some((x) => x.id === y.id && x.agentId === id)) && !autoTasks.some((x) => x.id === y.id && x.endsWithCaller))
    const rep = reportSubagentStop(id, String(e.last_assistant_message ?? ''), waits)
    if (rep) return { ...done, block: rep }
    const check = selfCheck(t, id, e.background_tasks, at, await growing($, t, id, at))
    if (check === null && !waits) {
      await jobSubagentStop($, id)
      await evidenceJobEnd($, id)
      await resumeSubagentStop($, e)
    }
    return check === null ? done : { ...done, block: check }
  } catch {
    return done
  }
}

async function limitReset($: EngineInterface, at: number): Promise<number | null> {
  try {
    const limits: unknown = (await $.session.usage())?.rateLimits
    const times = (Array.isArray(limits) ? limits : [])
      .filter((l: Obj) => typeof l?.percentUsed === 'number' && l.percentUsed >= 99 && typeof l.resetsAt === 'string')
      .map((l: Obj) => Date.parse(l.resetsAt)).filter((x: number) => x > at)
    return times.length ? Math.max(...times) : null
  } catch {
    return null
  }
}

export async function watchFailure($: EngineInterface, e: Obj, next: (e: Obj) => Promise<Obj>): Promise<Obj> {
  await rulesLive()
  const t = table()
  if (t && e?.error === 'rate_limit') {
    const at = await $.clock.now()
    const id = typeof e.agent_id === 'string' ? e.agent_id : ''
    const w = walled[id]
    walled[id] = { at: w?.at ?? at, tries: w?.tries ?? 0, resumed: false, resetAt: await limitReset($, at) }
    ensureTick($, t)
  }
  return next(e)
}


export function shellsDue<T extends Task>(list: T[], at: number, asked: Record<string, number>, since: number): T[] {
  const kept = table()?.kept
  return list.filter((x) => {
    const l = limitsFor(x, at)
    if (l === null || (kept && test(kept, x.description ?? '') === true) || at - x.startedAt < l.first) return false
    if (isSilencedHere(`task:${x.id}`)) return false
    const last = Math.max(asked[x.id] ?? 0, stillSaidAt(x.id) ?? 0) || (x.startedAt < since ? since : null)
    return last === null || at - last >= l.every
  })
}

export function watchDue(at: number, live: string[]): { prompts: string[]; sends: { agentId: string; text: string }[] } {
  const out = { prompts: [] as string[], sends: [] as { agentId: string; text: string }[] }
  const t = table()
  if (!t) return out
  const timer = timerOf(t)
  const running = new Set(live)
  tasks = tasks.filter((x) => !isFinished(x.id))
  autoTasks = autoTasks.filter((x) => !isFinished(x.id))
  const due = shellsDue(tasks.filter((x) => !(shellOwner[x.id] && running.has(shellOwner[x.id]!))), at, shellAsked, loadedAt)
  if (due.length) {
    const s = t.shells ?? {}
    const lines = due.map((x) => {
      shellAsked[x.id] = at
      return fill(s.line, { description: oneLine(x.description ?? ''), task: x.id, minutes: mins(at - x.startedAt) })
    })
    shellsPrompt = fill(s.text, { lines: lines.join('\n') })
    out.prompts.push(shellsPrompt)
  }
  for (const [id, w] of Object.entries(walled)) {
    if (id && running.has(id)) {
      w.resumed = true
      continue
    }
    if (w.resetAt !== null ? at < w.resetAt + 60_000 : at - w.at < timer.wallRetry) continue
    if (w.resetAt !== null) delete walled[id]
    else if (w.tries >= timer.wallTries) {
      delete walled[id]
      continue
    } else walled[id] = { ...w, at, tries: w.tries + 1 }
    const raw: unknown = id ? t.wall?.sub : t.wall?.main
    const text = typeof raw === 'string' ? raw : ''
    if (!text.trim()) continue
    if (id) out.sends.push({ agentId: id, text })
    else out.prompts.push(text)
  }
  return out
}

export async function watchTick($: EngineInterface): Promise<void> {
  await rulesLive()
  if (overrideActive()) return
  if (!table() || (await $.session.surfaces()).length === 0) return
  const at = await $.clock.now()
  const listed = await $.agent.list()
  const live = listed.filter((a: Obj) => /pending|running|waiting/i.test(String(a?.status ?? ''))).map((a: Obj) => String(a.id))
  const plan = watchDue(at, live)
  const wall: unknown = table()?.wall?.main
  for (const text of plan.prompts) {
    if (typeof wall === 'string' && text === wall && !(await continueVia($, 'wall', 'stop', { at })).ok) continue
    if (text === shellsPrompt) {
      if (shellsQueued) continue
      shellsQueued = true
    }
    await $.prompt.submit({ text }).catch(() => undefined)
  }
  for (const s of plan.sends) await $.session.send({ to: { agentId: s.agentId }, text: s.text } as any).catch(() => undefined)
  const kept = table()?.kept
  for (const x of autoTasks) if (x.agentId && !isFinished(x.id) && at - x.startedAt < timerOf(table()!).first) agentWaits(x.agentId, at)
  const still = minutesOf(table()?.stall?.auto_task_still_minutes, 10 * 60_000)
  const own = autoTasks.filter((x) => x.agentId === null || x.user === true).flatMap((x) => {
    const k = tasks.find((y) => y.id === x.id)
    if (!k && x.backgroundedAt <= listedAt) return []
    if (x.user && at - (shellAsked[x.id] ?? -Infinity) < still) return []
    const description = String(k?.description ?? (x.description || x.command))
    if (limitsFor({ id: x.id, description }, at) === null || (kept && test(kept, description) === true)) return []
    return [{ ...x, description }]
  })
  await taskTick($, at, listed as Obj[], own, tasks.length, (l) => alertsOf(l).length > 0)
}


export function alertsOf(limits: unknown): { key: string; toast: string; note: string }[] {
  const a = table()?.alerts
  if (!a || !Array.isArray(limits)) return []
  const out: { key: string; toast: string; note: string }[] = []
  for (const l of limits as Obj[]) {
    const label = a.labels?.[l?.kind]
    const reset = typeof l?.resetsAt === 'string' ? l.resetsAt : null
    const byReset = reset ? a.by_reset?.[reset.slice(0, 10)] : undefined
    const line = typeof byReset === 'number' ? byReset : a.lines?.[l?.kind]
    if (!label || typeof line !== 'number' || typeof l.percentUsed !== 'number' || l.percentUsed < line) continue
    const vars = { label, used: Math.round(l.percentUsed), line, resets: reset ?? a.unknown_reset ?? '' }
    out.push({ key: `${l.kind}:${reset ?? ''}`, toast: fill(a.toast, vars), note: fill(a.note, vars) })
  }
  return out
}

function keepGoingLine(e: Obj): string[] {
  const line = table()?.keep_going?.each_prompt
  if (typeof line !== 'string' || !line || overrideActive()) return []
  if (!['composer', 'sdk', 'bridge'].includes(e?.origin?.kind) || typeof e.text !== 'string') return []
  return /^\s*(?:$|[<\/])/.test(e.text) ? [] : [line]
}

export async function watchPrompt($: EngineInterface, e: Obj): Promise<string[]> {
  await rulesLive()
  const notes: string[] = []
  try {
    if (e?.agentId || !table()) return []
    notes.push(...keepGoingLine(e))
    shellsQueued = false
    const usage = await $.session.usage()
    for (const a of alertsOf(usage?.rateLimits)) {
      if (alertsGiven.includes(a.key)) continue
      alertsGiven = [...alertsGiven, a.key].slice(-10)
      notes.push(a.note)
      try {
        $.ui.toast(a.toast)
      } catch {}
    }
    return notes
  } catch {
    return notes
  }
}


export function parallelStats(spans: [number, number][]): { serial: number; saved: number } {
  const sorted = spansOf(spans).filter(([s, e]) => e > s).sort((a, b) => a[0] - b[0])
  let total = 0
  let covered = 0
  let start = -Infinity
  let end = -Infinity
  for (const [s, e] of sorted) {
    total += e - s
    if (s > end) {
      if (end > start) covered += end - start
      start = s
      end = e
    } else if (e > end) end = e
  }
  if (end > start) covered += end - start
  return { serial: total, saved: total - covered }
}

export function duration(ms: number): string {
  const m = Math.round(ms / 60_000)
  if (m < 60) return `${m}m`
  const h = ms / 3_600_000
  return h < 10 ? `${Math.round(h * 10) / 10}h` : `${Math.round(h)}h`
}

export function spansOf(value: unknown): [number, number][] {
  return Array.isArray(value)
    ? value.filter((v): v is [number, number] => Array.isArray(v) && v.length === 2 && typeof v[0] === 'number' && typeof v[1] === 'number')
    : []
}


export function installWatch(on: any): void {
  on('tool.call', { tool: ['Bash', 'PowerShell', 'Monitor'] }, async ($: EngineInterface, e: Obj, next: any) => watchBash($, e, next))
    .catch(($: EngineInterface, e: Obj, next: any) => next(e))
  on('classic.Stop', { stop_hook_active: [true, false] }, async ($: EngineInterface, e: Obj, n: any) => { const o = overNext(n); return overOut(await watchStop($, e, o.next), o, e, 'block') })
    .catch(($: EngineInterface, e: Obj, next: any) => next(e))
  on('classic.SubagentStop', { stop_hook_active: [true, false] }, async ($: EngineInterface, e: Obj, n: any) => { const o = overNext(n); return overOut(await watchSubagentStop($, e, o.next), o, e, 'block') })
    .catch(($: EngineInterface, e: Obj, next: any) => next(e))
  on('classic.StopFailure', { error: 'rate_limit' }, async ($: EngineInterface, e: Obj, next: any) => watchFailure($, e, next))
    .catch(($: EngineInterface, e: Obj, next: any) => next(e))
}

export function watchAgain(): void {
  alertsGiven = []
  taskNoteAgain()
}

export function watchResetForTest(since = 0): void {
  tasks = []
  shellAsked = {}
  shellOwner = {}
  autoTasks = []
  longAsked = {}
  walled = {}
  alertsGiven = []
  ticking = false
  loadedAt = since
  listedAt = -Infinity
  shellsQueued = false
  shellsPrompt = ''
  stillSaidReset()
  hwHintResetForTest()
}
