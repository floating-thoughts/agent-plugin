import { normPath } from './paths'
import { runsIn } from './core'
import { allDone, holdsPlan, ownPlanRecorded, parseState, PLAN_FILES, planKind, PUSH_LABEL, pushStarted, pushText, stepMark, statePath } from './phase'
import type { PlanKind } from './phase'
import { methodsLevel } from './methods_level'

type Obj = Record<string, any>
type Rt = Promise<{
  session: string
  svc: { authState(): Promise<string> }
  store: { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void> }
  core: { ask(tool: string, args: unknown, o: { session: unknown; harness?: unknown }): Promise<Obj> }
  readText(path: string): Promise<string | null>
} | null>
type Reading = { running: boolean; steps: number; done: number }

export const JIT_PHASE: Record<string, string> = { resume: 'plan', module_start: 'implement', ui: 'test' }
export const JIT_WHY: Record<string, string> = {
  resume: 'this session resumed',
  module_start: 'a new module is starting',
  ui: 'this work has a user interface',
}
export const UI_FILE_RX = /\.(html?|css|scss|sass|less|jsx|tsx|vue|svelte)$/i
const UI_ASK_RX: readonly RegExp[] = [
  /\b(?:build|make|create|design|redesign|add|write|develop|need|want)\b|[\u505a\u5efa\u5199\u52a0]|\u8bbe\u8ba1|\u5f00\u53d1/i,
  /\b(?:web ?(?:page|site|app)s?|landing page|front-?end|user interface|UI|dashboard|HTML)\b|\u7f51\u9875|\u7f51\u7ad9|\u754c\u9762|\u524d\u7aef/i,
]
const NOT_BETWEEN = '(?:of|for|in|on|about(?!\\s+page)|from|with|and|or|that|which|sure|tests?|man|docs?|wiki|manual|readme|memory|tax|paper|pdf|word)'
const THING = '(?:pages?|forms?|screens?)\\b'
const AFTER = '(?=\\s*(?:$|[.,;:!?()\\n]|(?:where|that|which|with|so|and|to|on|in|for|about|like|showing|please)\\b))'
const PAPER = '(?!\\s+(?:to|in|on|for|of)\\s+(?:the|my|our|this|a)\\s+(?:[\\w-]+\\s+){0,2}(?:reports?|pdf|documents?|docs?|manual|essay|letter|slides?|book|class|contract|wiki|readme|ticket)\\b)'
const words = (n: number) => `(?:(?!${NOT_BETWEEN}\\b)[\\w'-]+\\s+){0,${n}}`
const UI_WORDS_RX: readonly RegExp[] = [
  new RegExp(`\\b(?:add|build|make|create|design|redesign|develop|set up|put)\\s+${words(5)}${THING}${AFTER}${PAPER}`, 'i'),
  new RegExp(`\\b(?:needs?|wants?|like)\\s+(?:an?|another|some|new)\\s+${words(4)}${THING}${AFTER}${PAPER}`, 'i'),
  new RegExp(`\\b(?:add|build|make|create|write|need|want)\\b[^.;!?\\n]*\\b(?:a|another|new)\\s+${words(3)}${THING}\\s+where\\b`, 'i'),
  /(?<!\u4e0d\u8981|\u4e0d\u7528|\u522b)(?:\u505a|\u5efa(?!\u8bae)|\u5199(?![\u7740\u7684\u4e86])|\u52a0(?![\u8f7d\u5feb\u5bc6\u901f\u5165])|\u5f04|\u641e|\u642d|\u8bbe\u8ba1|\u5f00\u53d1|\u6dfb\u52a0|\u65b0\u589e|\u5236\u4f5c|(?:\u9700\u8981|\u60f3\u8981|\u8981|\u60f3\u6709)(?:\u4e00)?[\u4e2a\u5f20\u4efd])(?:(?!\u6d4b\u8bd5|\u6587\u6863|\u62a5\u544a|\u603b\u7ed3|\u8bf4\u660e|\u811a\u672c)[^\uff0c\u3002\uff1b\uff01\uff1f,.;!?\n]){0,14}?(?:\u9875\u9762(?!\u901f\u5ea6|\u7f13\u5b58|\u52a0\u8f7d|\u6027\u80fd)|\u7f51\u7ad9|\u8868\u5355|\u9996\u9875|\u4e3b\u9875|\u5c0f\u7a0b\u5e8f|\u5c4f\u5e55(?![\u5f55\u622a\u5171\u9605])|[\u4e00-\u9fff](?<![\u5206\u7ffb\u7b2c\u51e0\u6bcf\u4e00\u4e8c\u4e24\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341\u767e\u534a\u6570\u591a\u4e0a\u4e0b\u5355])\u9875(?![\u9762\u7801\u6570\u7709\u811a\u8fb9]))/,
  /(?:\u9875\u9762|\u8868\u5355|\u9996\u9875|\u4e3b\u9875)[^\uff0c\u3002\uff1b\uff01\uff1f,.;!?\n]{0,6}\u8bbe\u8ba1/,
]
const ASK_HEAD = 4000
export const asksForUi = (text: string): boolean => UI_ASK_RX.every((rx) => rx.test(text)) || UI_WORDS_RX.some((rx) => rx.test(text.slice(0, ASK_HEAD)))
export const JIT_SESSIONS_KEY = 'jit_sessions'
export const JIT_SESSIONS = 30
export const JIT_WAIT_MS = 1000
export const JIT_RESUME_IDLE_MS = 10 * 60 * 1000

