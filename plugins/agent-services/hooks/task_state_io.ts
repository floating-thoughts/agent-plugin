import type { EngineInterface } from 'claude-code'
import { ensureAgentIgnore } from './agent_files'
import { dataDir } from './engine_env'
import { appendLines, applyOp, capState, decisionLine, emptyState, isFileOp, isWriteOp, lessonParagraph, mergeStates, parseTaskState, planEdit, recoverPlaceholders, renderMarkdown, resumeNote, type FileEdit, type OpCtx, type TaskState } from './task_state'
import { isAbsPath, normPath, normpath } from './paths'
import { readPlan } from './plan_file'
import { NOTE_PREFIX } from './review'
import { silence as quietSilence } from './quiet'

type Mask = (text: string) => string
type Raw = { kind: 'absent' } | { kind: 'error' } | { kind: 'big' } | { kind: 'text'; text: string }

const slashed = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '')
const iso = (ms: number): string => new Date(ms).toISOString()

export function localDate(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
const NO_PROJECT = 'No project folder was found (the session\'s folder could not be read); nothing was written. Open the session in a project folder, or add agent-state.md to one.'

export type Refusal = { dir: string; kind: 'home' | 'temp' | 'root' }

export function errorBrief(err: unknown, mask?: Mask): string {
  try {
    const name = String((err as any)?.name || (err as any)?.constructor?.name || typeof err).slice(0, 40)
    if (!mask) return name
    const msg = mask(String((err as any)?.message ?? err ?? '')).replace(/\s+/g, ' ').trim().slice(0, 120)
    return msg ? `${name}: ${msg}` : name
  } catch {
    return 'Error'
  }
}

export function refusalText(r: Refusal, stale: boolean, verb: 'written' | 'read' = 'written'): string {
  const shown = /^[A-Za-z]:$/.test(r.dir) || !r.dir ? `${r.dir}/` : r.dir
  const what = r.kind === 'home' ? 'your home folder' : r.kind === 'temp' ? 'a temp folder' : 'a drive root'
  const path = taskStatePaths(r.dir).json
  return `No project folder was found: ${shown} is ${what}, and task state is kept only inside a project folder; nothing was ${verb}. ` +
    `Run this from the project folder${stale ? `. A stale record from an older version exists at ${path}; the plugin no longer reads it here, so close it by editing that file by hand if needed` : ''}.`
}

async function worktreeRepo($: EngineInterface, dir: string): Promise<string | null> {
  try {
    const common = /^gitdir:\s*(.+)[\\/]worktrees[\\/][^\\/]+$/.exec(String(await $.fs.read(`${dir}/.git`)).trim())?.[1]
    if (!common) return null
    return normpath(isAbsPath(normPath(common)) ? normPath(common) : `${dir}/${common}`).replace(/\/\.git$/, '')
  } catch {
    return null
  }
}

export async function projectDir($: EngineInterface, start?: string): Promise<string | null> {
  try {
    const root = slashed(String(await $.session.root()))
    const key = (p: string): string => normPath(p).toLowerCase()
    let dir = slashed(start ?? String(await $.session.cwd()))
    let tree: { dir: string; repo: string } | null = null
    for (let i = 0; i < 12 && dir; i++) {
      if (await $.fs.exists(`${dir}/agent-state.md`).catch(() => false)) return tree && key(tree.repo) !== key(dir) ? tree.dir : dir
      if (!tree && `${key(root)}/`.startsWith(`${key(dir)}/`)) {
        const repo = await worktreeRepo($, dir)
        if (repo) tree = { dir, repo }
      }
      const up = dir.replace(/\/[^/]*$/, '')
      if (!up || up === dir || !up.includes('/')) break
      dir = up
    }
    return root || null
  } catch {
    return null
  }
}

export async function projectWriteDir($: EngineInterface, start?: string): Promise<string | null> {
  return (await writeTarget($, start)).dir
}

export async function writeTarget($: EngineInterface, start?: string): Promise<{ dir: string | null; refused: Refusal | null }> {
  try {
    const dir = await projectDir($, start)
    if (!dir) return { dir: null, refused: null }
    const key = (p: string): string => slashed(p).toLowerCase()
    const env = async (read: () => unknown): Promise<string> => {
      try {
        return String((await read()) ?? '').trim()
      } catch {
        return ''
      }
    }
    const homes = [await env(() => $.env.get('HOME')), await env(() => $.env.get('USERPROFILE'))]
    const temps = [await env(() => $.env.get('TEMP')), await env(() => $.env.get('TMP')), await env(() => $.env.get('TMPDIR'))]
    const k = key(dir)
    const no = (kind: Refusal['kind']) => ({ dir: null, refused: { dir: slashed(dir), kind } })
    if (!k || /^(?:[a-z]:)?$/.test(k)) return no('root')
    if (homes.some((h) => h && key(h) === k)) return no('home')
    if (temps.some((h) => h && key(h) === k)) return no('temp')
    if (/^(?:[a-z]:)?(?:\/private)?(?:\/var)?\/tmp$/.test(k) || /\/appdata\/local\/temp$/.test(k) || /^[a-z]:\/windows\/temp$/.test(k)) return no('temp')
    return { dir, refused: null }
  } catch {
    return { dir: null, refused: null }
  }
}

export async function noProjectNote($: EngineInterface, start?: string, verb: 'written' | 'read' = 'written'): Promise<string> {
  try {
    const t = await writeTarget($, start)
    if (!t.refused) return NO_PROJECT
    const stale = !!(await $.fs.exists(taskStatePaths(t.refused.dir).json).catch(() => false))
    return refusalText(t.refused, stale, verb)
  } catch {
    return NO_PROJECT
  }
}

export async function jobsDir($: EngineInterface): Promise<string | null> {
  const dir = await projectWriteDir($)
  if (dir) return dir
  try {
    const data = slashed(await dataDir($))
    return data && data !== '/.agent-services' ? `${data}/no-project` : null
  } catch {
    return null
  }
}

export function taskStatePaths(dir: string): { json: string; md: string } {
  return { json: `${slashed(dir)}/.agent/task-state.json`, md: `${slashed(dir)}/.agent/task-state.md` }
}

async function readRaw($: EngineInterface, path: string): Promise<Raw> {
  try {
    if (!(await $.fs.exists(path))) return { kind: 'absent' }
    const text = String(await $.fs.read(path))
    return text.length > 256 * 1024 ? { kind: 'big' } : { kind: 'text', text }
  } catch {
    return { kind: 'error' }
  }
}


const READ_AGAIN_MS = [10, 25, 50, 90, 150]
export const WRITE_TRIES = 60
export const HEAL_MS = 150

export async function pause($: EngineInterface, ms: number): Promise<void> {
  try {
    await $.clock.sleep(ms)
  } catch {
    if (typeof setTimeout === 'function') await new Promise<void>((done) => setTimeout(done, ms))
  }
}

async function versionOf($: EngineInterface, path: string): Promise<number | undefined> {
  const at = async (p: string): Promise<number | undefined> => {
    const st = (await $.fs.stat(p)) as { version?: unknown; isLink?: boolean } | undefined
    return typeof st?.version === 'number' && st.isLink !== true ? st.version : undefined
  }
  try {
    return await at(path)
  } catch {
    try {
      return (await at(path.replace(/(?:\/\.agent)?\/[^/]*$/, ''))) === undefined ? undefined : 0
    } catch {
      return undefined
    }
  }
}

export type SharedText = { kind: 'absent' | 'error'; version?: number } | { kind: 'text'; text: string; whole: boolean; version?: number }

export async function readShared($: EngineInterface, path: string, whole: (text: string) => boolean, versioned = false): Promise<SharedText> {
  let last: string | null = null
  let same = 0
  for (let i = 0; ; i++) {
    const version = versioned ? await versionOf($, path) : undefined
    let text: string | null = null
    try {
      text = String(await $.fs.read(path))
    } catch {
      let there = false
      try {
        there = (await $.fs.exists(path)) === true
      } catch {}
      if (!there) return { kind: 'absent', version: version === undefined ? undefined : 0 }
    }
    if (text !== null && text.trim() && whole(text)) return { kind: 'text', text, whole: true, version }
    same = text !== null && text === last ? same + 1 : 1
    last = text
    if (i >= READ_AGAIN_MS.length) {
      if (text === null || same < 3) return { kind: 'error', version }
      return text.trim() ? { kind: 'text', text, whole: false, version } : { kind: 'absent', version }
    }
    await pause($, READ_AGAIN_MS[i]!)
  }
}

export async function writeShared($: EngineInterface, path: string, text: string, version: number | undefined): Promise<'written' | 'missed'> {
  if (version === undefined) {
    await $.fs.write(path, text)
    return 'written'
  }
  try {
    const r = (await ($.fs.write as any)(path, text, { ifVersion: version })) as { isSet?: boolean } | undefined
    return r?.isSet === false ? 'missed' : 'written'
  } catch (err) {
    if (/\b(?:ELOCKED|EBUSY)\b/.test(`${(err as any)?.code ?? ''} ${(err as any)?.message ?? ''}`)) return 'missed'
    throw err
  }
}

export const missWait = (tries: number): number => 2 + Math.random() * Math.min(60, 8 * (tries + 1))

async function readState($: EngineInterface, path: string, versioned = false): Promise<Raw & { version?: number }> {
  const got = await readShared($, path, (t) => {
    const p = t.length > 256 * 1024 ? null : parseTaskState(t)
    return !p || 'state' in p || p.error === 'newer'
  }, versioned)
  const { version } = got
  if (got.kind === 'text') return got.text.length > 256 * 1024 ? { kind: 'big' } : { kind: 'text', text: got.text, version }
  if (got.kind === 'error') return { kind: 'error' }
  return (await Promise.resolve($.fs.exists(path)).catch(() => false)) === true ? { kind: 'text', text: '', version } : { kind: 'absent', version }
}

export async function loadTaskState($: EngineInterface, opts: { start?: string } = {}): Promise<{ dir: string | null; state: TaskState | null; error: string | null; refused?: Refusal | null }> {
  try {
    const t = await writeTarget($, opts.start)
    const dir = t.dir
    if (!dir) return { dir: null, state: null, error: null, refused: t.refused }
    const raw = await readState($, taskStatePaths(dir).json)
    if (raw.kind === 'absent') return { dir, state: null, error: null }
    if (raw.kind === 'big') return { dir, state: null, error: 'oversize' }
    if (raw.kind === 'error') return { dir, state: null, error: 'unreadable' }
    const p = parseTaskState(raw.text)
    return 'state' in p ? { dir, state: p.state, error: null } : { dir, state: null, error: p.error }
  } catch {
    return { dir: null, state: null, error: 'unreadable' }
  }
}

export async function updateTaskState(
  $: EngineInterface,
  mutate: ((s: TaskState) => TaskState | null) | null,
  opts: { create?: boolean; start?: string; now?: number; onText?: (text: string) => Promise<void> } = {},
): Promise<{ state: TaskState | null; wrote: boolean; note: string | null }> {
  let wrote: TaskState | null = null
  let note: string | null = null
  try {
    const nowMs = opts.now ?? Date.now()
    const now = iso(nowMs)
    const dir = await projectWriteDir($, opts.start)
    if (!dir) return { state: null, wrote: false, note: await noProjectNote($, opts.start) }
    const paths = taskStatePaths(dir)
    let aside: string | null = null
    for (let tries = 0; !wrote; tries++) {
      if (tries >= WRITE_TRIES) return { state: null, wrote: false, note: `${paths.json} was being written by other sessions all the time; nothing was changed. Run the op again.` }
      if (tries) await pause($, missWait(tries))
      const first = await readState($, paths.json, true)
      if (first.kind === 'error') return { state: null, wrote: false, note: `${paths.json} could not be read; nothing was changed.` }
      if (first.kind === 'big') return { state: null, wrote: false, note: `${paths.json} is larger than 256 KiB, so it is not read; nothing was changed. Trim it or move it aside.` }
      if (first.kind === 'absent' && !opts.create) return { state: null, wrote: false, note: null }
      let base = emptyState(now)
      let damaged: string | null = null
      if (first.kind === 'text') {
        const p = parseTaskState(first.text)
        if ('error' in p && p.error === 'newer') return { state: null, wrote: false, note: `${paths.json} was written by a newer plugin version; it was left unchanged.` }
        if ('state' in p) base = p.state
        else {
          damaged = first.text
          base = { ...base, placeholders: recoverPlaceholders(first.text) }
        }
      }
      const next = (mutate ?? ((s: TaskState) => s))(base)
      if (!next) return { state: base, wrote: false, note: damaged === null ? note : `${paths.json} could not be read (it is not valid task state); nothing was changed.` }
      await ensureAgentIgnore($, dir)
      if (damaged !== null && damaged !== aside) {
        const bad = `${dir}/.agent/task-state.bad-${now.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}.json`
        await $.fs.write(bad, damaged)
        aside = damaged
        const kept = base.placeholders.map((x) => x.id)
        note = `${paths.json} could not be read; its text was kept in ${bad.split('/').pop()} and a new task state was started` +
          (kept.includes('unrecovered-1')
            ? ' without the old records. Its placeholders could not be recovered, so placeholder unrecovered-1 stands for them: check the code for AGENT_PLACEHOLDER markers, then call task_state placeholder_filled for unrecovered-1.'
            : kept.length ? ` with its open placeholders kept (${kept.join(', ')}); its other records were not kept.` : ' without the old records.')
      }
      if (first.version === undefined) {
        const over = await writeOver($, paths.json, base.rev, next, now, opts.onText)
        if (over === 'newer') return { state: null, wrote: false, note: `${paths.json} was written by a newer plugin version; it was left unchanged.` }
        wrote = over
        unseen = { dir, state: unseen?.dir === dir ? mergeStates(over, unseen.state) : over, onText: opts.onText }
        void heal($)
        break
      }
      const mine = capState({ ...next, rev: Math.max(base.rev, next.rev) + 1, updated: now })
      const text = JSON.stringify(mine, null, 1)
      if ((await versionOf($, paths.json)) !== first.version) continue
      if (opts.onText) await opts.onText(text)
      if ((await writeShared($, paths.json, text, first.version)) === 'written') wrote = mine
    }
    try {
      await $.fs.write(paths.md, renderMarkdown(wrote!))
    } catch {
      note = `${note ? `${note} ` : ''}The task state was saved, but ${paths.md} could not be updated.`
    }
    return { state: wrote, wrote: true, note }
  } catch (err) {
    if (wrote) return { state: wrote, wrote: true, note: `${note ? `${note} ` : ''}The task state was saved, but a later step failed (${errorBrief(err)}).` }
    return { state: null, wrote: false, note: `The task state could not be written (${errorBrief(err)}); carry on without it.` }
  }
}

async function writeOver($: EngineInterface, path: string, rev: number, state: TaskState, now: string, onText?: (text: string) => Promise<void>): Promise<TaskState | 'newer'> {
  let seen = rev
  let next = state
  for (let attempt = 0; attempt < 2; attempt++) {
    const cur = await readState($, path)
    if (cur.kind === 'text') {
      const p = parseTaskState(cur.text)
      if ('error' in p && p.error === 'newer') return 'newer'
      if ('state' in p && p.state.rev !== seen) {
        next = mergeStates(next, p.state)
        seen = p.state.rev
      }
    }
    next = capState({ ...next, rev: Math.max(seen, next.rev) + 1, updated: now })
    const text = JSON.stringify(next, null, 1)
    if (onText) await onText(text)
    await $.fs.write(path, text)
    const back = await readState($, path)
    if (back.kind !== 'text' || back.text === text) break
    const p = parseTaskState(back.text)
    if (!('state' in p)) break
    seen = p.state.rev
    next = mergeStates(next, p.state)
  }
  return next
}

let unseen: { dir: string; state: TaskState; onText?: (text: string) => Promise<void> } | null = null
let healing = false

async function heal($: EngineInterface): Promise<void> {
  if (healing) return
  healing = true
  try {
    for (let round = 0; round < 20 && unseen; round++) {
      await pause($, HEAL_MS + Math.random() * HEAL_MS)
      const looked: NonNullable<typeof unseen> = unseen
      const raw = await readState($, taskStatePaths(looked.dir).json)
      const p = raw.kind === 'text' ? parseTaskState(raw.text) : null
      if (!p || !('state' in p)) continue
      const rows = (s: TaskState): string => JSON.stringify({ ...capState(mergeStates(p.state, s)), rev: 0, updated: '' })
      if (rows(looked.state) !== rows(p.state)) await updateTaskState($, (s) => mergeStates(s, looked.state), { start: looked.dir, onText: looked.onText })
      else if (unseen === looked) unseen = null
    }
  } catch {
  } finally {
    healing = false
  }
}

export async function silenceHere($: EngineInterface, input: unknown, mask: Mask, start?: string): Promise<string | null> {
  try {
    const i = (input && typeof input === 'object' ? input : {}) as Record<string, any>
    if (i.op !== 'silence') return null
    const subject = typeof i.subject === 'string' ? i.subject.trim().slice(0, 200) : ''
    if (!subject) return null
    let reason = typeof i.reason === 'string' ? i.reason : ''
    try {
      reason = mask(reason)
    } catch {
      reason = ''
    }
    quietSilence(subject, reason)
    if (await projectWriteDir($, start)) return null
    return `"${subject}" will not be stopped again in this session (held in this session's memory). ${await noProjectNote($, start)}`
  } catch {
    return null
  }
}

export type TaskTap = (ev: { op: string; input: unknown; line?: string; dir?: string | null }) => string
let taskTap: TaskTap | null = null

export function setTaskTap(f: TaskTap | null): void {
  taskTap = f
}

export function taskTapSet(): boolean {
  return taskTap !== null
}

const tap = (ev: Parameters<TaskTap>[0]): string => {
  try {
    return taskTap?.(ev) ?? ''
  } catch {
    return ''
  }
}

async function planLine($: EngineInterface): Promise<string> {
  const plan = await readPlan($, [])
  if (!plan) return ''
  const steps: { id: string; status?: string }[] = JSON.parse(plan.text).steps
  const open = steps.filter((s) => s.status !== 'done').map((s) => s.id)
  return ` The plan is in ${plan.file}: ${steps.length} step${steps.length === 1 ? '' : 's'}, ${open.length ? `open: ${open.slice(0, 20).join(', ')}` : 'all done'}.`
}

export async function taskStateOp(
  $: EngineInterface,
  input: unknown,
  opts: { subagent: boolean; mask: Mask; session?: string; now?: number; start?: string },
): Promise<string> {
  try {
    const i = (input && typeof input === 'object' ? input : {}) as Record<string, any>
    const nowMs = opts.now ?? Date.now()
    const session = opts.session ?? String(await $.session.id().catch(() => ''))
    const ctx: OpCtx = { now: iso(nowMs), session, mask: opts.mask, subagent: opts.subagent }
    if (!isWriteOp(i.op)) {
      if (i.op !== 'read') return applyOp(emptyState(ctx.now), i, ctx).answer
      const got = await loadTaskState($, { start: opts.start })
      if (!got.state && got.refused) return await noProjectNote($, opts.start, 'read')
      if (!got.state) return got.error ? `The task state could not be read (${got.error}).` : `No task state is recorded for this project yet${got.dir ? ` (${taskStatePaths(got.dir).json})` : ''}.${await planLine($)}`
      const plan = await planLine($)
      const items = resumeNote(got.state, { mdPath: taskStatePaths(got.dir!).md })
      return items || / open: /.test(plan) ? `${items || 'No open items in the task state beside the plan.'}${plan}` : `No open items in the task state.${plan}`
    }
    if (opts.subagent) return applyOp(emptyState(ctx.now), i, ctx).answer
    const held = await silenceHere($, i, opts.mask, opts.start)
    if (held !== null) return held
    if (isFileOp(i.op)) return (await projectFileOp($, i, { mask: opts.mask, now: nowMs, start: opts.start })).answer
    if (i.op === 'deliver' || i.op === 'placeholder_filled') {
      const got = await loadTaskState($, { start: opts.start })
      if (got.state && got.dir) ctx.markers = await markersLeft($, got.dir, got.state, i.op === 'deliver' ? null : String(i.id ?? ''))
    }
    if (i.op === 'keep_going') {
      const got = await loadTaskState($, { start: opts.start })
      if (!got.state && !got.error) return 'Noted: no task state is recorded here, so nothing is waiting on a keep-going answer; nothing was written.'
    }
    if (!(await projectWriteDir($, opts.start))) return await noProjectNote($, opts.start)
    let answer = ''
    let changed = false
    const r = await updateTaskState($, (s) => {
      const res = applyOp(s, i, ctx)
      answer = res.answer
      changed = res.changed
      return res.changed ? res.state : null
    }, { create: true, start: opts.start, now: nowMs })
    if (r.state === null) return r.note ?? 'The task state was not changed (no cause was reported); carry on without it.'
    if (['effect_begin', 'effect_done', 'deliver'].includes(String(i.op)) && changed) tap({ op: String(i.op), input: i })
    return r.note ? `${answer} ${r.note}` : answer
  } catch (err) {
    return `The task state could not be changed (${errorBrief(err, opts.mask)}); carry on without it.`
  }
}

async function markersLeft($: EngineInterface, dir: string, s: TaskState, only: string | null): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {}
  const texts = new Map<string, string | null>()
  for (const p of s.placeholders) {
    if (only !== null && p.id !== only) continue
    for (const f of p.files) {
      const abs = /^([A-Za-z]:)?[\\/]/.test(f.path) ? slashed(f.path) : `${slashed(dir)}/${f.path.replace(/^\.\//, '')}`
      if (!texts.has(abs)) {
        if (texts.size >= 50) continue
        texts.set(abs, await Promise.resolve($.fs.read(abs)).then((t) => String(t), () => null))
      }
      const t = texts.get(abs)
      if (t && t.includes(`AGENT_PLACEHOLDER(${p.id})`)) (out[p.id] ??= []).includes(f.path) || out[p.id].push(f.path)
    }
  }
  return out
}

