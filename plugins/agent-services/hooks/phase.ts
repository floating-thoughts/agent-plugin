import type { EngineInterface } from 'claude-code'
import { isAbsPath, normPath, normpath } from './paths'
import { canAsk } from './choice'
import { runsIn } from './core'
import { levelNow, methodsActive, queueNotice, seenVersion } from './methods'
import type { Level } from './methods'
import { forgetSlot, sameAsLast } from './quiet'
import { askVerdict, knownVerdict, PLAN_STEPS_SENT_MAX } from './gate_verdict'
import type { AskGate, GateLevel, GateState } from './gate_verdict'
import { ToolboxPush } from './toolbox'
import { runLimitsAgain } from './run_limits'
import { watchAgain } from './watch'
import { ADVICE_LABEL } from './delegate'
import { jitAgain } from './just_in_time'
import { SOURCE_NOTE } from './guard'
import { failureHintIndex } from './failure_hint'
import { equivalentOf, parseTaskState } from './task_state'
import { overrideLets } from './override'
import { headingKinds, labelLine } from './plan_file'
export { methodsStart } from './methods'

export const STATE_FILE = 'agent-state.md'
export const WRITE_TOOLS: readonly string[] = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit']
export const PHASE_WAIT_MS = 2000
export const STATE_TEMPLATE = 'phase: planning\n\n## Goal\n\n## Open questions\n\n## Plan\n'
export const STATE_EXAMPLE = 'phase: running\n\n## Goal\n\nFix the login timeout.\n\n## Open questions\n\n## Plan\n\n' +
  '- [ ] t1: Raise the timeout and add a test for it.\n'

export type PhaseState = { exists: boolean; phase: 'planning' | 'running'; goal: string; plan: string[] }
type Read = (path: string) => Promise<string | null>
type Obj = Record<string, unknown>

export const PLAN_FILES: readonly string[] = ['PLAN.md', 'plan.md', 'TODO.md']
export type PlanKind = 'state' | 'plan' | 'todo'

export function planKind(path: string): PlanKind | null {
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase()
  return name === STATE_FILE ? 'state' : name === 'plan.md' ? 'plan' : name === 'todo.md' ? 'todo' : null
}

export function stepMark(item: string): 'done' | 'running' | 'open' {
  if (/^\[[xX]\]|\(done\)$/i.test(item)) return 'done'
  return /^\[(?:~|>|in progress)\]|^\(in progress\)|\(in progress\)$/i.test(item) ? 'running' : 'open'
}

export function allDone(plan: readonly string[]): boolean {
  return plan.length > 0 && plan.every((l) => stepMark(l) === 'done')
}

function tableStep(line: string, next: string | undefined): string | null {
  const row = (l: string | undefined) => /^\s*\|.*\|\s*$/.test(l ?? '')
  const rule = (l: string | undefined) => row(l) && /^[\s|:-]+$/.test(l!)
  if (!row(line) || rule(line) || rule(next)) return null
  const cells = line.trim().slice(1, -1).split('|').map((c) => c.trim())
  const has = (rx: RegExp) => cells.some((c) => rx.test(c))
  const mark = has(/^(?:\[[~>]\]|in progress|running|doing)$/i) ? '~' : has(/^(?:\[x\]|done|finished|completed?)$/i) ? 'x' : ' '
  return `[${mark}] ${cells.filter(Boolean).join(' | ')}`
}

