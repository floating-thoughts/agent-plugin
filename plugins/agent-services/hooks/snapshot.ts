import type { EngineInterface } from 'claude-code'
import { isPluginPath } from './agent_files'
import { budgetChanges } from './budget'
import { ownsOf } from './brief_check'
import { jobOpen, listJobs, upsertJob, type Job } from './jobs'
import { briefBody, contractSpawn } from './ownership'
import { PERSON_ORIGINS } from './flow'
import { oneLine } from './placeholders'
import { redact } from './redact'
import { relNum, relText } from './reliability'
import { NOTE_PREFIX } from './review'
import { signedIn } from './subagents'
import { backupUndo } from './backup'

type Obj = Record<string, any>
type Ready = Promise<{ svc: { authState(): Promise<string> } } | null> | undefined
type Ran = { exitCode: number; stdout: string; stderr: string; truncated: boolean }
type Repo = { root: string; gitDir: string; head: string | null }
export type Snap = { id: string; ref: string; commit: string; tree: string; label?: string }
export type Taken = { snap: Snap; fresh: boolean } | { skipped: string }

export const SNAP_REF_PREFIX = 'refs/agent-services/snap/'
export const SNAP_TIMEOUT_MS = 60_000
export const SNAP_FILE_MAX = 8 * 1024 * 1024
export const SNAP_UNTRACKED_MAX = 5000
export const SNAP_TOTAL_MAX = 64 * 1024 * 1024
export const SNAP_LIST_MAX = 100
export const SNAP_CLEAN_CHUNK = 100
export const SNAP_PROMPT_WAIT_MS = 1500
export const SNAP_LABEL_MAX = 60
export const SNAP_GIT_BUSY: readonly (readonly [string, string])[] = [
  ['MERGE_HEAD', 'merge'], ['rebase-merge', 'rebase'], ['rebase-apply', 'rebase or am'], ['CHERRY_PICK_HEAD', 'cherry-pick'], ['REVERT_HEAD', 'revert'],
]
export const SNAP_GIT_OPTS: readonly string[] = ['--no-optional-locks', '-c', 'core.fsmonitor=false',
  '-c', 'core.protectNTFS=true', '-c', 'core.protectHFS=true', '-c', 'core.hooksPath=/dev/null']
export const SNAP_ENV: Readonly<Record<string, string>> = {
  GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_LITERAL_PATHSPECS: '1',
  GIT_AUTHOR_NAME: 'agent-services', GIT_AUTHOR_EMAIL: 'snapshot@agent-services.invalid',
  GIT_COMMITTER_NAME: 'agent-services', GIT_COMMITTER_EMAIL: 'snapshot@agent-services.invalid',
}

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
function slashed(path: string): string {
  const p = path.replace(/\\/g, '/')
  return /^(?:[a-z]:)?\/$/i.test(p) ? p : p.replace(/\/+$/, '')
}
const isOid = (v: unknown): v is string => typeof v === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(v)
const safeWord = (v: unknown): string => String(v ?? '').replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 80)


export function snapId(ms: number, rand: string): string {
  const t = new Date(Number.isFinite(ms) ? ms : 0).toISOString().replace(/[-:]/g, '').replace('.', '')
  return `${t}-${rand.replace(/[^0-9a-f]/g, '').slice(0, 4).padEnd(4, '0')}`
}

export const isSnapId = (v: unknown): v is string => typeof v === 'string' && /^\d{8}T\d{9}Z-[0-9a-f]{4}$/.test(v)

export function snapTime(id: string): string {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})/.exec(id)
  return m ? `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]} UTC` : id
}

export function snapMs(id: string): number {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z/.exec(id)
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], +m[7]) : 0
}

export function promptLabel(text: unknown): string {
  const flat = oneLine(redact(typeof text === 'string' ? text.slice(0, 2000) : ''), 10_000)
  return flat ? oneLine(flat, SNAP_LABEL_MAX) : ''
}

export function snapSubject(id: string, label?: string): string {
  return label ? `agent-services snapshot ${id} - before prompt: ${oneLine(label, SNAP_LABEL_MAX + 3)}` : `agent-services snapshot ${id}`
}

export function labelOf(subject: string | undefined): string | undefined {
  const m = /^agent-services snapshot \S+ - before prompt: ?(.*)$/.exec(subject ?? '')
  return m ? oneLine(m[1]!, SNAP_LABEL_MAX + 3) : undefined
}

export function parseSnaps(out: string): Snap[] {
  const snaps: Snap[] = []
  for (const line of out.split('\n')) {
    const [ref, commit, tree, subject] = line.split('\u0000')
    if (!ref || !ref.startsWith(SNAP_REF_PREFIX)) continue
    const id = ref.slice(SNAP_REF_PREFIX.length)
    const label = labelOf(subject)
    if (isSnapId(id) && isOid(commit) && isOid(tree)) snaps.push({ id, ref, commit, tree, ...(label !== undefined ? { label } : {}) })
  }
  return snaps.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

export function pruneList(snaps: readonly Snap[], keep: string | null, max: number | undefined = relNum('snapshot.SNAP_KEEP')): Snap[] {
  if (max === undefined) return []
  const old = snaps.slice(0, Math.max(0, snaps.length - max))
  return old.filter((s) => s.id !== keep)
}

export type Change = { status: 'A' | 'D' | 'M'; path: string }

export function parseNameStatus(out: string): Change[] {
  const parts = out.split('\u0000')
  const changes: Change[] = []
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const s = parts[i]!.trim().charAt(0)
    const path = parts[i + 1]!
    if (!path) continue
    changes.push({ status: s === 'A' ? 'A' : s === 'D' ? 'D' : 'M', path })
  }
  return changes
}

export function parseNumstat(out: string): Record<string, string> {
  const res: Record<string, string> = Object.create(null)
  for (const rec of out.split('\u0000')) {
    const m = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(rec.replace(/^\n/, ''))
    if (m) res[m[3]!] = m[1] === '-' ? 'binary' : `+${m[1]} -${m[2]}`
  }
  return res
}

export type UndoPlan = {
  restore: string[]
  recreate: string[]
  remove: string[]
  conflicts: string[]
  uncaptured: string[]
}

export function undoPlan(changes: readonly Change[], later: readonly string[] | null, onDiskUncaptured: readonly string[] = []): UndoPlan {
  const plan: UndoPlan = { restore: [], recreate: [], remove: [], conflicts: [], uncaptured: [] }
  const lateSet = later === null ? null : new Set(later)
  const unc = new Set(onDiskUncaptured)
  for (const c of changes) {
    if (c.status === 'D' && unc.has(c.path)) {
      plan.uncaptured.push(c.path)
      continue
    }
    if (c.status === 'M') plan.restore.push(c.path)
    else if (c.status === 'D') plan.recreate.push(c.path)
    else plan.remove.push(c.path)
    if (lateSet === null || lateSet.has(c.path)) plan.conflicts.push(c.path)
  }
  return plan
}