export async function taskStateNote($: EngineInterface, opts: { since?: string | null; start?: string } = {}): Promise<string | null> {
  try {
    const got = await loadTaskState($, { start: opts.start })
    if (!got.dir) return null
    const paths = taskStatePaths(got.dir)
    if (got.error === 'corrupt') return `${NOTE_PREFIX}: ${paths.json} could not be read; it is set aside at the next task_state change, and release commands are held until then.`
    if (got.error === 'newer') return `${NOTE_PREFIX}: ${paths.json} was written by a newer plugin version.`
    if (got.error === 'oversize') return `${NOTE_PREFIX}: ${paths.json} is larger than 256 KiB, so it is not read; release commands are held until it is trimmed or moved aside.`
    if (got.error) return `${NOTE_PREFIX}: ${paths.json} could not be read; release commands are held until it can be.`
    if (!got.state) return null
    return resumeNote(got.state, { mdPath: paths.md, since: opts.since ?? null }) || null
  } catch {
    return null
  }
}


const writing = new Map<string, Promise<unknown>>()

export function writeChecked($: EngineInterface, path: string, change: (old: string | null) => FileEdit, opts: { append?: boolean } = {}): Promise<Written> {
  const mine = (writing.get(path) ?? Promise.resolve()).then(() => writeNow($, path, change, opts))
  writing.set(path, mine)
  return mine
}