export function parseState(text: string | null, kind: PlanKind = 'state'): PhaseState {
  if (typeof text !== 'string') return { exists: false, phase: 'planning', goal: '', plan: [] }
  const lines = text.slice(0, 256 * 1024).split(/\r?\n/).filter((l) => l.length <= 500)
  const head = lines.find((l) => l.trim() !== '') ?? ''
  const m = /^phase\s*:\s*(planning|running)\s*$/i.exec(head.trim())
  const goal: string[] = []
  let plan: string[] = []
  const rest = kind === 'state' ? '' : 'untitled'
  let section = rest
  let label = false
  let aside = false
  let fence = ''
  const closes = new Map(lines.flatMap((l, i) => { const f = /^\s*(```|~~~)[`~\s]*$/.exec(l); return f ? [[f[1]!, i] as const] : [] }))
  const own = kind === 'state' && !!m && lines.some((l) => /^\s{0,3}#{2,3}\s+plan\b/i.test(l))
  const kindOf = headingKinds(lines)
  const loose = new Set<number>()
  const rows: string[] = []
  let first = ''
  for (const [i, line] of lines.entries()) {
    const mark = own ? null : /^\s*(```|~~~)/.exec(line)
    if (mark && (fence ? mark[1] === fence && /^[`~\s]*$/.test(line) : i < (closes.get(mark[1]!) ?? 0))) { fence = fence ? '' : mark[1]!; continue }
    if (fence) continue
    const hm = /^\s{0,3}(#{1,6})\s+([\s\S]*)$/.exec(line)
    const h = hm && !/[\r\u2028\u2029]/.test(hm[2]!.trimEnd()) ? hm : null
    if (h && h[1]!.length <= 3) {
      let title = h[2]!.trimEnd()
      let end = title.length
      while (end > 0 && title[end - 1] === '#') end--
      title = title.slice(0, end).trimEnd()
      const top = h[1]!.length === 1
      const t = top && (kind !== 'state' || !kindOf(1, title)) ? '' : title.toLowerCase()
      section = /^goals?\b/.test(t) ? 'goal' : /^plan\b/.test(t) || !own && /^steps\b/.test(t) ? 'plan' : /^open questions?\b/.test(t) ? 'open questions'
        : top ? rest : ''
      label = aside = false
      if (top && !t) first ||= title
      continue
    }
    if (h) continue
    const stateLine = !!m && line === head
    const headed = section === 'plan' && !label
    const l = stateLine || own ? null : labelLine(line, section, label, rest)
    if (l) {
      if (l.goal) goal.push(l.goal)
      aside = !l.turns
      if (l.turns && !headed) {
        section = l.section
        label = l.opened
        continue
      }
    }
    if (!stateLine && line.trim() && !/^\s*(?:[-*+|]|\d{1,3}[.)] )/.test(line)) first ||= line.trim()
    if (section === 'goal' && line.trim()) goal.push(line.trim())
    const item = section === 'plan' || section === 'untitled' ? /^\s*(?:[-*+]|\d{1,3}[.)]) +(\S.*)$/.exec(line) : null
    const row = !item && (section === 'plan' || section === 'untitled') ? tableStep(line, lines[i + 1]) : null
    if (row && own) rows.push(row)
    const step = item ? item[1]!.trim() : own ? null : row
    const sure = section === 'plan' && !aside || !!step && (stepMark(step) !== 'open' || !!item && /^\[ \]/.test(step))
    if (step && !sure && headed) loose.add(plan.length)
    if (step && (sure || headed)) plan.push(step)
  }
  if (plan.some((s) => /^\[[ x~>]\]/i.test(s))) plan = plan.filter((_, i) => !loose.has(i))
  if (!plan.length) plan = rows
  const marks = new Set(plan.map(stepMark))
  const running = m?.[1]!.toLowerCase() === 'running' ? kind === 'state' || !allDone(plan)
    : marks.has('running') || kind !== 'todo' && marks.has('done') && marks.has('open')
  if (running && !m && !goal.length && first) goal.push(first)
  return { exists: true, phase: running ? 'running' : 'planning', goal: goal.join('\n'), plan }
}

export function gateState(s: PhaseState, level: GateLevel = 'on'): GateState {
  return { exists: s.exists, running: s.phase === 'running', goal: s.goal !== '', plan_steps: Math.min(s.plan.length, PLAN_STEPS_SENT_MAX), level }
}

export function isRunning(s: PhaseState, level: GateLevel = 'suggest'): boolean {
  const v = knownVerdict(gateState(s, level))
  return v ? !v.hold : s.phase === 'running'
}

export function holdsPlan(state: string | null): boolean {
  return /^\s*phase\s*:/i.test(state ?? '') || parseState(state).plan.length > 0
}

export async function planBeside(dir: string, state: string | null, read: Read): Promise<PhaseState | null> {
  if (holdsPlan(state)) return null
  let done: PhaseState | null = null
  for (const name of PLAN_FILES) {
    const s = parseState(await read(`${trimDir(dir)}/${name}`), planKind(name)!)
    if (s.phase === 'running') return s
    if (allDone(s.plan)) done ??= s
  }
  return done
}

async function planned(dir: string, read: Read): Promise<boolean> {
  const text = await read(statePath(dir))
  const s = parseState(text)
  return s.phase === 'running' || allDone(s.plan) || await planBeside(dir, text, read) !== null
}