let asked = new Map<string, Promise<void>>()
let notes = new Map<string, string | null>()
let given = new Set<string>()
let readings = new Map<string, Reading>()
let touched = 0
let latest: Rt | null = null
let folder: string | null = null
let ownPlan: boolean | null = null
let deliveryMoment = false

const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)

export function readingOf(text: string | null, kind: PlanKind = 'state'): Reading {
  const s = parseState(text, kind)
  return { running: s.exists && s.phase === 'running', steps: s.plan.length, done: s.plan.filter((l) => stepMark(l) === 'done').length }
}

export function stateEvents(prev: Reading | undefined, cur: Reading): string[] {
  if (!prev) return []
  const out: string[] = []
  if (cur.running && (!prev.running || cur.steps > prev.steps)) out.push('module_start')
  const finished = (r: Reading) => r.steps > 0 && r.done === r.steps
  if (finished(cur) && !finished(prev)) out.push('delivery')
  return out
}

export function jitNote(event: string, answer: unknown): string | null {
  const t = pushText([answer])
  return t ? t.replace(PUSH_LABEL, `${PUSH_LABEL} Sent just in time: ${JIT_WHY[event] ?? event}.`) : null
}

export function withSession(all: unknown, session: string, at: number): Obj {
  const map: Obj = isObj(all) ? { ...all } : {}
  map[session] = at
  const n = (v: unknown) => (typeof v === 'number' ? v : 0)
  for (const k of Object.keys(map).sort((a, b) => n(map[b]) - n(map[a])).slice(JIT_SESSIONS)) delete map[k]
  return map
}

async function active(r: NonNullable<Awaited<Rt>>): Promise<boolean> {
  return (await r.svc.authState()) === 'ok' && (await methodsLevel(r.store)) !== 'off'
}

function ask(r: NonNullable<Awaited<Rt>>, event: string): Promise<void> {
  let p = asked.get(event)
  if (!p) {
    p = (async () => {
      let note: string | null = null
      try {
        if (await active(r)) {
          note = jitNote(event, await r.core.ask('lesson_lookup', { role: runsIn.role, phase: JIT_PHASE[event], event }, { session: r.session, harness: runsIn.harness }))
        }
      } catch {
        note = null
      }
      notes.set(event, note)
    })()
    asked.set(event, p)
  }
  return p
}