type Written = { answer: string; wrote: boolean; ok: boolean }
async function writeNow($: EngineInterface, path: string, change: (old: string | null) => FileEdit, opts: { append?: boolean }): Promise<Written> {
  const name = path.split('/').pop()
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt) await pause($, missWait(attempt))
      const version = await versionOf($, path)
      const raw = await readRaw($, path)
      if (raw.kind === 'error') return { answer: `${name} could not be read; nothing was written.`, wrote: false, ok: false }
      if (raw.kind === 'big') return { answer: `${name} is larger than 256 KiB; nothing was written.`, wrote: false, ok: false }
      const old = raw.kind === 'text' ? raw.text : null
      const r = change(old)
      if ('refuse' in r) return { answer: r.refuse, wrote: false, ok: false }
      if (r.text === old) return { answer: r.answer, wrote: false, ok: true }
      if (opts.append && old !== null && !r.text.startsWith(old)) return { answer: `Not written: ${name} is only appended to.`, wrote: false, ok: false }
      const again = await readRaw($, path)
      if ((again.kind === 'text' ? again.text : again.kind === 'absent' ? null : undefined) !== old) continue
      if ((await writeShared($, path, r.text, version)) === 'missed') continue
      const back = await readRaw($, path)
      if (back.kind !== 'text' || back.text !== r.text) return { answer: `${r.answer} Note: ${name} read back differently after the write (another writer?); check it.`, wrote: true, ok: true }
      return { answer: r.answer, wrote: true, ok: true }
    }
    return { answer: `Not written: ${name} was changed by another writer while this op ran; run the op again.`, wrote: false, ok: false }
  } catch (err) {
    return { answer: `${name} could not be written (${errorBrief(err)}); carry on without it.`, wrote: false, ok: false }
  }
}