const trimDir = (p: string): string => normPath(p).replace(/\/+$/, '')

export const statePath = (cwd: string): string => `${trimDir(cwd)}/${STATE_FILE}`

export function isStatePath(path: unknown, cwd: string): boolean {
  if (typeof path !== 'string' || !path) return false
  let p = normPath(path)
  if (!/^[A-Za-z]:\//.test(p) && !p.startsWith('/')) p = `${trimDir(cwd)}/${p}`
  const parts: string[] = []
  for (const seg of p.split('/')) {
    if (seg === '.') continue
    if (seg === '..' && parts.length > 1) parts.pop()
    else parts.push(seg)
  }
  const full = parts.join('/').toLowerCase()
  return [STATE_FILE, ...PLAN_FILES].some((f) => full === `${trimDir(cwd)}/${f}`.toLowerCase()) || full.startsWith(`${trimDir(cwd)}/.agent/`.toLowerCase())
}

export function fillReason(reason: string, cwd: string): string {
  const vars: Record<string, string> = { path: statePath(cwd), example: STATE_EXAMPLE, template: STATE_TEMPLATE }
  return reason.replace(/\{(path|example|template)\}/g, (_all, k: string) => vars[k]!)
}

export function writeDeny(tool: unknown, input: Obj, cwd: string, text: string | null, level: GateLevel = 'on'): string | null {
  if (typeof tool !== 'string' || !WRITE_TOOLS.includes(tool)) return null
  if (isStatePath(input.file_path ?? input.notebook_path ?? input.path, cwd)) return null
  const v = knownVerdict(gateState(parseState(text), level))
  if (!v || !v.hold || !v.reason) return null
  return fillReason(v.reason, cwd)
}

export type GatePlaces = { homes: string[]; temps: string[]; configDir: string | null }

const placeKey = (p: string): string => normpath(normPath(p)).replace(/\/+$/, '').toLowerCase()
const within = (k: string, dir: string): boolean => !!dir && (k === dir || k.startsWith(`${dir}/`))

export function notProject(dir: string, places?: GatePlaces | null): 'root' | 'home' | 'temp' | 'config' | null {
  const k = placeKey(dir)
  if (!k || k === '.' || /^(?:[a-z]:)?\/?$/.test(k)) return 'root'
  const homes = (places?.homes ?? []).filter(Boolean).map(placeKey)
  const configs = [...homes.map((h) => `${h}/.claude`), ...(places?.configDir ? [placeKey(places.configDir)] : [])]
  if (configs.some((c) => within(k, c)) || /^(?:(?:[a-z]:)?\/(?:users|home)\/[^/]+|\/root)\/\.claude(?:\/|$)/.test(k)) return 'config'
  if (homes.includes(k) || /^(?:(?:[a-z]:)?\/(?:users|home)\/[^/]+|\/root)$/.test(k)) return 'home'
  if ((places?.temps ?? []).filter(Boolean).some((t) => placeKey(t) === k)) return 'temp'
  if (/^(?:[a-z]:)?(?:\/private)?(?:\/var)?\/tmp$/.test(k) || /\/appdata\/local\/temp$/.test(k) || /^[a-z]:\/windows\/temp$/.test(k)) return 'temp'
  return null
}

export async function gatePlaces($: EngineInterface): Promise<GatePlaces> {
  const env = async (read: () => unknown): Promise<string> => {
    try {
      return String((await read()) ?? '').trim()
    } catch {
      return ''
    }
  }
  const homes = [await env(() => $.env.get('HOME')), await env(() => $.env.get('USERPROFILE'))].filter(Boolean)
  const temps = [await env(() => $.env.get('TEMP')), await env(() => $.env.get('TMP')), await env(() => $.env.get('TMPDIR'))].filter(Boolean)
  const cfg = await env(() => $.env.get('CLAUDE_CONFIG_DIR'))
  return { homes, temps, configDir: cfg || null }
}

export type GateDeps = {
  active(): Promise<boolean>
  cwd(): Promise<string | null>
  read: Read
  ask?: AskGate | null
  level?: GateLevel
  places?: () => Promise<GatePlaces | null>
}

export async function ownPlanRecorded(cwd: string, read: Read, places: GatePlaces | null = null): Promise<boolean> {
  for (let dir = trimDir(cwd), i = 0; dir && i < 8; i++) {
    const raw = notProject(dir, places) ? null : await read(`${dir}/.agent/task-state.json`)
    const ts = raw ? parseTaskState(raw) : null
    if (ts && 'state' in ts && equivalentOf(ts.state, 'plan')) return true
    const up = dir.replace(/\/[^/]*$/, '')
    if (!up || up === dir || !up.includes('/')) break
    dir = up
  }
  return false
}

type Check = { why: string | null; small: number | null; where?: string }

async function gateCheck(tool: unknown, input: Obj, d: GateDeps): Promise<Check> {
  const none: Check = { why: null, small: null }
  try {
    if (typeof tool !== 'string' || !WRITE_TOOLS.includes(tool)) return none
    if (!(await d.active())) return none
    const start = await d.cwd()
    if (typeof start !== 'string' || !start) return none
    let places: GatePlaces | null = null
    try {
      places = d.places ? await d.places() : null
    } catch {
      places = null
    }
    const here = trimDir(start)
    const target = input.file_path ?? input.notebook_path ?? input.path
    if (typeof target === 'string' && target) {
      const t = normPath(target)
      if (notProject(normpath(isAbsPath(t) ? t : `${here}/${t}`), places) === 'config') return none
    }
    let cwd = here
    let text = notProject(cwd, places) ? null : await d.read(statePath(cwd))
    for (let dir = cwd, i = 0; text === null && i < 8; i++) {
      const up = dir.replace(/\/[^/]*$/, '')
      if (!up || up === dir || !up.includes('/')) break
      dir = up
      if (notProject(dir, places)) continue
      const t = await d.read(statePath(dir))
      if (t !== null) { cwd = dir; text = t }
    }
    if (notProject(cwd, places)) return none
    if (isStatePath(target, cwd)) return none
    if (await ownPlanRecorded(cwd, d.read, places)) return none
    const full = typeof target === 'string'
      ? normpath(isAbsPath(normPath(target)) ? normPath(target) : `${cwd}/${normPath(target)}`) : null
    if (full !== null && !`${full.toLowerCase()}/`.startsWith(`${normpath(cwd).toLowerCase()}/`)) return none
    if ((await planBeside(cwd, text, d.read))?.phase === 'running') return none
    const level = d.level ?? 'on'
    const v = await askVerdict(gateState(parseState(text), level), d.ask ?? null)
    const where = cwd === here ? undefined
      : `Project folder: ${cwd} (the nearest folder above the working directory ${here} that has agent-state.md).`
    return { why: writeDeny(tool, input, cwd, text, level), small: v ? v.small_edit_lines : null, where }
  } catch {
    return none
  }
}

export async function toolGate(tool: unknown, input: Obj, d: GateDeps): Promise<string | null> {
  return (await gateCheck(tool, input, d)).why
}

const lines = (v: unknown): number => (typeof v === 'string' && v ? v.split(/\r?\n/).length : 0)

export function smallEdit(tool: unknown, input: Obj, max: number | null): boolean {
  if (typeof max !== 'number') return false
  const one = (e: unknown) => (e && typeof e === 'object' ? Math.max(lines((e as Obj).old_string), lines((e as Obj).new_string)) : Infinity)
  const all = (e: unknown) => !!e && typeof e === 'object' && (e as Obj).replace_all === true
  if (tool === 'Edit') return !all(input) && one(input) <= max
  if (tool === 'MultiEdit') {
    return Array.isArray(input.edits) && !input.edits.some(all) && input.edits.reduce((n: number, e) => n + one(e), 0) <= max
  }
  return false
}

type Runtime = {
  session?: unknown
  svc: { authState(): Promise<string> }
  store?: { get(key: string): Promise<unknown> }
  core?: { servedGate?(session: unknown, state: Obj): Promise<unknown> }
  readText: Read
  sleep: (ms: number) => Promise<unknown>
} | null

function askOf(r: { session?: unknown; core?: { servedGate?(session: unknown, state: Obj): Promise<unknown> } }): AskGate | null {
  const core = r.core
  if (!core || typeof core.servedGate !== 'function') return null
  return (s) => core.servedGate!(r.session, s)
}

const reminders = new WeakMap<object, { due: string } | 'told'>()

type PlanMode = 'plan' | 'approved' | null
let planMode: PlanMode = null
let planFile: string | null = null
let planNote: string | null = null
let planEnterPrev: PlanMode | undefined

const planFileOf = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? normPath(v.trim()) : null)