export function leftoverLine(jobs: readonly Job[], session: string): string | null {
  const left = jobs.filter((j) => j.kind === 'shell' && jobOpen(j) && (!session || j.session === session))
  if (!left.length) return null
  const list = left.slice(0, 10).map((j) => `${j.id} ("${oneLine(j.title || '(no title)', 60)}"${j.output ? `, output ${oneLine(j.output, 200)}` : ''})`)
  const text = relText('snapshot.text.leftover', { n: left.length, s: left.length === 1 ? '' : 's', list: list.join(', '), more: left.length > 10 ? ', ...' : '' })
  return text === undefined ? null : `${NOTE_PREFIX}: ${text}`
}


async function git($: EngineInterface, root: string, args: string[], o: { index?: string; stdin?: string; env?: Record<string, string> } = {}): Promise<Ran | null> {
  try {
    const env: Record<string, string> = { ...SNAP_ENV, ...o.env, ...(o.index ? { GIT_INDEX_FILE: o.index } : {}) }
    const attrSource = o.env?.GIT_ATTR_SOURCE
    const rawOptions = attrSource ? [`--attr-source=${attrSource}`, '-c', 'core.autocrlf=false'] : []
    const r: any = await $.process.run(['git', '-C', root, ...SNAP_GIT_OPTS, ...rawOptions, ...args], {
      cwd: $.plugin.root, env, timeoutMs: SNAP_TIMEOUT_MS, ...(o.stdin !== undefined ? { stdin: o.stdin } : {}),
    })
    return { exitCode: typeof r?.exitCode === 'number' ? r.exitCode : 1, stdout: String(r?.stdout ?? ''), stderr: String(r?.stderr ?? ''), truncated: r?.isStdoutTruncated === true }
  } catch {
    return null
  }
}

const ok = (r: Ran | null): r is Ran => r !== null && r.exitCode === 0 && !r.truncated

async function repoOf($: EngineInterface): Promise<Repo | null> {
  const dirs = [await Promise.resolve($.session.cwd()).catch(() => null), await Promise.resolve($.session.root()).catch(() => null)]
  const args = ['rev-parse', '--show-toplevel', '--absolute-git-dir']
  let top: Ran | null = null
  for (const dir of new Set(dirs)) {
    if (!dir) continue
    top = await git($, slashed(dir), args)
    if (ok(top)) break
  }
  if (!ok(top)) return null
  const [root, gitDir] = top.stdout.split(/\r?\n/).map((s) => s.trim())
  if (!root || !gitDir) return null
  if ((await pathInfo($, root)).kind === 'unsafe' || (await pathInfo($, gitDir)).kind === 'unsafe') return null
  const head = await git($, root, ['rev-parse', '-q', '--verify', 'HEAD^{commit}'])
  const sha = head && head.exitCode === 0 ? head.stdout.trim() : null
  return { root: slashed(root), gitDir: slashed(gitDir), head: isOid(sha) ? sha : null }
}