async function take(waitFor: Promise<void>[]): Promise<string[]> {
  if (waitFor.length) {
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([Promise.all(waitFor), new Promise((res) => { timer = setTimeout(res, JIT_WAIT_MS) })])
    if (timer) clearTimeout(timer)
  }
  const out: string[] = []
  for (const [event, note] of notes) {
    if (given.has(event) || !note) continue
    given.add(event)
    out.push(note)
  }
  return out
}

export function jitAgain(): void {
  given = new Set()
}

function noteReading(r: NonNullable<Awaited<Rt>>, path: string, text: string | null, opening = false): Promise<void>[] {
  const kind = planKind(path) ?? 'state'
  const cur = readingOf(text, kind)
  const prev = readings.get(path.toLowerCase())
  const events = opening && !prev && cur.running && cur.done < cur.steps ? ['module_start'] : stateEvents(prev, cur)
  readings.set(path.toLowerCase(), cur)
  if (events.includes('delivery')) deliveryMoment = true
  const plan = parseState(text, kind).plan
  if (!allDone(plan) && plan.some((l) => /\.(?:html?|css|scss|sass|less|jsx|tsx|vue|svelte)\b/i.test(l)) && !asked.has('ui')) events.push('ui')
  return events.filter((e) => e in JIT_PHASE).map((e) => ask(r, e))
}

async function ownPlanStart(r: NonNullable<Awaited<Rt>>, p: string): Promise<Promise<void>[]> {
  if (folder === null || asked.has('module_start')) return []
  const abs = /^(?:[a-zA-Z]:)?\//.test(p)
  if (abs && !p.toLowerCase().startsWith(`${normPath(folder).replace(/\/+$/, '')}/`.toLowerCase())) return []
  ownPlan ??= await ownPlanRecorded(folder, r.readText)
  return ownPlan ? [ask(r, 'module_start')] : []
}

export function jitDeliveryTaken(): boolean {
  const was = deliveryMoment
  deliveryMoment = false
  return was
}

export async function jitStart(rt: Rt): Promise<void> {
  latest = rt
  try {
    const r = await rt
    if (!r || !(await active(r))) return
    const all = await r.store.get(JIT_SESSIONS_KEY)
    const at = isObj(all) ? all[r.session] : undefined
    const now = Date.now()
    await r.store.set(JIT_SESSIONS_KEY, withSession(all, r.session, now))
    touched = now
    if (typeof at === 'number' && now - at >= JIT_RESUME_IDLE_MS) void ask(r, 'resume')
  } catch {
  }
}

async function touch(r: NonNullable<Awaited<Rt>>): Promise<void> {
  const now = Date.now()
  if (now - touched < JIT_RESUME_IDLE_MS / 10) return
  touched = now
  try {
    if (!(await active(r))) return
    await r.store.set(JIT_SESSIONS_KEY, withSession(await r.store.get(JIT_SESSIONS_KEY), r.session, now))
  } catch {
  }
}

export async function jitPrompt(e: Obj, rt: Rt, cwd: () => Promise<string | null>): Promise<Obj> {
  if (e.agentId) return e
  latest = rt
  try {
    const r = await rt
    if (!r) return e
    await touch(r)
    const dir = await cwd().catch(() => null)
    folder = typeof dir === 'string' && dir ? dir : null
    ownPlan = null
    const path = typeof dir === 'string' && dir ? statePath(dir) : null
    const state = path ? await r.readText(path) : null
    const waits = path ? noteReading(r, path, state, true) : []
    for (const name of path && !holdsPlan(state) ? PLAN_FILES : []) {
      const beside = `${path!.slice(0, path!.lastIndexOf('/'))}/${name}`
      const text = await r.readText(beside)
      if (text !== null) waits.push(...noteReading(r, beside, text, true))
    }
    if (typeof e.text === 'string' && !e.text.startsWith('<') && (e.origin?.kind ?? 'composer') === 'composer' && asksForUi(e.text) && !asked.has('ui')) {
      waits.push(ask(r, 'ui'))
    }
    const due = await take([...waits, ...[...asked].filter(([ev]) => !notes.has(ev)).map(([, p]) => p)])
    return due.length ? { ...e, context: [...(Array.isArray(e.context) ? e.context : []), ...due] } : e
  } catch {
    return e
  }
}