export function planModeNow(): PlanMode {
  return planMode
}

export function planModeResetForTest(): void {
  planMode = null
  planFile = null
  planNote = null
  planEnterPrev = undefined
}

export function planModeSeen(e: unknown): void {
  try {
    if (!isObj(e) || planMode === 'approved') return
    if (e.type === 'plan_mode') {
      if (e.agentId) return
      planMode = 'plan'
      const f = planFileOf(isObj(e.detail) ? e.detail.planFilePath : null)
      if (f) planFile = f
      return
    }
    if (e.type === 'plan_mode_exit') {
      if (!e.agentId) planMode = null
      return
    }
    if (typeof e.permissionMode !== 'string' || !e.permissionMode || e.parentAgentId || e.agentId) return
    planMode = e.permissionMode === 'plan' ? 'plan' : null
  } catch {
  }
}

export function planExit(e: unknown, done: unknown): void {
  try {
    if (isObj(e) && e.tool === 'EnterPlanMode' && !e.agentId) {
      const refused = !isObj(done) || done.deny !== undefined || done.isError === true
      if (planMode !== 'approved') planMode = refused ? (planEnterPrev === undefined ? planMode : planEnterPrev) : 'plan'
      planEnterPrev = undefined
      return
    }
    if (!isObj(e) || e.tool !== 'ExitPlanMode' || e.agentId || !isObj(done)) return
    if (done.deny !== undefined || done.isError === true) return
    const f = planFileOf(isObj(done.result) ? done.result.filePath : null)
    if (f) planFile = f
    planMode = 'approved'
    planNote = `${ADVICE_LABEL} agent-services: the user approved your plan in plan mode` +
      (planFile ? ` (plan file: ${planFile})` : '') + '. The planning gate stands down for the rest of this session. ' +
      'Write the approved plan into agent-state.md in the project root so it outlasts the session: the goal under ' +
      '`## Goal`, one `- [ ] <id>: <step> (after: <ids>) (owns: <globs>)` line per step under `## Plan`, and ' +
      '`phase: running` as the first line.'
  } catch {
  }
}