async function sessionTag($: EngineInterface): Promise<string> {
  try {
    return String((await $.session.id()) ?? '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12) || 'x'
  } catch {
    return 'x'
  }
}

async function nowOf($: EngineInterface): Promise<number> {
  try {
    const n = Number(await $.clock.now())
    return Number.isFinite(n) ? n : Date.now()
  } catch {
    return Date.now()
  }
}

async function snaps($: EngineInterface, root: string): Promise<Snap[] | null> {
  const r = await git($, root, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(tree)%00%(subject)', SNAP_REF_PREFIX])
  return ok(r) ? parseSnaps(r.stdout) : null
}

async function rawEnvironment($: EngineInterface, repo: Repo): Promise<Record<string, string> | null> {
  const [objects, format] = await Promise.all([
    git($, repo.root, ['rev-parse', '--path-format=absolute', '--git-path', 'objects']),
    git($, repo.root, ['rev-parse', '--show-object-format']),
  ])
  if (!ok(objects) || !ok(format)) return null
  const kind = format.stdout.trim()
  if (kind !== 'sha1' && kind !== 'sha256') return null
  const dir = `${repo.gitDir}/agent-services-snapshot-raw`
  if ((await pathInfo($, dir)).kind === 'unsafe' || (await pathInfo($, `${dir}/config`)).kind === 'unsafe' ||
      (await pathInfo($, objects.stdout.trim())).kind === 'unsafe') return null
  const env = {
    GIT_DIR: dir, GIT_COMMON_DIR: dir, GIT_WORK_TREE: repo.root, GIT_OBJECT_DIRECTORY: objects.stdout.trim(),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_COUNT: '0',
    GIT_CONFIG_PARAMETERS: '', GIT_ATTR_NOSYSTEM: '1',
  }
  if (!await $.fs.exists(`${dir}/config`)) {
    const init = await git($, repo.root, ['init', '--template=', `--object-format=${kind}`], { env })
    if (!ok(init)) return null
  }
  const empty = await git($, repo.root, ['mktree'], { env, stdin: '' })
  const source = ok(empty) ? empty.stdout.trim() : ''
  return isOid(source) ? { ...env, GIT_ATTR_SOURCE: source } : null
}

type PathInfo = { kind: 'file' | 'dir' | 'unknown' | 'missing' | 'unsafe'; size?: number; mtime?: number; version?: number }

async function pathInfo($: EngineInterface, full: string): Promise<PathInfo> {
  try {
    const st: any = await $.fs.stat(full)
    if (st.isLink || st.isReparsePoint || (Number(st.attributes) & 0x400) || (st.kind && st.kind !== 'file' && st.kind !== 'dir')) {
      return { kind: 'unsafe' }
    }
    const number = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
    return { kind: st.kind ?? 'unknown', size: number(st.size), mtime: number(st.mtimeMs), version: number(st.version) }
  } catch {
    try {
      if (!await $.fs.exists(full)) return { kind: 'missing' }
    } catch {}
    return { kind: 'unsafe' }
  }
}

function worktreePath(root: string, path: string): boolean {
  const windows = /^(?:[a-z]:\/|\/\/)/i.test(root)
  return !!path && path.split('/').every((part) => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git' &&
    !part.includes('\u0000') && (!windows || (!/[\\:]/.test(part) && !/[ .]$/.test(part) &&
      !/^(?:con|prn|aux|nul|(?:com|lpt)[1-9\u00b9\u00b2\u00b3])(?:\.|$)/i.test(part))))
}

function pathsOf($: EngineInterface, root: string) {
  const info = new Map<string, Promise<PathInfo>>()
  const blocked = new Set<string>()
  const inspect = async (path: string): Promise<PathInfo> => {
    if (!worktreePath(root, path)) return { kind: 'unsafe' }
    let result: PathInfo = { kind: 'dir' }
    let prefix = ''
    for (const part of path.split('/')) {
      if (result.kind === 'unsafe' || result.kind === 'missing') return result
      if (result.kind === 'file') return { kind: 'missing' }
      prefix = prefix ? `${prefix}/${part}` : part
      if (blocked.has(prefix)) return { kind: 'unsafe' }
      let pending = info.get(prefix)
      if (!pending) {
        pending = pathInfo($, `${root}/${prefix}`)
        info.set(prefix, pending)
      }
      result = await pending
      if (result.kind === 'unsafe') blocked.add(prefix)
    }
    return result
  }
  return { inspect, blocked }
}

function excludePaths(paths: Iterable<string>): string[] {
  return Array.from(paths, (path) => `--exclude=/${path.replace(/[\\*?[\] ]/g, '\\$&')}`)
}

async function sideBySide<T>(items: readonly T[], fn: (item: T) => Promise<unknown>): Promise<void> {
  for (let i = 0; i < items.length; i += 256) await Promise.all(items.slice(i, i + 256).map(fn))
}

type Listed = Map<string, Awaited<ReturnType<EngineInterface['fs']['list']>>>

async function scanDirectory($: EngineInterface, root: string, dir: string, paths: ReturnType<typeof pathsOf>, listed?: Listed): Promise<string[] | null> {
  try {
    const entries = listed?.get(dir) ?? await $.fs.list(dir ? `${root}/${dir}` : root)
    if (dir && entries.some((entry) => entry.name.toLowerCase() === '.git')) return null
    await sideBySide(entries, (entry) => entry.name.toLowerCase() === '.git' ? Promise.resolve() : paths.inspect(dir ? `${dir}/${entry.name}` : entry.name))
    const children: string[] = []
    for (const entry of entries) {
      const name = entry.name.toLowerCase()
      if (name === '.git') continue
      const child = dir ? `${dir}/${entry.name}` : entry.name
      const info = await paths.inspect(child)
      if (info.kind === 'unsafe' || info.kind === 'missing') {
        paths.blocked.add(child)
        if (name === '.gitignore') return null
      } else if (info.kind === 'dir' || (info.kind === 'unknown' && entry.kind === 'dir')) children.push(child)
    }
    return children
  } catch {
    return null
  }
}

async function untrackedPaths($: EngineInterface, repo: Repo, index: string, paths: ReturnType<typeof pathsOf>): Promise<string[] | null> {
  const list = ['ls-files', '-o', '--exclude-standard', '-z']
  const shallow = await git($, repo.root, [...list, '--directory', ...excludePaths(paths.blocked)], { index })
  if (!ok(shallow)) return null
  const dirs: string[] = []
  for (const entry of shallow.stdout.split('\u0000').filter(Boolean)) {
    if (entry.endsWith('/')) dirs.push(entry.slice(0, -1))
    else await paths.inspect(entry)
  }
  for (const dir of dirs) {
    const st = await paths.inspect(dir)
    if (st.kind !== 'dir' && st.kind !== 'unknown') continue
    const children = await scanDirectory($, repo.root, dir, paths)
    if (children) for (const child of children) dirs.push(child)
    else paths.blocked.add(dir)
  }
  const others = await git($, repo.root, [...list, ...excludePaths(paths.blocked)], { index })
  return ok(others) ? others.stdout.split('\u0000').filter((p) => p && !p.endsWith('/') && !isPluginPath(p)) : null
}

type Seen = { root: string; head: string | null; mine: string[]; indexed: string; stamp: string | null; tree: string }
let seen: Seen | null = null

async function stampOf(paths: ReturnType<typeof pathsOf>, names: readonly string[], since: number): Promise<string | null> {
  const rows: string[] = []
  for (const name of names) {
    const { kind, size, mtime, version } = await paths.inspect(name)
    if (kind === 'unknown' || (kind === 'file' && (size === undefined || mtime === undefined || mtime > since - 2000))) return null
    rows.push(kind === 'file' ? `${name}\t${size}\t${mtime}\t${version ?? ''}` : `${name}\t${kind}`)
  }
  return [...rows, '', ...[...paths.blocked].sort()].join('\u0000')
}

async function capture($: EngineInterface, repo: Repo, include: ReadonlyMap<string, string> = new Map(), reuse = false):
  Promise<{ tree: string; extra: Set<string> } | { skipped: string }> {
  const index = `${repo.gitDir}/agent-services-snap-${await sessionTag($)}.index`
  if ((await pathInfo($, index)).kind === 'unsafe') return { skipped: 'the temporary index is not a regular path' }
  const last = seen && seen.root === repo.root && seen.head === repo.head ? seen : null
  const since = Date.now()
  try {
    const seed = await git($, repo.root, repo.head ? ['read-tree', 'HEAD'] : ['read-tree', '--empty'], { index })
    if (!ok(seed)) return { skipped: 'git could not start the temporary index' }
    const own = last ? null : await git($, repo.root, ['ls-files', '-z', '--', '.agent'], { index })
    if (!last && !ok(own)) return { skipped: 'git could not list the .agent files' }
    const mine = last?.mine ?? own!.stdout.split('\u0000').filter(isPluginPath)
    if (mine.length && !ok(await git($, repo.root, ['update-index', '--force-remove', '-z', '--stdin'], { index, stdin: `${mine.join('\u0000')}\u0000` }))) {
      return { skipped: 'git could not leave out the plugin files' }
    }
    const stage = last ? null : await git($, repo.root, ['ls-files', '--stage', '-z'], { index })
    if (!last && !ok(stage)) return { skipped: 'git could not list the tracked files' }
    const indexed = last?.indexed ?? stage!.stdout
    const entries = indexed.split('\u0000').filter(Boolean)
    const paths = pathsOf($, repo.root)
    await sideBySide(entries, (entry) => paths.inspect(entry.slice(entry.indexOf('\t') + 1)))
    const tracked = new Set<string>()
    const dirs = new Set([''])
    const omitted: string[] = []
    for (const entry of entries) {
      const path = entry.slice(entry.indexOf('\t') + 1)
      const info = await paths.inspect(path)
      if (entry.startsWith('160000 ')) paths.blocked.add(path)
      if (info.kind === 'unsafe' || paths.blocked.has(path) || isPluginPath(path.toLowerCase())) omitted.push(path)
      else {
        tracked.add(path)
        for (let at = path.indexOf('/'); at !== -1; at = path.indexOf('/', at + 1)) dirs.add(path.slice(0, at))
      }
    }
    const listed: Listed = new Map()
    await sideBySide([...dirs], async (dir) => {
      const kind = dir ? (await paths.inspect(dir)).kind : 'dir'
      if (kind !== 'dir' && kind !== 'unknown') return
      try { listed.set(dir, await $.fs.list(dir ? `${repo.root}/${dir}` : repo.root)) } catch {}
    })
    for (const dir of dirs) {
      const kind = dir ? (await paths.inspect(dir)).kind : 'dir'
      if (kind !== 'dir' && kind !== 'unknown') continue
      if (await scanDirectory($, repo.root, dir, paths, listed) !== null) continue
      if (!dir) return { skipped: 'git ignore rules could not be read safely' }
      paths.blocked.add(dir)
    }
    for (const path of tracked) {
      if ((await paths.inspect(path)).kind !== 'unsafe') continue
      tracked.delete(path)
      omitted.push(path)
    }
    if (omitted.length && !ok(await git($, repo.root, ['update-index', '--force-remove', '-z', '--stdin'],
      { index, stdin: `${omitted.join('\u0000')}\u0000` }))) return { skipped: 'git could not leave out unsafe paths' }
    const others = await untrackedPaths($, repo, index, paths)
    if (others === null) return { skipped: 'git could not list the untracked files' }
    if (others.length > SNAP_UNTRACKED_MAX) return { skipped: `more than ${SNAP_UNTRACKED_MAX} untracked files` }
    const keep: string[] = []
    let total = 0
    const normal = new Set([...tracked, ...others])
    const extra = new Set<string>()
    for (const p of include.keys()) {
      if (normal.has(p)) continue
      const info = await paths.inspect(p)
      if (info.kind !== 'file' && info.kind !== 'unknown') continue
      if (info.kind === 'unknown' && others.some((path) => path.startsWith(`${p}/`))) continue
      if (!await caseAlias($, repo.root, p, normal)) extra.add(p)
    }
    for (const p of others) {
      const { kind, size } = await paths.inspect(p)
      if ((kind !== 'file' && kind !== 'unknown') || size === undefined || (size > SNAP_FILE_MAX && !include.has(p))) continue
      if (!include.has(p)) total += size
      if (total > SNAP_TOTAL_MAX) return { skipped: `the untracked files are larger than ${Math.round(SNAP_TOTAL_MAX / 1048576)} MiB` }
      keep.push(p)
    }
    const stamp = include.size ? null : await stampOf(paths, [...tracked, ...others], since)
    if (reuse && stamp !== null && last?.stamp === stamp) return { tree: last.tree, extra }
    const env = await rawEnvironment($, repo)
    if (!env) return { skipped: 'git could not isolate snapshot conversions' }
    if (!ok(await git($, repo.root, ['add', '-u'], { index, env }))) return { skipped: 'git could not add the tracked files' }
    keep.push(...extra)
    if (keep.length && !ok(await git($, repo.root, ['add', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'], { index, env, stdin: `${keep.join('\u0000')}\u0000` }))) {
      return { skipped: 'git could not add the untracked files' }
    }
    const tree = await git($, repo.root, ['write-tree'], { index })
    const sha = tree && ok(tree) ? tree.stdout.trim() : ''
    if (!isOid(sha)) return { skipped: 'git could not write the tree' }
    seen = { root: repo.root, head: repo.head, mine, indexed, stamp, tree: sha }
    return { tree: sha, extra }
  } finally {
    try {
      const { kind } = await pathInfo($, index)
      if (kind === 'file' || kind === 'unknown') await $.fs.write(index, '')
    } catch {}
  }
}

type Work = { run: () => Promise<unknown>; waiters: ((v: unknown) => void)[] }
let first: Work[] = []
let turnEnd: Work | null = null
let running = false
let lastChanges = -1
let atSpawn = new Map<string, Promise<Taken | null>>()
let dryRun = new Map<string, { tree: string; extra: Set<string> }>()

export function snapResetForTest(): void {
  first = []
  turnEnd = null
  running = false
  lastChanges = -1
  atSpawn = new Map<string, Promise<Taken | null>>()
  dryRun.clear()
  seen = null
}

async function takeNow($: EngineInterface, reason: string, agent: string | null, late: () => boolean = () => false, label?: string,
  include?: ReadonlyMap<string, string>): Promise<Taken> {
  try {
    const repo = await repoOf($)
    if (!repo) return { skipped: 'not in a git repository' }
    const got = await capture($, repo, include, reason === 'before-prompt')
    if ('skipped' in got) return got
    const list = (await snaps($, repo.root)) ?? []
    const newest = list[list.length - 1]
    if (newest && newest.tree === got.tree && reason !== 'before-undo') return { snap: newest, fresh: false }
    const omitted = newest ? await omittedFiles($, repo, newest.tree, got.tree) : []
    if (late()) return { skipped: 'finished after its spawn had gone on' }
    const ms = Math.max(await nowOf($), newest ? snapMs(newest.id) + 1 : 0)
    const id = snapId(ms, Array.from(globalThis.crypto.getRandomValues(new Uint8Array(2)), (b) => b.toString(16).padStart(2, '0')).join(''))
    const msg = `${snapSubject(id, label)}\n\nreason: ${safeWord(reason)}\nagent: ${safeWord(agent) || 'main'}\nsession: ${safeWord(await sessionTag($))}`
    const footer = omitted.length ? `\nomitted-files: ${JSON.stringify(omitted)}` : ''
    const commit = await git($, repo.root, ['commit-tree', got.tree, ...(repo.head ? ['-p', repo.head] : []), '-F', '-'], { stdin: `${msg}${footer}\n` })
    const sha = commit && ok(commit) ? commit.stdout.trim() : ''
    if (!isOid(sha)) {
      seen = null
      return { skipped: 'git could not write the snapshot commit' }
    }
    const ref = `${SNAP_REF_PREFIX}${id}`
    if (!ok(await git($, repo.root, ['update-ref', '--stdin'], { stdin: `create ${ref} ${sha}\n` }))) return { skipped: 'git could not store the snapshot ref' }
    const drop = pruneList([...list, { id, ref, commit: sha, tree: got.tree }], id)
    if (drop.length) await git($, repo.root, ['update-ref', '--stdin'], { stdin: drop.map((s) => `delete ${s.ref} ${s.commit}\n`).join('') })
    return { snap: { id, ref, commit: sha, tree: got.tree, ...(label ? { label } : {}) }, fresh: true }
  } catch {
    return { skipped: 'the snapshot failed' }
  }
}

async function pump(): Promise<void> {
  if (running) return
  running = true
  try {
    for (;;) {
      const w = first.shift() ?? turnEnd
      if (!w) break
      if (w === turnEnd) turnEnd = null
      let v: unknown
      try {
        v = await w.run()
      } catch {
        v = undefined
      }
      for (const done of w.waiters) done(v)
    }
  } finally {
    running = false
  }
}

function locked<T>(fn: () => Promise<T>, lane: 'first' | 'turn-end' = 'first'): Promise<T> {
  const p = new Promise<T>((res) => {
    const done = res as (v: unknown) => void
    if (lane === 'turn-end' && turnEnd) {
      turnEnd.run = fn
      turnEnd.waiters.push(done)
    } else if (lane === 'turn-end') {
      turnEnd = { run: fn, waiters: [done] }
    } else {
      first.push({ run: fn, waiters: [done] })
    }
  })
  void pump()
  return p
}

export function snapTake($: EngineInterface, reason: string, agent: string | null, late?: () => boolean, label?: string): Promise<Taken> {
  return locked(() => takeNow($, reason, agent, late, label), reason === 'turn-end' ? 'turn-end' : 'first')
}


export async function snapSpawnStart($: EngineInterface, e: Obj, rt?: Ready): Promise<void> {
  try {
    const wait = relNum('snapshot.SNAP_SPAWN_WAIT_MS')
    if (!relNum('snapshot.SNAP_ON') || wait === undefined || !isObj(e) || !contractSpawn(e) || !ownsOf(briefBody(e.prompt)).globs.length || !(await signedIn(rt))) return
    const p = snapTake($, 'before-writer', typeof e.parentAgentId === 'string' ? e.parentAgentId : null)
    const call = typeof e.tool_use_id === 'string' ? e.tool_use_id : ''
    if (call) {
      atSpawn.set(call, p.then((t) => t, () => null))
      while (atSpawn.size > 100) atSpawn.delete(atSpawn.keys().next().value as string)
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const cap = new Promise<null>((res) => {
      timer = setTimeout(() => res(null), wait)
    })
    await Promise.race([p, cap])
    clearTimeout(timer)
  } catch {}
}

async function snapIntoRow($: EngineInterface, id: string, t: Taken | null): Promise<void> {
  try {
    if (!t || !('snap' in t)) return
    const row = (await listJobs($)).find((j) => j.id === id)
    if (row) await upsertJob($, { id, snapshot: t.snap.id } as Partial<Job> & { id: string })
  } catch {}
}

export async function snapSpawned($: EngineInterface, e: Obj, spawned: Obj): Promise<void> {
  try {
    const call = isObj(e) && typeof e.tool_use_id === 'string' ? e.tool_use_id : ''
    const id = isObj(spawned) && typeof spawned.agentId === 'string' ? spawned.agentId : ''
    const p = call ? atSpawn.get(call) : undefined
    if (!p || !id) return
    atSpawn.delete(call)
    const t = await Promise.race([p, Promise.resolve('not-yet' as const)])
    if (t === 'not-yet') void p.then((x) => snapIntoRow($, id, x)).catch(() => undefined)
    else await snapIntoRow($, id, t)
  } catch {}
}

export async function snapTurnEnd($: EngineInterface, e: Obj, rt?: Ready): Promise<void> {
  try {
    if (!relNum('snapshot.SNAP_ON') || !isObj(e)) return
    const n = budgetChanges()
    if (n === lastChanges || n === 0) return
    if (!(await signedIn(rt))) return
    lastChanges = n
    void snapTake($, 'turn-end', typeof e.agentId === 'string' ? e.agentId : null).catch(() => undefined)
  } catch {}
}

export async function snapPromptStart($: EngineInterface, e: Obj, rt?: Ready): Promise<void> {
  try {
    if (!relNum('snapshot.SNAP_ON') || !isObj(e) || e.agentId || !PERSON_ORIGINS.includes(e.origin?.kind)) return
    const atStart = budgetChanges()
    const label = promptLabel(e.text) || '(no text)'
    const work = (async () => {
      if (!(await signedIn(rt))) return
      await snapTake($, 'before-prompt', null, () => budgetChanges() !== atStart, label)
    })().catch(() => undefined)
    let timer: ReturnType<typeof setTimeout> | undefined
    const cap = new Promise<void>((res) => {
      timer = setTimeout(res, SNAP_PROMPT_WAIT_MS)
    })
    await Promise.race([work, cap])
    clearTimeout(timer)
  } catch {}
}

export async function snapSessionEnd($: EngineInterface, rt?: Ready): Promise<void> {
  try {
    if (!(await signedIn(rt))) return
    let session = ''
    try {
      session = String((await $.session.id()) ?? '')
    } catch {}
    const line = leftoverLine(await listJobs($), session)
    if (line) $.ui.log(line)
  } catch {}
}


async function diffNames($: EngineInterface, root: string, a: string, b: string): Promise<Change[] | null> {
  const r = await git($, root, ['diff-tree', '-r', '-z', '--no-renames', '--name-status', a, b])
  return ok(r) ? parseNameStatus(r.stdout).filter((c) => !isPluginPath(c.path)) : null
}

async function omittedFiles($: EngineInterface, repo: Repo, before: string, after: string): Promise<[string, string][]> {
  if (before === after) return []
  const gone = await git($, repo.root, ['diff-tree', '-r', '-z', '--no-renames', '--diff-filter=D', '--name-only', before, after])
  if (!ok(gone)) return []
  const paths = pathsOf($, repo.root)
  const candidates: string[] = []
  let total = 0
  for (const path of gone.stdout.split('\u0000')) {
    if (!path || isPluginPath(path.toLowerCase())) continue
    const info = await paths.inspect(path)
    if (info.kind !== 'file' || info.size === undefined || total + info.size > SNAP_TOTAL_MAX) continue
    candidates.push(path)
    total += info.size
    if (candidates.length === SNAP_UNTRACKED_MAX) break
  }
  const ids: [string, string][] = []
  for (let i = 0; i < candidates.length; i += SNAP_CLEAN_CHUNK) {
    const part = candidates.slice(i, i + SNAP_CLEAN_CHUNK)
    const result = await git($, repo.root, ['hash-object', '--no-filters', '--', ...part])
    if (!ok(result)) continue
    const hashes = result.stdout.trim().split(/\r?\n/)
    if (hashes.length === part.length && hashes.every(isOid)) part.forEach((path, j) => ids.push([path, hashes[j]!]))
  }
  return ids
}

async function omittedAt($: EngineInterface, root: string, snap: Snap): Promise<Map<string, string>> {
  const result = await git($, root, ['show', '-s', '--format=%b', snap.commit])
  const row = ok(result) ? /^omitted-files: (.*)$/m.exec(result.stdout)?.[1] : undefined
  if (row) {
    try {
      const entries: unknown = JSON.parse(row)
      if (Array.isArray(entries)) return new Map(entries.filter((entry): entry is [string, string] =>
        Array.isArray(entry) && typeof entry[0] === 'string' && isOid(entry[1])))
    } catch {}
  }
  return new Map()
}

async function waitingForWriter($: EngineInterface, root: string, snap: Snap): Promise<boolean> {
  const info = await git($, root, ['show', '-s', '--format=%b', snap.commit])
  return !ok(info) || /^reason: before-writer$/m.test(info.stdout)
}

async function caseAlias($: EngineInterface, root: string, path: string, candidates: Iterable<string>): Promise<string | null> {
  const folded = path.normalize('NFC').toUpperCase()
  const parts = path.split('/')
  for (const candidate of candidates) {
    if (candidate === path || candidate.normalize('NFC').toUpperCase() !== folded) continue
    if (!await $.fs.exists(`${root}/${path}`)) return null
    const actual = candidate.split('/')
    let same = true
    for (let i = 0; i < parts.length; i++) {
      if (parts[i] === actual[i]) continue
      const entries = await $.fs.list([root, ...actual.slice(0, i)].join('/'))
      if (!entries.some((entry) => entry.name === actual[i]) || entries.some((entry) => entry.name === parts[i])) {
        same = false
        break
      }
    }
    if (same) return candidate
  }
  return null
}

async function occupied($: EngineInterface, root: string, path: string, removals: ReadonlySet<string>,
  paths: ReturnType<typeof pathsOf>): Promise<boolean> {
  try {
    const parts = path.split('/')
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join('/')
      if (removals.has(parent)) return false
      const { kind } = await paths.inspect(parent)
      if (kind === 'missing') return false
      if (kind !== 'dir' && kind !== 'unknown') return true
    }
    const full = `${root}/${path}`
    const { kind } = await paths.inspect(path)
    if (kind === 'missing') return false
    if (kind !== 'dir' && kind !== 'unknown') return true
    let entries: Awaited<ReturnType<EngineInterface['fs']['list']>> | null = null
    if (kind === 'dir') {
      try {
        entries = await $.fs.list(full)
      } catch {}
    }
    if (!entries) {
      const children = [...removals].filter((p) => p.startsWith(path + '/'))
      if (!children.length) return true
      const untracked = await git($, root, ['ls-files', '-o', '--exclude-standard', '-z', '--', path])
      const ignored = await git($, root, ['ls-files', '-o', '-i', '--exclude-standard', '-z', '--', path])
      if (!ok(untracked) || !ok(ignored) || ignored.stdout) return true
      return untracked.stdout.split('\u0000').some((p) => p && !removals.has(p))
    }
    const dirs = [path]
    let visited = 0
    for (const dir of dirs) {
      for (const entry of dir === path ? entries : await $.fs.list(`${root}/${dir}`)) {
        if (++visited > SNAP_UNTRACKED_MAX) return true
        const child = `${dir}/${entry.name}`
        if (removals.has(child)) continue
        if (entry.kind !== 'dir' || (await paths.inspect(child)).kind !== 'dir') return true
        dirs.push(child)
      }
    }
    return false
  } catch {
    return true
  }
}

async function restoreEntries($: EngineInterface, repo: Repo, tree: string): Promise<Map<string, string> | null> {
  const listed = await git($, repo.root, ['ls-tree', '-r', '-z', tree])
  if (!ok(listed)) return null
  const entries = new Map<string, string>()
  for (const item of listed.stdout.split('\u0000')) {
    const tab = item.indexOf('\t')
    const path = item.slice(tab + 1)
    if (tab !== -1 && /^100(?:644|755) blob /.test(item) && worktreePath(repo.root, path) &&
        !isPluginPath(path) && !isPluginPath(path.toLowerCase())) entries.set(path, item)
  }
  return entries
}

async function gitBusy($: EngineInterface, gitDir: string): Promise<{ op: string; marker: string } | null> {
  for (const [marker, op] of SNAP_GIT_BUSY) {
    let there = true
    try {
      there = (await $.fs.exists(`${gitDir}/${marker}`)) === true
    } catch {}
    if (there) return { op, marker }
  }
  return null
}

export function restoreCheck(touched: readonly string[], still: readonly Change[] | null): { left: string[]; unchecked: boolean } {
  if (still === null) return { left: [], unchecked: true }
  const t = new Set(touched)
  return { left: [...new Set(still.map((c) => c.path).filter((p) => t.has(p)))], unchecked: false }
}

export function undoCommand($: EngineInterface, args: readonly string[]): Promise<string> {
  return locked(() => undoNow($, args)).catch(() => 'Undo: it failed; nothing more was changed.')
}

async function trackedOf($: EngineInterface, root: string, paths: readonly string[]): Promise<Set<string>> {
  const out = new Set<string>()
  for (let i = 0; i < paths.length; i += SNAP_CLEAN_CHUNK) {
    const part = paths.slice(i, i + SNAP_CLEAN_CHUNK)
    const r = await git($, root, ['ls-files', '-z', '--', ...part])
    for (const p of ok(r) ? r.stdout.split('\u0000') : part) if (p) out.add(p)
  }
  return out
}

async function applyTree($: EngineInterface, repo: Repo, before: string, target: ReadonlyMap<string, string>, write: string[], remove: string[]): Promise<boolean> {
  const index = `${repo.gitDir}/agent-services-snap-${await sessionTag($)}.index`
  const args = { index }
  if ((await pathInfo($, index)).kind === 'unsafe') return false
  try {
    if (!ok(await git($, repo.root, ['read-tree', before], args))) return false
    let info = remove.map((p) => `0 ${'0'.repeat(before.length)}\t${p}\u0000`).join('')
    for (const path of write) {
      const entry = target.get(path)
      if (!entry) return false
      info += `${entry}\u0000`
    }
    if (!ok(await git($, repo.root, ['update-index', '-z', '--index-info'], { index, stdin: info }))) return false
    const tree = await git($, repo.root, ['write-tree'], args)
    if (!ok(tree) || !isOid(tree.stdout.trim())) return false
    const env = await rawEnvironment($, repo)
    if (!env) return false
    const raw = { index, env }
    if (!ok(await git($, repo.root, ['read-tree', before], raw))) return false
    const beforeApply = pathsOf($, repo.root)
    for (const path of [...write, ...remove]) if ((await beforeApply.inspect(path)).kind === 'unsafe') return false
    if (!ok(await git($, repo.root, ['update-index', '--refresh'], raw))) return false
    const afterRefresh = pathsOf($, repo.root)
    for (const path of [...write, ...remove]) if ((await afterRefresh.inspect(path)).kind === 'unsafe') return false
    return ok(await git($, repo.root, ['read-tree', '--no-sparse-checkout', '--no-recurse-submodules', '-u', '-m', before, tree.stdout.trim()], raw))
  } finally {
    try {
      const { kind } = await pathInfo($, index)
      if (kind === 'file' || kind === 'unknown') await $.fs.write(index, '')
    } catch {}
  }
}

async function undoNow($: EngineInterface, args: readonly string[]): Promise<string> {
  try {
    const words = args.map((a) => String(a).trim()).filter(Boolean)
    const apply = words.includes('--apply')
    const skip = words.includes('--skip-changed')
    const over = !skip && words.includes('--overwrite')
    const unknown = words.filter((w) => w.startsWith('-') && !['--apply', '--skip-changed', '--overwrite'].includes(w))
    const ids = words.filter((w) => !w.startsWith('-'))
    if (unknown.length || ids.length > 1) return 'Undo: the id must be one snapshot id from the list (call undo without an id for the list).'
    const repo = await repoOf($)
    if (!repo) return 'Undo: this session is not in a git repository, so there are no snapshots.'
    const list = await snaps($, repo.root)
    if (list === null) return 'Undo: git could not list the snapshots.'
    if (!ids.length) {
      if (!list.length) return `Undo: no snapshot in ${repo.root} yet.`
      const jobs = await listJobs($)
      const lines = [...list].reverse().slice(0, 20).map((s) => {
        const job = jobs.find((j) => (j as Obj).snapshot === s.id)
        if (s.label !== undefined) return `  ${s.id}  before prompt ${snapTime(s.id)}: "${s.label}"`
        return `  ${s.id}  ${snapTime(s.id)}${job ? `  before background job ${job.id} ("${oneLine(job.title || '', 60)}")` : ''}`
      })
      return [`Snapshots in ${repo.root} (newest first, ${list.length} kept):`, ...lines,
        'Call undo with an id to see what restoring that snapshot would change; nothing changes without apply true.'].join('\n')
    }
    const id = ids[0]!
    if (!isSnapId(id)) return `Undo: "${oneLine(id, 40)}" is not a snapshot id (call undo without an id for the list).`
    const at = list.findIndex((s) => s.id === id)
    if (at < 0) return `Undo: no snapshot ${id} in ${repo.root} (call undo without an id for the list).`
    const snap = list[at]!
    const next = list[at + 1] ?? null
    const target = await restoreEntries($, repo, snap.tree)
    if (target === null) return 'Undo: git could not read the snapshot tree; nothing was changed.'
    const now = await capture($, repo, target)
    if ('skipped' in now) return `Undo: the working tree could not be read (${now.skipped}); nothing was changed.`
    const changes = (await diffNames($, repo.root, snap.tree, now.tree))?.filter((c) => c.status !== 'A' || !/(?:^|\/)\.agent\/\.gitignore$/.test(c.path)) ?? null
    const preview = apply ? dryRun.get(id) : undefined
    const base = next?.tree ?? preview?.tree
    const later = base && base !== now.tree ? await diffNames($, repo.root, base, now.tree) : []
    const extraLater = next && preview && (now.extra.size || preview.extra.size) && preview.tree !== now.tree
      ? await diffNames($, repo.root, preview.tree, now.tree) : []
    if (changes === null || later === null || extraLater === null) return 'Undo: git could not compare the snapshot with the working tree; nothing was changed.'
    const pendingWriter = next === null && await waitingForWriter($, repo.root, snap)
    const paths = pathsOf($, repo.root)
    const unsafe = new Set<string>()
    for (const c of changes) if ((await paths.inspect(c.path)).kind === 'unsafe') unsafe.add(c.path)
    const additions = changes.filter((c) => c.status === 'A' && !unsafe.has(c.path)).map((c) => c.path)
    const tracked = await trackedOf($, repo.root, additions)
    const aliases = new Map<string, string>()
    for (const c of changes) {
      if (c.status !== 'D' || unsafe.has(c.path)) continue
      const alias = await caseAlias($, repo.root, c.path, additions)
      if (alias) aliases.set(c.path, alias)
    }
    const late = new Set((pendingWriter ? changes : later).map((c) => c.path))
    const reappeared = next ? later.filter((c) => c.status === 'A' && target.has(c.path)) : []
    const disappeared = changes.filter((c) => c.status === 'D' && target.has(c.path) && !aliases.has(c.path))
    const unverified = new Set(reappeared.map((c) => c.path))
    if (next && (reappeared.length || disappeared.length)) {
      const omitted = await omittedAt($, repo.root, next)
      const current = reappeared.some((c) => omitted.has(c.path)) ? await restoreEntries($, repo, now.tree) : null
      for (const { path } of reappeared) {
        const blob = omitted.get(path)
        const entry = current?.get(path)
        if (!blob || !entry) continue
        const [mode, , oid] = entry.slice(0, entry.indexOf('\t')).split(' ')
        if (oid !== blob) { unverified.delete(path); continue }
        if (mode !== target.get(path)!.slice(0, 6)) continue
        unverified.delete(path)
        late.delete(path)
      }
      for (const c of disappeared) if (omitted.has(c.path)) late.add(c.path)
    }
    for (const c of extraLater) if (now.extra.has(c.path) || preview?.extra.has(c.path)) late.add(c.path)
    for (const [path, alias] of aliases) {
      if (late.has(path) || late.has(alias)) { late.add(path); late.add(alias) }
    }
    const removals = new Set(additions.filter((p) => !tracked.has(p) && !(skip && late.has(p))))
    const unc: string[] = []
    for (const c of changes) {
      if (c.status !== 'A' && !target.has(c.path)) unsafe.add(c.path)
      if (c.status !== 'D' || unsafe.has(c.path) || removals.has(aliases.get(c.path) ?? '')) continue
      if (await occupied($, repo.root, c.path, removals, paths)) unc.push(c.path)
    }
    for (const p of [...unsafe, ...unc]) {
      const alias = aliases.get(p)
      if (alias) unsafe.add(alias)
    }
    const plan = undoPlan(changes.filter((c) => !unsafe.has(c.path)), [...late], unc)
    const nums = await git($, repo.root, ['diff-tree', '-r', '-z', '--no-renames', '--numstat', snap.tree, now.tree])
    const counts: Record<string, string> = ok(nums) ? parseNumstat(nums.stdout) : Object.create(null)
    const head = `Snapshot ${id} (taken ${snapTime(id)}) in ${repo.root}`
    const total = plan.restore.length + plan.recreate.length + plan.remove.length
    if (!apply) dryRun.set(id, now)
    if (!total && !plan.uncaptured.length && !unsafe.size) return `${head}: the working tree is the same as the snapshot; nothing to restore.`
    const conflict = new Set(plan.conflicts)
    const row = (what: string, p: string) => `  ${what.padEnd(9)} ${p}${counts[p] ? ` (${counts[p]})` : ''}` +
      `${conflict.has(p) ? '  [changed later]' : ''}${what === 'delete' && tracked.has(p) ? '  [git tracks it: left as it is]' : ''}`
    const rows = [
      ...plan.restore.map((p) => row('restore', p)),
      ...plan.recreate.map((p) => row('re-create', p)),
      ...plan.remove.map((p) => row('delete', p)),
    ]
    const whyNext = plan.conflicts.some((p) => unverified.has(p)) ? 'changed later or could not be verified against' : 'changed after'
    const laterWhy = next ? `${whyNext} the next snapshot ${next.id} (${snapTime(next.id)})` : pendingWriter
      ? 'changed after this snapshot, which is the newest (no later snapshot shows which changes belong to the step being undone)'
      : 'changed after the dry run'
    const busy = await gitBusy($, repo.gitDir)
    const busyWhy = busy ? `a git ${busy.op} is in progress in ${repo.root} (${busy.marker} in its git folder)` : ''
    if (!apply) {
      const out = [`${head}: restoring it would change ${total} file${total === 1 ? '' : 's'}:`, ...rows.slice(0, SNAP_LIST_MAX)]
      if (rows.length > SNAP_LIST_MAX) out.push(`  ... and ${rows.length - SNAP_LIST_MAX} more`)
      if (plan.uncaptured.length) out.push(`Left as they are (on disk but in no snapshot: ignored or too large): ${plan.uncaptured.slice(0, 20).join(', ')}`)
      if (unsafe.size) out.push(`Left as they are (unsafe snapshot paths): ${[...unsafe].slice(0, 20).join(', ')}`)
      if (plan.conflicts.length) out.push(`[changed later]: ${laterWhy}; apply refuses while there are any: skip_changed true leaves them as they are, overwrite true restores them too.`)
      if (busy) out.push(`Apply refuses now: ${busyWhy}. Finish or abort it first (for example git ${busy.op.split(' ')[0]} --continue or --abort).`)
      out.push(`This was a dry run. To restore: call undo with this id and apply true${plan.conflicts.length ? plan.conflicts.length < total ? ' (and skip_changed true or overwrite true)' : ' and overwrite true' : ''}. The current state is saved as a snapshot first.`)
      return out.join('\n')
    }
    if (busy) {
      return `Not restored: ${busyWhy}. Restoring files in the middle of it could mix the two. Nothing was changed. ` +
        'Finish or abort that operation first, then call undo with this id again (the dry run first).'
    }
    if (plan.conflicts.length && !skip && !over) {
      return `Not restored: ${plan.conflicts.length} file${plan.conflicts.length === 1 ? ' was' : 's were'} ${laterWhy}: ` +
        `${plan.conflicts.slice(0, 20).join(', ')}${plan.conflicts.length > 20 ? ', ...' : ''}. Nothing was changed. Call ` +
        'undo with this id, apply true and ' + (plan.conflicts.length < total ? 'skip_changed true to restore the others and leave those as they are, or ' : '') +
        'overwrite true to restore those too: their current state is saved as a snapshot first.'
    }
    const skipSet = skip ? conflict : new Set<string>()
    const write = [...plan.restore, ...plan.recreate].filter((p) => !skipSet.has(p))
    const remove = plan.remove.filter((p) => !skipSet.has(p) && !tracked.has(p))
    if (!write.length && !remove.length) return `${head}: ${unsafe.size || plan.uncaptured.length ? 'all paths were left as they are' : 'every file to restore changed later and was left as it is'}; nothing was changed.`
    const saved = await takeNow($, 'before-undo', null, undefined, undefined, target)
    if (!('snap' in saved)) return `Not restored: the current state could not be saved first (${saved.skipped}); nothing was changed.`
    if (saved.snap.tree !== now.tree) return 'Not restored: the working tree changed while the current state was being saved. Run undo again from its dry run.'
    const applied = await applyTree($, repo, now.tree, target, write, remove)
    const after = await capture($, repo, target)
    const still = 'tree' in after ? await diffNames($, repo.root, snap.tree, after.tree) : null
    const touched = new Set([...write, ...remove])
    const { left, unchecked } = restoreCheck([...touched], still)
    const done = touched.size - left.length
    const out = [unchecked
      ? `${head}: wrote ${touched.size} file${touched.size === 1 ? '' : 's'}, but the working tree could not be read again, so the result was not checked (call undo with this id again for a dry run: an empty one means every file came back). The state before this restore is snapshot ${saved.snap.id} (call undo with that id to see how to go back).`
      : `${head}: restored ${done} of ${touched.size} file${touched.size === 1 ? '' : 's'}. The state before this restore is snapshot ${saved.snap.id} (call undo with that id to see how to go back).`]
    if (left.length) out.push(`Not restored (still different from the snapshot after the restore): ${left.slice(0, 20).join(', ')}${left.length > 20 ? ', ...' : ''}`)
    if (unchecked && !applied) out.push('Git reported an error during restore.')
    if (tracked.size) out.push(`Left as they are (git tracks them, so they are never deleted here; remove them with git rm if wanted): ${[...tracked].slice(0, 20).join(', ')}`)
    if (skip && plan.conflicts.length) out.push(`Left as they are (changed later): ${plan.conflicts.slice(0, 20).join(', ')}`)
    if (plan.uncaptured.length) out.push(`Left as they are (in no snapshot): ${plan.uncaptured.slice(0, 20).join(', ')}`)
    if (unsafe.size) out.push(`Left as they are (unsafe snapshot paths): ${[...unsafe].slice(0, 20).join(', ')}`)
    if (!applied && !left.length && !unchecked) out.push('Git reported an error during restore, but the files now match the snapshot.')
    return out.join('\n')
  } catch {
    return 'Undo: it failed; nothing more was changed.'
  }
}


export const UNDO_SPEC = {
  name: 'undo',
  isDeferred: true,
  description: 'List or restore the working-tree snapshots agent-services took in this git repository, only when ' +
    'the user asked in this conversation to rewind, undo or restore files (no confirmation question is needed then). ' +
    'No id: the list. An id: a dry run of what restoring it would change. apply true after that dry run: restores it; ' +
    'the current state is saved as a snapshot first and git-tracked files are never deleted. Then tell the user what ' +
    'was restored and the id holding the state before. Local only. ' +
    'Use backup to list, preview or remove local copies made before shell commands, or apply a previewed copy with apply true.',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', maxLength: 64, description: 'A snapshot id from the list; leave it out for the list' },
      apply: { type: 'boolean', description: 'true restores the snapshot (only after its dry run in this session)' },
      skip_changed: { type: 'boolean', description: 'true leaves files changed after the next snapshot as they are' },
      backup: { type: 'string', maxLength: 80, description: '"list", "<id>" (a dry run), "remove <id>"' },
      overwrite: { type: 'boolean' },
    },
    required: [],
    additionalProperties: false,
  },
}

export async function registerUndo($: EngineInterface): Promise<void> {
  try {
    await $.tool.register({ ...UNDO_SPEC } as any)
  } catch {}
}

export async function undoTool($: EngineInterface, e: Obj): Promise<{ result: string }> {
  try {
    if (isObj(e) && typeof e.backup === 'string') return await backupUndo($, e)
    if (!isObj(e) || e.agentId) return { result: 'Only the main conversation can restore a snapshot; nothing was changed.' }
    const id = typeof e.id === 'string' ? e.id.trim() : ''
    const apply = e.apply === true
    if (apply && id && !dryRun.has(id)) {
      return { result: `Not restored: look at what snapshot ${oneLine(id, 40)} would change first (call undo with the id and without apply).` }
    }
    const words = [id, ...(apply && id ? ['--apply'] : []), ...(e.skip_changed === true ? ['--skip-changed'] : []), ...(e.overwrite === true ? ['--overwrite'] : [])]
    const result = await undoCommand($, words)
    return { result }
  } catch {
    return { result: 'Undo: it failed; nothing more was changed.' }
  }
}