const target = (e: Obj): string | null => {
  const p = e.file_path ?? e.notebook_path ?? e.path
  return typeof p === 'string' && p ? normPath(p) : null
}
const isPlanDoc = (p: string): boolean => {
  const kind = planKind(p)
  return kind === 'state' || kind !== null && folder !== null && PLAN_FILES.some((f) => p.toLowerCase() === statePath(folder!).replace(/[^/]*$/, f).toLowerCase())
}

export async function jitToolStart(e: Obj, rt: Rt): Promise<{ path: string | null; waits: Promise<void>[] } | null> {
  if (e.agentId || !['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(e.tool)) return null
  try {
    const p = target(e)
    const r = await rt
    if (!p || !r) return null
    const waits: Promise<void>[] = []
    if (UI_FILE_RX.test(p) && !asked.has('ui')) waits.push(ask(r, 'ui'))
    if (planKind(p) !== 'state') waits.push(...(await ownPlanStart(r, p)))
    if (!isPlanDoc(p) || planKind(p) !== 'state' && holdsPlan(await r.readText(statePath(folder!)))) return { path: null, waits }
    if (!readings.has(p.toLowerCase())) readings.set(p.toLowerCase(), readingOf(await r.readText(p), planKind(p)!))
    return { path: p, waits }
  } catch {
    return null
  }
}

export async function jitToolEnd(e: Obj, ran: Obj, started: { path: string | null; waits: Promise<void>[] } | null, rt: Rt): Promise<Obj> {
  if (e.agentId || !ran || ran.deny !== undefined) return ran
  try {
    const waits = started ? [...started.waits] : []
    let run: Promise<string | null> = Promise.resolve(null)
    if (started?.path) {
      const r = await rt
      const seen = readings.get(started.path.toLowerCase())
      if (r) waits.push(...noteReading(r, started.path, await r.readText(started.path)))
      const now = readings.get(started.path.toLowerCase())
      if (r && now && stateEvents(seen, now).includes('module_start')) run = pushStarted(r as any, started.path.slice(0, started.path.lastIndexOf('/')))
    }
    if (e.tool === 'ExitPlanMode' && ran.isError !== true) {
      const r = await rt
      if (r) waits.push(ask(r, 'module_start'))
    }
    if (!waits.length && ![...notes].some(([ev, n]) => n && !given.has(ev))) return ran
    const [notesDue, items] = await Promise.all([take(waits), run])
    const due = items ? [...notesDue, items] : notesDue
    return due.length ? { ...ran, context: [...(Array.isArray(ran.context) ? ran.context : []), ...due] } : ran
  } catch {
    return ran
  }
}

export async function jitTaskState(e: Obj, run: () => Promise<Obj>, dir: () => Promise<string | null>): Promise<Obj> {
  const plan = !e.agentId && typeof e.op === 'string' && e.op.startsWith('plan_')
  const r = plan ? await (latest ?? Promise.resolve(null)).catch(() => null) : null
  const path = r ? await dir().then((d) => (d ? statePath(d) : null), () => null) : null
  try {
    if (r && path && !readings.has(path.toLowerCase())) readings.set(path.toLowerCase(), readingOf(await r.readText(path)))
  } catch {}
  const ran = await run()
  if (e.op === 'user_equivalent') ownPlan = null
  return r && path ? jitToolEnd(e, ran, { path, waits: [] }, latest!) : ran
}

export function jitResetForTest(): void {
  asked = new Map()
  notes = new Map()
  given = new Set()
  readings = new Map()
  touched = 0
  deliveryMoment = false
  latest = null
  folder = null
  ownPlan = null
}