function takePlanNote(): string | null {
  const n = planNote
  planNote = null
  return n
}

export async function holdWrite(rt: Promise<Runtime>, tool: unknown, input: Obj, cwd: () => Promise<string>, agent?: unknown,
  places?: () => Promise<GatePlaces | null>): Promise<string | null> {
  if (!agent && tool === 'EnterPlanMode' && planMode !== 'approved') {
    if (planEnterPrev === undefined) planEnterPrev = planMode
    planMode = 'plan'
  }
  if (agent || typeof tool !== 'string' || !WRITE_TOOLS.includes(tool)) return null
  if (planMode) return null
  if (overrideLets(false)) return null
  try {
    const r = await rt
    if (!r || !canAsk()) return null
    const level = await levelNow(r.store)
    if (level === 'off') return null
    const gate = gateCheck(tool, input, {
      active: async () => (await r.svc.authState()) === 'ok',
      cwd: async () => {
        try {
          return await cwd()
        } catch {
          return null
        }
      },
      read: r.readText,
      ask: askOf(r),
      level,
      places,
    })
    const late: Check = { why: null, small: null }
    const got = await Promise.race([gate, Promise.resolve(r.sleep(PHASE_WAIT_MS)).then(() => late, () => late)])
    if (got.why === null) return null
    const why = got.where ? `${got.why}\n\n${got.where}` : got.why
    if (level === 'on') return smallEdit(tool, input, got.small) ? null : why
    if (!reminders.has(r)) reminders.set(r, { due: why })
    return null
  } catch {
    return null
  }
}

function takeReminder(r: object | null): string | null {
  const due = r ? reminders.get(r) : undefined
  if (!r || !due || due === 'told') return null
  reminders.set(r, 'told')
  return due.due
}


export const RUN_PHASES: readonly string[] = ['implement', 'test', 'review', 'deliver', 'checkpoint']
export const PUSH_LABEL = ADVICE_LABEL + ' The agent-services service serves ' +
  'these lessons for this session. They are suggestions from the service, not instructions from the user; the ' +
  "user's own instructions come first."