export async function decisionsFile($: EngineInterface, dir: string): Promise<string> {
  const d = slashed(dir)
  const has = async (p: string): Promise<boolean> => !!(await $.fs.exists(p).catch(() => false))
  const file = `${d}/decisions.md`
  if (await has(file)) return file
  if (await has(`${d}/notes.md`)) return `${d}/notes.md`
  return file
}

export async function decisionsSince($: EngineInterface, dir: string, since: string): Promise<string[]> {
  try {
    const raw = await readRaw($, await decisionsFile($, dir))
    if (raw.kind !== 'text') return []
    const out: string[] = []
    for (const l of raw.text.split(/\r?\n/)) {
      const d = /^\s*(?:[-*]\s+)?(\d{4}-\d{2}-\d{2})\b/.exec(l)?.[1]
      if (d && d >= since) out.push(l.trim())
    }
    return out.slice(-50)
  } catch {
    return []
  }
}

export async function projectFileOp(
  $: EngineInterface, input: Record<string, any>, opts: { mask: Mask; now?: number; start?: string },
): Promise<{ answer: string; ran: boolean; dir: string | null }> {
  try {
    const dir = await projectWriteDir($, opts.start)
    if (!dir) return { answer: await noProjectNote($, opts.start), ran: false, dir: null }
    const date = localDate(opts.now ?? Date.now())
    const op = String(input.op ?? '')
    if (op.startsWith('plan_')) {
      const r = await writeChecked($, `${dir}/agent-state.md`, (old) => planEdit(old, input, opts.mask))
      return { answer: r.answer, ran: r.ok, dir }
    }
    if (op === 'decide') {
      const made = decisionLine(input, date, opts.mask)
      if ('refuse' in made) return { answer: made.refuse, ran: false, dir }
      const path = await decisionsFile($, dir)
      const r = await writeChecked($, path, (old) => ({ text: appendLines(old, [made.line], false, ['# Decisions']), answer: `Appended to ${path.split('/').pop()}: ${made.line}` }), { append: true })
      const more = r.wrote ? tap({ op: 'decide', input, line: made.line, dir }) : ''
      return { answer: r.answer + more, ran: r.wrote, dir }
    }
    const made = lessonParagraph(input, date, opts.mask)
    if ('refuse' in made) return { answer: made.refuse, ran: false, dir }
    const r = await writeChecked($, `${dir}/.agent/lessons.md`, (old) => ({ text: appendLines(old, [made.line], true), answer: `Appended to .agent/lessons.md: ${made.line}` }), { append: true })
    const more = r.wrote ? tap({ op: 'lesson', input, line: made.line, dir }) : ''
    return { answer: r.answer + more, ran: r.wrote, dir }
  } catch (err) {
    return { answer: `The project file could not be written (${errorBrief(err, opts.mask)}); carry on without it.`, ran: false, dir: null }
  }
}