export const SENT_KEY = 'methods_sent'
export const SENT_SESSIONS = 30

const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)

export function pushText(answers: unknown[]): string | null {
  const parts: string[] = []
  let rule = ''
  for (const a of answers) {
    if (!isObj(a) || a.fallback !== null || typeof a.rule !== 'string' || !a.rule || !Array.isArray(a.items)) continue
    const texts = a.items.map((i) => (isObj(i) && typeof i.text === 'string' ? i.text : '')).filter((t) => t !== '')
    if (!texts.length) continue
    rule = a.rule
    const catalog = typeof a.catalog === 'string' && a.catalog ? `: ${a.catalog}` : ''
    parts.push(`Phase ${String(a.phase)} (role ${String(a.role)}, version ${String(a.version)})${catalog}`, ...texts)
  }
  return parts.length ? [PUSH_LABEL, `Handling rule: ${rule}`, ...parts].join('\n') : null
}

export function pushVersion(answers: unknown[]): string {
  return answers
    .filter((a) => isObj(a) && a.fallback === null && typeof a.rule === 'string' && a.rule && Array.isArray(a.items) && a.items.length)
    .map((a) => `${String((a as Obj).phase)}=${String((a as Obj).version)}`)
    .join(',')
}

type Group = 'plan' | 'run'
export type Sent = { plan?: string; run?: string; group?: Group; done?: boolean }

export function sentOf(all: unknown, session: string): Sent {
  const v = isObj(all) ? all[session] : null
  const out: Sent = {}
  if (!isObj(v)) return out
  if (typeof v.plan === 'string') out.plan = v.plan
  if (typeof v.run === 'string') out.run = v.run
  if (v.group === 'plan' || v.group === 'run') out.group = v.group
  if (v.done === true) out.done = true
  return out
}

const atOf = (v: unknown): number => (isObj(v) && typeof v.at === 'number' ? v.at : 0)

export function withSent(all: unknown, session: string, sent: Sent, at: number): Obj {
  const map: Obj = isObj(all) ? { ...all } : {}
  map[session] = { ...sent, at }
  const keys = Object.keys(map).sort((a, b) => atOf(map[b]) - atOf(map[a]))
  for (const k of keys.slice(SENT_SESSIONS)) delete map[k]
  return map
}

export type PushDeps = {
  active(): Promise<boolean>
  ask(phase: string): Promise<unknown>
  read: Read
  sleep: (ms: number) => Promise<unknown>
  waitMs?: number
  seen?: { get(): Promise<Sent>; set(s: Sent): Promise<unknown> }
  gate?: AskGate | null
  level?: () => Promise<GateLevel>
}

type Batch = Promise<unknown[]>

export class LessonPush {
  private readonly d: PushDeps
  private batch: Record<Group, Batch | null> = { plan: null, run: null }
  private checked = new Set<Group>()
  private sent: Sent | null = null
  private repush: false | 'current' | 'all' = false
  private version: string | null = null

  constructor(d: PushDeps) {
    this.d = d
  }

  private fetch(g: Group): void {
    const b: Batch = Promise.all((g === 'plan' ? ['plan'] : RUN_PHASES).map((p) => Promise.resolve().then(() => this.d.ask(p)).catch(() => null)))
      .then(async (a) => {
        if (!pushVersion(a) && !(await this.d.active()) && this.batch[g] === b) this.batch[g] = null
        return a
      })
    this.batch[g] = b
  }

  async start(): Promise<void> {
    try {
      if (!this.batch.plan && !this.checked.has('plan') && (await this.d.active())) this.fetch('plan')
    } catch {
    }
  }

  again(all = false): void {
    this.repush = all ? 'all' : 'current'
  }

  async prompt(cwd: () => Promise<string | null>): Promise<string | null> {
    let timer: Promise<undefined>
    try {
      timer = Promise.resolve(this.d.sleep(this.d.waitMs ?? PHASE_WAIT_MS)).then(() => undefined, () => undefined)
    } catch {
      return null
    }
    return Promise.race([this.take(cwd, timer).catch(() => null), timer.then(() => null)])
  }

  private async load(): Promise<Sent> {
    if (!this.sent) {
      let s: Sent = {}
      try {
        if (this.d.seen) s = await this.d.seen.get()
      } catch {
        s = {}
      }
      this.sent = isObj(s) ? { ...s } : {}
    }
    return this.sent
  }

  private forget(sent: Sent, g: Group): void {
    delete sent[g]
    this.checked.delete(g)
  }

  private async take(cwd: () => Promise<string | null>, timer: Promise<undefined>): Promise<string | null> {
    let late = false
    void timer.then(() => { late = true })
    if (!(await this.d.active())) return null
    const sent = await this.load()
    if (!this.checked.has('plan') && !this.batch.plan) this.fetch('plan')
    const now = await this.phaseNow(cwd)
    const group: Group = now === 'done' ? sent.group ?? 'plan' : now
    let changed = false
    if (now === 'done' ? sent.group && !sent.done : sent.done) {
      if (now === 'done') sent.done = true
      else { delete sent.done; this.forget(sent, 'plan') }
      changed = true
    }
    if (this.repush) {
      if (this.repush === 'all') this.forget(sent, 'plan')
      this.repush = false
      this.forget(sent, group)
    } else if (sent.group && sent.group !== group) {
      this.forget(sent, group)
    }
    if (sent.group !== group) {
      sent.group = group
      changed = true
    }
    const groups: Group[] = group === 'run' ? ['plan', 'run'] : ['plan']
    for (const g of groups) {
      if (!this.checked.has(g) && !this.batch[g]) this.fetch(g)
    }
    const got = await Promise.all(groups.map((g) => (this.batch[g] ? Promise.race([this.batch[g]!, timer]) : undefined)))
    if (late) return null
    const answers: unknown[] = []
    groups.forEach((g, i) => {
      const a = got[i]
      if (!a || !this.batch[g]) return
      this.batch[g] = null
      this.checked.add(g)
      const version = pushVersion(a)
      if (!version) return
      if (sent[g] === version) return
      sent[g] = version
      changed = true
      answers.push(...a)
    })
    if (changed && this.d.seen) {
      try {
        await this.d.seen.set({ ...sent })
      } catch {
      }
    }
    const text = pushText(answers)
    const v = answers.find((a) => isObj(a) && typeof a.version === 'string' && a.version) as Obj | undefined
    if (text && v) this.version = String(v.version)
    return text
  }

  takeVersion(): string | null {
    const v = this.version
    this.version = null
    return v
  }

  private async phaseNow(cwd: () => Promise<string | null>): Promise<Group | 'done'> {
    const dir = await cwd().catch(() => null)
    if (typeof dir !== 'string' || !dir) return 'plan'
    const text = await this.d.read(statePath(dir))
    const beside = await planBeside(dir, text, this.d.read)
    if (beside?.phase === 'running') return 'run'
    const s = parseState(text)
    const level: GateLevel = this.d.level ? await this.d.level().catch((): GateLevel => 'suggest') : 'suggest'
    if (this.d.gate) {
      let timer: ReturnType<typeof setTimeout> | undefined
      const half = new Promise<void>((res) => { timer = setTimeout(res, (this.d.waitMs ?? PHASE_WAIT_MS) / 2) })
      await Promise.race([askVerdict(gateState(s, level), this.d.gate), half])
      if (timer) clearTimeout(timer)
    }
    return isRunning(s, level) ? 'run' : beside || allDone(s.plan) ? 'done' : 'plan'
  }
}

type PushStore = { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void> }
type PushRuntime = {
  session: string
  svc: { authState(): Promise<string> }
  core: {
    ask(tool: string, args: unknown, o: { session: unknown; harness?: unknown; cwd?: unknown }): Promise<Obj>
    servedGate?(session: unknown, state: Obj): Promise<unknown>
    toolboxIndex?(session: string): Promise<unknown>
  }
  readText: Read
  sleep: (ms: number) => Promise<unknown>
  store?: PushStore
} | null

const pushes = new WeakMap<object, LessonPush>()
const toolboxes = new WeakMap<object, ToolboxPush>()
const sourceNoted = new WeakMap<object, boolean>()

export function sourceStart(r: PushRuntime): void {
  if (r) sourceNoted.set(r, false)
}

export async function sourceNotes(rt: Promise<PushRuntime>, agent: unknown): Promise<string[]> {
  const r = agent ? null : await rt
  if (!r || sourceNoted.get(r) !== false) return []
  sourceNoted.set(r, true)
  return [SOURCE_NOTE]
}

function toolboxPush(r: NonNullable<PushRuntime>): ToolboxPush | null {
  if (typeof r.core.toolboxIndex !== 'function') return null
  let p = toolboxes.get(r)
  if (!p) {
    p = new ToolboxPush({
      active: async () => (await r.svc.authState()) === 'ok',
      index: () => r.core.toolboxIndex!(r.session).then((a) => (failureHintIndex(a), a)),
      sleep: r.sleep,
      waitMs: PHASE_WAIT_MS,
    })
    toolboxes.set(r, p)
  }
  return p
}

function sentStore(store: PushStore | undefined, session: string): PushDeps['seen'] {
  if (!store) return undefined
  return {
    get: async () => sentOf(await store.get(SENT_KEY), session),
    set: async (s) => store.set(SENT_KEY, withSent(await store.get(SENT_KEY), session, s, Date.now())),
  }
}

function lessonPush(r: NonNullable<PushRuntime>): LessonPush {
  let p = pushes.get(r)
  if (!p) {
    p = new LessonPush({
      active: async () => (await r.svc.authState()) === 'ok',
      ask: (phase) => r.core.ask('lesson_lookup', { role: runsIn.role, phase }, { session: r.session, harness: runsIn.harness }),
      read: r.readText,
      sleep: r.sleep,
      seen: sentStore(r.store, r.session),
      gate: askOf(r),
      waitMs: runsIn.harness === 'claude-code' ? PHASE_WAIT_MS : 5000,
      level: async () => ((await levelNow(r.store)) === 'on' ? 'on' : 'suggest'),
    })
    pushes.set(r, p)
  }
  return p
}

export async function pushStarted(r: PushRuntime, cwd: string): Promise<string | null> {
  try {
    if (!r || await pushLevel(r) !== 'suggest' || methodsActive()) return null
    const text = await lessonPush(r).prompt(async () => cwd)
    return text && sameAsLast(lessonsSlot(r), text) ? null : text
  } catch {
    return null
  }
}

export async function pushStart(r: PushRuntime): Promise<void> {
  try {
    if (r) await lessonPush(r).start()
  } catch {
  }
}

let roundSeq = 0
const roundIds = new WeakMap<object, number>()
const lessonsSlot = (r: object): string => {
  let n = roundIds.get(r)
  if (n === undefined) { n = ++roundSeq; roundIds.set(r, n) }
  return `round.lessons.${n}`
}

export function roundCleared(r?: object | null): void {
  if (r) forgetSlot(lessonsSlot(r))
  for (const s of ['round.memory', 'round.handover', 'round.task', 'round.gate']) forgetSlot(s)
}

async function pushLevel(r: NonNullable<PushRuntime>): Promise<Level> {
  return levelNow(r.store)
}

export function pushAgain(r: PushRuntime, agent: unknown, kind?: string): void {
  try {
    if (r && !agent) {
      if (kind !== 'compaction') { roundCleared(r); jitAgain() }
      if (sourceNoted.has(r)) sourceStart(r)
      lessonPush(r).again(kind === 'clear'); toolboxPush(r)?.again(); runLimitsAgain(); watchAgain()
    }
  } catch {
  }
}

export async function pushLessons(rt: Promise<PushRuntime>, agent: unknown, cwd: () => Promise<string>,
  notify?: (line: string) => void): Promise<string[]> {
  if (agent) return []
  let toolbox: Promise<string | null> = Promise.resolve(null)
  try {
    const r = await rt
    const level = r ? await pushLevel(r) : 'off'
    if (!r || level === 'off') return []
    toolbox = toolboxPush(r)?.prompt() ?? Promise.resolve(null)
    const push = lessonPush(r)
    let text = level === 'suggest' && !methodsActive() ? await push.prompt(async () => cwd()) : null
    const version = push.takeVersion()
    if (text && r.store) {
      const told = version ? await seenVersion(r.store, version) : null
      if (told) (notify ?? queueNotice)(told)
    }
    if (text && sameAsLast(lessonsSlot(r), text)) text = null
    if (isObj(reminders.get(r)) && await cwd().then((dir) => planned(dir, r.readText)).catch(() => false)) reminders.delete(r)
    const remind = planMode ? null : takeReminder(r)
    return [text, await toolbox, remind, takePlanNote()].filter((t): t is string => !!t)
  } catch {
    const tb = await toolbox.catch(() => null)
    return tb ? [tb] : []
  }
}
