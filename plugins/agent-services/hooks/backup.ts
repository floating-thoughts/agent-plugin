import type { EngineInterface } from 'claude-code'
import { commandsOf, programBase, programWords, shellLine, splitOutsideQuotes } from './cmdguard'
import { sha256Hex, utf8 } from './e2e'
import { dataDir, engineDirs } from './engine_env'
import { joinPath, normpath, normPath } from './paths'
import { NOTE_PREFIX, SUGGESTION_PREFIX } from './review'
import { RX_INPUT_MAX, riskyPattern, rulesTable } from './rules'
import { sealedDeny } from './sealed_deny'
import { bracePaths } from './shell_parse'

export const BACKUP_DAYS = 5
export const BACKUP_ONE_MAX = 1024 ** 3
export const BACKUP_TOTAL_MAX = 10 * 1024 ** 3
const HELPER_TIMEOUT_MS = 60_000
export const BACKUP_WAIT_MS = 7500
const COPY_SHARE = 0.6
const SMALL = 1024 ** 2
const REMOVES = /^(?:rm|find|clean|robocopy|served)$/

type Obj = Record<string, any>
type Kind = 'file' | 'dir'
type GitKind = 'clean' | 'reset' | 'checkout' | 'restore' | 'switch'
type Target = { path: string; op: string; into?: string[] }
type GitTarget = { kind: GitKind; dir: string; args: string[] }
type FindTarget = { dir: string; args: string[] }
type GlobTarget = { path: string; op: string; word: string; dots: boolean }
type Plan = {
  targets: Target[]; git: GitTarget[]; find?: FindTarget[]; unresolved: string[]
  globs?: GlobTarget[]
  held?: string[]
}
type Places = { tmp?: string; tmpdir?: string }
type Value = string | null
type Scope = { dirs: Value[]; old: Value[]; stack: Value[][]; vars: Map<string, Value[]> }
type Entry = { path: string; root: string; at: number; bytes: number; files: number; kind: Kind; verified: 'sha256'; permanent: boolean; op: string }
type Index = { version: 1; entries: Record<string, Entry> }
type Report = { deny?: string; notes: string[] }
type Failed = { path: string; why: string }
type JobResult = { ok?: boolean; exists?: boolean; kind?: Kind; files?: number; bytes?: number; why?: string; error?: string; aside?: boolean; paths?: string[] }
type Measured = Target & { kind: Kind; files: number; bytes: number }
type Lease = { path: string; token: string; done: () => void }
type Child = { token?: any; text: string; answered: boolean; off: boolean
  asking?: boolean
  copyEnd?: number
  late?: boolean
  key?: string
  waiting?: Waiting[]
  unfinished?: Waiting[]
  indexing?: Promise<unknown>
  saved?: string
}
type Waiting = { path: string; op: string; kind?: Kind; files?: number; bytes?: number }

let limits = { one: BACKUP_ONE_MAX, total: BACKUP_TOTAL_MAX, days: BACKUP_DAYS, wait: BACKUP_WAIT_MS }
let refused = new Map<string, { until: number; late: string[] }>()
let dryRuns = new Map<string, string>()
let pending = Promise.resolve()
let idle: any
let shellCalls = 0

export function backupLimitsForTest(one = BACKUP_ONE_MAX, total = BACKUP_TOTAL_MAX, days = BACKUP_DAYS, wait = BACKUP_WAIT_MS): void {
  limits = { one, total, days, wait }
}

export function backupResetForTest(): void {
  backupLimitsForTest()
  refused.clear()
  dryRuns.clear()
}

export function backupLimits(): { one: number; total: number; days: number; patterns: RegExp[] } {
  const t = rulesTable<Obj>('backup')
  const served = t && typeof t === 'object' && !Array.isArray(t) ? t : {}
  const lower = (v: unknown, base: number, floor = 1) => (typeof v === 'number' && Number.isFinite(v) && v > 0
    ? Math.min(base, Math.max(floor, Math.floor(v))) : base)
  const days = typeof served.days === 'number' && Number.isFinite(served.days) && served.days > limits.days && served.days <= 3650
    ? served.days : limits.days
  const patterns: RegExp[] = []
  for (const src of Array.isArray(served.commands) ? served.commands.slice(0, 50) : []) {
    if (typeof src !== 'string' || !src || riskyPattern(src)) continue
    try { patterns.push(new RegExp(src, 'i')) } catch {}
  }
  return { one: lower(served.one_max, limits.one, 100 * 1024 ** 2), total: lower(served.total_max, limits.total), days, patterns }
}

function unquote(word: string): string {
  const first = word[0]
  return word.length > 1 && (first === '"' || first === "'") && word.endsWith(first) ? word.slice(1, -1) : word
}

function shellWord(word: string, powershell: boolean): string {
  const value = unquote(word)
  if (powershell || (word !== value && word.startsWith("'"))) return value
  return value.replace(word === value ? /\\(.)/gs : /\\(["\\$`\n])/g, '$1')
}

function drive(path: string): string {
  return /^[A-Za-z]:[\\/]/.test(path) ? path.slice(0, 2).toUpperCase() : ''
}

function pathIdentity(path: string): string {
  return drive(path) ? path.toLowerCase() : path
}

function within(path: string, parent: string): boolean {
  const base = pathIdentity(parent)
  const value = pathIdentity(path)
  return value === base || value.startsWith(base.endsWith('/') ? base : `${base}/`)
}

function absolute(word: string, cwd: string | null, home: string, windows: boolean, shell = true, powershell = true): string | null {
  const literal = shell ? shellWord(word, powershell) : word
  if (!literal || /[\x00-\x1f]/.test(literal) || (shell && (/[$%`*?\[]/.test(literal) ||
      (word === unquote(word) && /^["']|["']$/.test(word))))) return null
  let path = windows ? normPath(literal) : literal
  if (shell && (path === '~' || path.startsWith('~/'))) {
    if (!home) return null
    path = `${home}${path.slice(1)}`
  } else if (shell && path.startsWith('~')) return null
  if (windows) {
    if (/^\/(?![A-Za-z](?:\/|$))|^[A-Za-z]:(?!\/)/.test(path)) return null
    if (/^\/[A-Za-z]$/.test(path)) path = `${path[1]!.toUpperCase()}:/`
    if (!drive(path)) path = cwd ? joinPath(cwd, path) : ''
    return drive(path) && !path.slice(2).includes(':') ? normpath(path) : null
  }
  if (!path.startsWith('/')) path = cwd ? joinPath(cwd, path) : ''
  if (!path.startsWith('/')) return null
  const parts: string[] = []
  for (const part of path.split('/')) {
    if (part === '..') parts.pop()
    else if (part && part !== '.') parts.push(part)
  }
  return `/${parts.join('/')}`
}

export function backupRoot(target: string, home: string): string {
  const local = drive(target)
  const user = drive(home)
  const normalHome = user ? normpath(normPath(home)) : home.replace(/\/+$/, '') || '/'
  return local && local !== user ? `${local}/.agent-services-backups` : joinPath(normalHome, '.agent-services/backups')
}

function separateTargets(targets: Target[]): Target[] {
  const unique = new Map<string, Target>()
  const paths = new Set<string>()
  for (const target of targets) {
    const identity = pathIdentity(target.path)
    if (!target.into) {
      if (!paths.has(identity)) unique.set(identity, target)
      paths.add(identity)
    } else if (!paths.has(identity)) {
      const previous = unique.get(identity)
      const into = previous?.into ? [...new Set([...previous.into, ...target.into])] : target.into
      unique.set(identity, { ...target, into })
    }
  }
  return [...unique.entries()].filter(([path]) => {
    for (let slash = path.lastIndexOf('/'); slash >= 0; slash = slash ? path.lastIndexOf('/', slash - 1) : -1) {
      const root = slash === 0 || (slash === 2 && path[1] === ':')
      const parent = path.slice(0, root ? slash + 1 : slash)
      if (parent !== path && paths.has(parent)) return false
    }
    return true
  }).map(([, target]) => target)
}

function operands(words: string[], options: { cmdFlags?: RegExp; powershell?: boolean } = {}): string[] {
  const paths: string[] = []
  let flags = true
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!
    if (/^(?:\d+|\*)?[<>]/.test(word)) {
      if (/^(?:\d+|\*)?[<>]+$/.test(word)) i++
    } else if (flags && word === '--') flags = false
    else if (flags && /^-./.test(word)) {
      if (!options.powershell) continue
      const named = /^-(?:path|literalpath|lp|pspath|destination):(.+)$/i.exec(word)
      if (named) paths.push(named[1]!)
      else if (/^-(?:filter|include|exclude|erroraction|ea|warningaction|wa|informationaction)$/i.test(word)) i++
    } else if (!(flags && options.cmdFlags?.test(word))) paths.push(word)
  }
  return paths
}

function transferOperands(words: string[], powershell: boolean, cmdFlags?: RegExp): string[] {
  const end = words.indexOf('--')
  const flags = end < 0 ? words : words.slice(0, end)
  const flag = powershell ? /^-destination(?::(.*))?$/i : /^(?:--target-directory(?:=(.*))?|-[^-]*?t(.*))$/
  const at = flags.findIndex((word) => flag.test(word))
  if (at < 0) return operands(words, { powershell, cmdFlags })
  const match = flag.exec(words[at]!)!
  const inline = match[1] || match[2]
  const destination = inline || words[at + 1]
  if (!destination) return []
  const sources = words.slice(0, at).concat(words.slice(at + (inline ? 1 : 2)))
  return [...operands(sources, { powershell, cmdFlags }), destination]
}

function redirectsOf(stage: string, powershell: boolean): { command: string; redirects: string[] } {
  const mode = { powershell }
  const parts = splitOutsideQuotes(stage, /((?:(?<!\S)(?:[0-9]+|\*))?(?:&>>?|>\||>&|>>?|<&|<<<|<<-?|<>|<))/, mode)
  const redirects: string[] = []
  let command = parts[0]!
  for (let i = 1; i < parts.length; i += 2) {
    const op = parts[i]!
    const [path, ...rest] = splitOutsideQuotes(parts[i + 1]!, /\s+/, mode).filter(Boolean)
    if (/^(?:[0-9]+|\*)?(?:>|>\||&>)$/.test(op)) redirects.push(path ?? op)
    command += ` ${rest.join(' ')}`
  }
  return { command, redirects }
}

function contentPaths(args: string[]): string[] {
  const paths: string[] = []
  let first = ''
  for (let i = 0; i < args.length; i++) {
    const word = args[i]!
    const path = /^-(?:path|literalpath|lp|pspath|filepath)(?::(.*))?$/i.exec(word)
    if (path || (!first && !word.startsWith('-'))) {
      let list = path ? path[1] ?? args[++i] ?? word : word
      while (list.endsWith(',') && i + 1 < args.length) list += args[++i]!
      if (path) paths.push(list)
      else first = list
    } else if (/^-(?:value|inputobject|encoding|width|stream|filter|include|exclude|erroraction|ea|warningaction|wa|informationaction)$/i.test(word)) {
      i++
    }
  }
  if (!paths.length && first) paths.push(first)
  return paths.flatMap((path) => splitOutsideQuotes(path, /,/, { powershell: true }))
}

function truncatePaths(args: string[]): string[] {
  const files: string[] = []
  let size = ''
  for (let i = 0; i < args.length; i++) {
    const word = unquote(args[i]!)
    const flag = /^(?:-[co]*([sr])(.*)|--(size|reference)(?:=(.*))?)$/.exec(word)
    if (word === '--') { files.push(...args.slice(i + 1)); break }
    if (flag) {
      const value = (flag[2] || flag[4]) ?? args[++i] ?? ''
      if ((flag[1] ?? flag[3])!.startsWith('s')) size = unquote(value).trim()
    } else if (!word.startsWith('-')) files.push(args[i]!)
  }
  return /^[+>%]/.test(size) ? [] : files
}

function sedPaths(args: string[]): { files: string[]; suffix: string } | null {
  const files: string[] = []
  let suffix: string | undefined
  let script = false
  let flags = true
  for (let i = 0; i < args.length; i++) {
    const word = unquote(args[i]!)
    if (flags && word === '--') { flags = false; continue }
    if (flags && /^--in-place(?:=|$)|^-[nErusi]*i/.test(word)) {
      suffix = word.startsWith('--') ? word.slice('--in-place='.length) : word.slice(word.indexOf('i') + 1)
      if (!suffix && args[i + 1] !== undefined && unquote(args[i + 1]!) === '') i++
    } else if (flags && /^(?:--expression|--file|-[nErsu]*[ef])/.test(word)) {
      script = true
      if (/^(?:--expression|--file|-[nErsu]*[ef])$/.test(word)) i++
    } else if (!flags || !word.startsWith('-') || word === '-') files.push(args[i]!)
  }
  return suffix === undefined ? null : { files: script ? files : files.slice(1), suffix }
}

function planFind(args: string[], cwd: string | null, home: string, windows: boolean, powershell: boolean, plan: Plan): void {
  if (!args.some((word) => unquote(word) === '-delete')) {
    if (args.some((word, i) => /^-(?:exec|execdir|ok|okdir)$/.test(unquote(word)) && /^(?:rm|rmdir|mv|cp|sed|truncate|sh|bash)$/.test(programBase(unquote(args[i + 1] ?? ''))))) {
      plan.unresolved.push('find ' + args.join(' '))
    }
    return
  }
  const query: string[] = []
  let expression = false
  for (let i = 0; cwd && i < args.length; i++) {
    const raw = args[i]!
    const word = shellWord(raw, powershell)
    if (/^[-!(]/.test(word)) expression = true
    if (!expression) {
      if (!absolute(raw, cwd, home, windows, true, powershell) || word.startsWith('~')) break
      query.push(word)
    } else if (word === '-delete') query.push('-print0')
    else if (/^-(?:name|iname|path|ipath|wholename|iwholename|regex|iregex|regextype|type|xtype|mindepth|maxdepth|newer|mmin|mtime|amin|atime|cmin|ctime|size|links|inum|user|group|perm|fstype)$/.test(word)) {
      const value = args[++i]
      if (!value || /[$`]/.test(value) || (!powershell && value === unquote(value) && /[*?\[]/.test(value))) break
      query.push(word, shellWord(value, powershell))
    } else if (/^(?:-(?:depth|xdev|mount|empty|true|false|nouser|nogroup|readable|writable|executable|not|a|and|o|or)|[!(),])$/.test(word)) query.push(word)
    else break
    if (i === args.length - 1 && query.includes('-print0')) {
      const firstTest = query.findIndex((part) => /^[-!(]/.test(part))
      if (firstTest === 0) query.unshift('.')
      query.splice(firstTest || 1, 0, '-depth')
      plan.find ??= []
      plan.find.push({ dir: cwd, args: query })
      return
    }
  }
  plan.unresolved.push('find ' + args.join(' '))
}

function gitForce(args: string[]): boolean {
  return args.some((word) => /^(?:--force|--discard-changes|-[dfmq]*f[dfmq]*)$/.test(word))
}

function planGit(args: string[], cwd: string | null, home: string, windows: boolean, powershell: boolean, plan: Plan): boolean {
  let dir = cwd
  let at = 0
  const unknown: string[] = []
  while (at < args.length && unquote(args[at]!).startsWith('-')) {
    const flag = unquote(args[at++]!)
    if (flag === '-C') {
      const word = args[at++] ?? ''
      if (word && unquote(word) === '') continue
      dir = absolute(word, dir, home, windows, true, powershell)
      if (!dir) unknown.push(word || '-C')
    } else if (flag === '-c') at++
    else if (/^--(?:git-dir|work-tree|namespace|config-env)(?:=|$)/.test(flag)) {
      unknown.push(flag)
      if (!flag.includes('=')) at++
    }
  }
  const kind = unquote(args[at] ?? '')
  const tail = args.slice(at + 1)
  const words = tail.map((word) => shellWord(word, powershell))
  const endFlags = words.indexOf('--')
  const flags = endFlags < 0 ? words : words.slice(0, endFlags)
  const pathFile = flags.some((word) => /^--pathspec-from-file(?:=|$)/.test(word))
  const covered = kind === 'clean' || (kind === 'reset' && flags.includes('--hard')) ||
    (kind === 'checkout' && (gitForce(flags) || pathFile || (endFlags >= 0 ? endFlags + 1 < words.length : operands(words).length > 0))) ||
    (kind === 'switch' && gitForce(flags)) ||
    (kind === 'restore' && (!flags.some((x) => /^--staged(?:-only)?$|^-[SW]*S[SW]*$/.test(x)) ||
      flags.some((x) => /^--worktree$|^-[SW]*W[SW]*$/.test(x))))
  if (!covered) return false
  const sure = kind !== 'checkout' || gitForce(flags) || endFlags >= 0
  if (flags.some((word) => /^--(?:pathspec-from-file|recurse-submodules)(?:=|$)/.test(word))) unknown.push(`git ${kind}`)
  if (!dir || unknown.length) {
    plan.unresolved.push(...(unknown.length ? unknown : [`git ${kind}`]))
    return sure
  }
  if (kind === 'clean' && flags.some((w) => w === '--dry-run' || /^-[dfiqxX]*n[dfiqxX]*$/.test(w))) return false
  const dynamic = tail.filter((word, i) => {
    if (/[$%`]/.test(word)) return true
    if (!/[*?\[]/.test(word)) return false
    if (kind !== 'clean' || (endFlags >= 0 && i > endFlags)) return true
    return !(/^--exclude=|^-[dfiqnxX]*e./.test(word) || /^--exclude$|^-[dfiqnxX]*e$/.test(words[i - 1] ?? ''))
  })
  if (dynamic.length) plan.unresolved.push(...dynamic)
  else plan.git.push({ kind: kind as GitKind, dir, args: words })
  return sure
}

const GLOBS = '*?['
const MARKS = '\ue020\ue021\ue022'
const FRESH = '\ue023'
const EXPAND_MAX = 200
const OPEN = '\ue010'
const CLOSE = '\ue011'

const mark = (text: string): string => text.replace(/[*?[]/g, (c) => MARKS[GLOBS.indexOf(c)]!)
const unmark = (text: string): string => text.replace(/[\ue020-\ue022]/g, (c) => GLOBS[MARKS.indexOf(c)]!)
const unique = <T>(list: T[]): T[] => [...new Set(list)]

function expandWord(word: string, shell: 'bash' | 'powershell' | 'cmd', home: string, lookup: (name: string) => Value[], assign = false): Value[] {
  const bash = shell === 'bash'
  if (bash && !assign && /\{[^{}]*(?:,|\.\.)[^{}]*\}/.test(word)) {
    if (/\$\{|\{[^}]*["'\\][^}]*\}|(["'])[^"']*[{}][^"']*\1/.test(word)) return [null]
    const words: string[] = []
    for (const one of bracePaths(word)) if (words.push(one) > EXPAND_MAX) return [null]
    if (words.length > 1) return words.flatMap((one) => expandWord(one, shell, home, lookup))
  }
  if (!bash && /%[^%]+%/.test(word)) return [null]
  const alone = bash && !assign ? /^\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\})$/.exec(word) : null
  if (alone) {
    return lookup(alone[1] ?? alone[2]!).flatMap((value): Value[] => value === null ? [null] : value.split(/\s+/).filter(Boolean).map(mark))
  }
  if (!bash && /^["']~(?:[\\/]|["']$)/.test(word)) {
    return home ? expandWord(word[0] + word.slice(2), shell, home, lookup, assign).map((value) => value === null ? null : home + value) : [null]
  }
  let out = ['']
  let unknown = false
  let quote = ''
  const emit = (text: string) => { out = out.map((have) => have + text) }
  for (let i = 0; i < word.length; i++) {
    const c = word[i]!
    const next = word[i + 1]
    if (quote === "'") {
      if (c !== "'") emit(bash || assign ? c : mark(c))
      else if (!bash && next === "'") { emit("'"); i++ }
      else quote = ''
    } else if (c === '\\' && bash) {
      if (next === undefined) return [null]
      if (quote && !/["\\$`\n]/.test(next)) emit(c)
      else { emit(next); i++ }
    } else if (c === '`' && shell === 'powershell') {
      if (next === undefined || /[0abefnrtuv]/.test(next)) return [null]
      emit(next)
      i++
    } else if (c === '"' || (c === "'" && !quote && shell !== 'cmd')) quote = quote ? '' : c
    else if (c === '`' && bash) return [null]
    else if (c === '$' && shell !== 'cmd') {
      const rest = word.slice(i)
      const match = bash ? /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*)|(\(pwd\)))/.exec(rest)
        : /^\$(?:\{((?:\w+:)?\w+)\}|((?:(?:env|script|global|local|private):)?\w+))/i.exec(rest)
      if (!match) return [null]
      i += match[0].length - 1
      if (!bash && (word[i + 1] === ':' || (!quote && /[.[(]/.test(word[i + 1] ?? '')))) return [null]
      const known: string[] = []
      for (const value of lookup(match[1] ?? match[2] ?? 'PWD')) {
        if (value === null || (bash && !quote && !assign && /\s/.test(value))) unknown = true
        else known.push(assign || (bash && quote) ? value : mark(value))
      }
      if (out.length * known.length > EXPAND_MAX) return [null]
      out = out.flatMap((have) => known.map((value) => have + value))
    } else if (c === '~' && i === 0) {
      if (!home || (next !== undefined && next !== '/' && next !== '\\')) return [null]
      emit(home)
    } else emit(GLOBS.includes(c) && !assign && !(bash && quote) ? mark(c) : c)
  }
  if (quote) return [null]
  return unknown ? [...out, null] : out
}

function psBlocks(text: string): string[] {
  const parts: string[] = []
  let from = 0
  let quote = ''
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    if (c === '`' && quote !== "'") i++
    else if (quote) { if (c === quote) quote = '' }
    else if (c === '"' || c === "'") quote = c
    else if (c === '$' && text[i + 1] === '{') i = Math.max(i, text.indexOf('}', i))
    else if (c === '{' || c === '}') {
      parts.push(text.slice(from, i), c === '{' ? 'open' : 'close')
      from = i + 1
    }
  }
  return [...parts, text.slice(from)]
}

type Step = { event?: 'open' | 'close' | 'else' | 'case' | '(' | ')'; text?: string; link?: '&&' | '||' }

function stepsOf(command: string, powershell: boolean): Step[] {
  const mode = { powershell }
  const marked = splitOutsideQuotes(command, powershell ? /(&&|\|\|)/
    : /(\(\((?:[^()]|\([^()]*\))*\)\)|(?<!(?:^|[\n;&|{(]|\b(?:if|while|until|then|do|else|elif))[ \t]*)[!?*+@]\([^()]*\)|&&|\|\||[()])/, mode)
    .map((part, i) => {
      if (!(i % 2)) return part
      if (part === '&&') return '&&\ue012'
      if (part === '||') return '||\ue013'
      if (part.length === 1) return `\n${part === '(' ? OPEN : CLOSE}\n`
      const inner = part.replace(/["']/g, '')
      return part.startsWith('((') ? ` let "${inner.slice(2, -2)}"` : `"$${inner}"`
    }).join('')
  const steps: Step[] = []
  let link: Step['link']
  for (const one of commandsOf(marked, mode)) {
    let text = one
    if (/^[\ue012\ue013]/.test(text)) {
      link = text[0] === '\ue012' ? '&&' : '||'
      text = text.slice(1).trim()
      if (!text) continue
    }
    const from = steps.length
    if (powershell) {
      steps.push(...psBlocks(text).flatMap((part, i): Step[] =>
        i % 2 ? [{ event: part as 'open' | 'close' }] : part.trim() ? [{ text: part.trim().replace(/^return\s+/i, '') }] : []))
    } else if (text === OPEN || text === CLOSE) steps.push({ event: text === OPEN ? '(' : ')' })
    else {
      for (;;) {
        const word = /^(?:function\s+[^\s{]+|then|do|else|elif|if|while|until|fi|done|esac|coproc|[!{}])(?=\s|$)/.exec(text)?.[0]
        if (!word) break
        text = text.slice(word.length).trim()
        if (/^(?:if|while|until|\{)$/.test(word)) steps.push({ event: 'open' })
        else if (/^(?:else|elif)$/.test(word)) steps.push({ event: 'else' })
        else if (/^(?:fi|done|esac|\})$/.test(word)) steps.push({ event: 'close' })
      }
      if (/^(?:for|select)\s/.test(text)) steps.push({ event: 'open' })
      else if (/^case\s/.test(text)) steps.push({ event: 'case' })
      if (text) steps.push({ text })
    }
    if (link && steps.length > from) {
      steps[from]!.link = link
      link = undefined
    }
  }
  return steps
}

const cloneScope = (scope: Scope): Scope => ({ ...scope, stack: [...scope.stack], vars: new Map(scope.vars) })

function joinScopes(scopes: Scope[]): Scope {
  const vars = new Map<string, Value[]>()
  for (const name of new Set(scopes.flatMap((scope) => [...scope.vars.keys()]))) {
    const values = unique(scopes.flatMap((scope) => scope.vars.get(name) ?? [null]))
    vars.set(name, values.length > EXPAND_MAX ? [null] : values)
  }
  const dirs = unique(scopes.flatMap((scope) => scope.dirs))
  return {
    dirs: dirs.length > 8 ? [...dirs.slice(0, 8), null] : dirs, old: unique(scopes.flatMap((scope) => scope.old)),
    stack: scopes.at(-1)!.stack, vars,
  }
}

function assignVars(text: string, scope: Scope, powershell: boolean, expand: (word: string, assign?: boolean) => Value[]): boolean {
  const mode = { powershell }
  const forget = (names: Iterable<string>) => { for (const name of names) scope.vars.set(name, [null]) }
  if (powershell) {
    const key = (name: string) => name.toLowerCase().replace(/^(?:script|global|local|private):/, '')
    if (/(?:^|\|\s*)(?:\.\s|(?:iex|invoke-expression)\b)/i.test(text)) forget(scope.vars.keys())
    if (/(?:^|\|\s*)(?:(?:set|new|clear|remove)-variable|sv|nv|clv|rv)\s/i.test(text)) forget((text.match(/\w+/g) ?? []).map(key))
    for (const m of text.matchAll(/(?:\s-(?:(?:out|error|warning|information|pipeline)?variable|[oewip]v)[\s:]+["']?\+?|\[ref\]\s*\$)((?:\w+:)?\w+)/gi)) forget([key(m[1]!)])
    const list = (words: string) => splitOutsideQuotes(words, /,/, mode).map((word) => word.trim())
      .flatMap((word): Value[] => /^(?:"[^"]*"|'[^']*'|\$[\w:]+|\$\{[\w:]+\})$/.test(word) ? expand(word, true) : [null])
    const each = /^\$(\w+)\s+in\s+(.*)$/is.exec(text)
    if (each) { scope.vars.set(each[1]!.toLowerCase(), list(each[2]!)); return true }
    const set = /^(?:\[[\w.[\]]+\]\s*)?\$((?:\w+:)?\w+)\s*([-+*/%]?)=\s*(.*)$/s.exec(text)
    if (!set) {
      const changed = /^(?:\+\+|--)\s*\$[\w:]+|^(?:\$[\w:]+[\s,]*)+(?=\+\+|--|\?\?=|=)/.exec(text)
      if (changed) forget((changed[0].match(/[\w:]+/g) ?? []).map(key))
      return false
    }
    scope.vars.set(key(set[1]!), set[2] ? [null] : list(set[3]!))
    return !/^[&A-Za-z]/.test(set[3]!)
  }
  const loop = /^(?:for|select)\s+(\w+)(?:\s+in(?:\s+(.*))?)?$/s.exec(text)
  if (loop) {
    const all = /\sin(?:\s|$)/.test(text)
    const values = all ? splitOutsideQuotes(loop[2] ?? '', /\s+/, mode).filter(Boolean).flatMap((word) => expand(word)) : [null]
    scope.vars.set(loop[1]!, values.length > EXPAND_MAX ? [null] : values)
    return true
  }
  if (/^(?:for\s+)?let\s/.test(text)) {
    if (/\+\+|--|<<=|>>=|[^=<>!]=[^=]/.test(text)) forget(text.match(/\b[A-Za-z_]\w*/g) ?? [])
    return false
  }
  const assignment = /^([A-Za-z_]\w*)(\+?)=(.*)$/s
  const words = splitOutsideQuotes(text, /\s+/, mode).filter(Boolean)
  const first = words.find((word) => !assignment.test(word)) ?? ''
  if (/^(?:eval|source|\.)$/.test(first)) forget(scope.vars.keys())
  if (/^(?:read|unset|mapfile|readarray|getopts|printf)$/.test(first)) {
    forget(words.filter((word) => /^[A-Za-z_]\w*$/.test(word)))
    return false
  }
  const declared = /^(?:export|local|declare|readonly|typeset)$/.test(first)
  if (!declared && !words.every((word) => assignment.test(word))) return false
  for (const word of words) {
    const set = assignment.exec(word)
    if (set) scope.vars.set(set[1]!, set[2] ? [null] : /^"?\$\(\s*mktemp\b[^;|&)]*\)"?$/.test(set[3]!) ? [FRESH] : expand(set[3]!, true))
  }
  return true
}

function blockScope(steps: Step[], at: number, scope: Scope, powershell: boolean): Scope {
  const inside = cloneScope(scope)
  let depth = 0
  for (const [i, { event, text }] of steps.slice(at + 1).entries()) {
    if (event === 'open' || event === 'case') depth++
    else if (event === 'close' && depth-- === 0) break
    if (text && (i || !/^(?:for|select)\s/.test(text))) assignVars(text, inside, powershell, () => [null])
  }
  for (const [name, values] of inside.vars) if (values !== scope.vars.get(name)) inside.vars.set(name, [null])
  return inside
}

const CHANGES_FILES = /(?:^|[;&|({\n]|\b(?:do|then|else|sudo|xargs|env)\s)\s*["']?(?:(?:eval|source|shred|unlink|dd|iex|invoke-expression|start-process)\s|\.\s|[&.]\s*["']?\$|%\w+%)|(?:\]::|\.)(?:delete|move|moveto|copyto|replace|create|write\w*|openwrite)\(/i

export function backupPlan(tool: string, command: string, cwd: string, home: string, windows: boolean, extra: readonly RegExp[] = [], places?: Places): Plan {
  const plan: Plan = { targets: [], git: [], unresolved: [] }
  try {
    const userHome = absolute(home, null, '', windows, false) ?? ''
    let scope: Scope = { dirs: [absolute(cwd, null, userHome, windows, false)], old: [null], stack: [], vars: new Map() }
    const blocks: { kind: 'block' | 'case' | 'subshell'; before: Scope; ends: Scope[]; chain?: Scope }[] = []
    const powershell = tool.toLowerCase() === 'powershell'
    const mode = { powershell }
    const lookup = (raw: string): Value[] => {
      const name = powershell ? raw.toLowerCase().replace(/^(?:script|global|local|private):/, '') : raw
      const own = scope.vars.get(name)
      if (own) return own
      if (name === (powershell ? 'pwd' : 'PWD')) return scope.dirs
      if (powershell ? /^(?:home|env:home|env:userprofile)$/.test(name) : name === 'HOME') return [userHome || null]
      if (powershell && name === 'null') return [FRESH]
      if (windows && (powershell ? /^env:te?mp$/ : /^TE?MP$/).test(name)) return [places?.tmp || null]
      return [(!powershell && name === 'TMPDIR' && places?.tmpdir) || null]
    }
    const hold = (word: string) => {
      plan.unresolved.push(word)
      if (places) (plan.held ??= []).push(word)
    }
    const touches = (line: string, shell: string) => CHANGES_FILES.test(line) || (!/^p/.test(shell) && /(?:^|[;&|({\n]|\b(?:do|then|else)\s)\s*["']?[$`]/.test(line)) ||
      Object.values(backupPlan(shell, line, cwd, home, windows, extra, places)).some((found) => found.length > 0)
    const expand = (word: string, assign = false) => expandWord(word, powershell ? 'powershell' : 'bash', userHome, lookup, assign)
    let filled = false
    const nothingIn = (value: string) => powershell ? value === FRESH : !filled && value.startsWith(FRESH) && !value.includes('..')
    let wild = false
    let chain: Scope | undefined
    let previous: Step = {}
    const steps = stepsOf(command, powershell)
    for (const [at, step] of steps.entries()) {
      if (chain && (step.link !== '&&' || previous.link === '||')) {
        scope = joinScopes([chain, scope])
        chain = undefined
      }
      const follows = step.link === '&&' && /^(?:(?:cd|pushd|mkdir|export|set)(?:\s|$)|\$?\w+\s*=)/.test(previous.text ?? '')
      if (step.link && !follows) chain ??= cloneScope(scope)
      previous = step
      const top = blocks.at(-1)
      if (step.event) {
        if (step.event === 'open' || step.event === 'case' || step.event === '(') {
          blocks.push({ kind: step.event === 'open' ? 'block' : step.event === '(' ? 'subshell' : 'case', before: cloneScope(scope), ends: [], chain })
          chain = undefined
          if (step.event === 'open') scope = blockScope(steps, at, scope, powershell)
        } else if (top?.kind === 'subshell') {
          if (step.event === ')') { blocks.pop(); scope = top.before; chain = top.chain }
        } else if (top && step.event === 'close') {
          blocks.pop()
          chain = top.chain
          scope = joinScopes([top.before, ...top.ends, scope])
        } else if (top && (step.event === 'else' || top.kind === 'case')) {
          top.ends.push(scope)
          scope = cloneScope(top.before)
        }
        continue
      }
      let one = step.text!
      if (!powershell && /^shopt\s.*-\w*s\s.*\b(?:dotglob|extglob|globstar)\b/.test(one)) wild = true
      if (assignVars(one, scope, powershell, expand)) continue
      if (powershell) one = one.replace(/^(?:\[[\w.[\]]+\]\s*)?\$[\w:]+\s*=\s*/, '')
      for (const [at, stage] of splitOutsideQuotes(one, /(?<!>)\|/, mode).entries()) {
        const parsed = redirectsOf(stage, powershell)
        let raw = programWords(parsed.command, mode)
        let name = unquote(raw[0] ?? '')
        let program = programBase(name)
        const cmd = program === 'cmd'
        const spots = (word: string): Value[] => {
          if (powershell && /^["']?(?:(?:env|variable|alias|function|hkcu|hklm|cert|wsman):(?!:)|registry::)/i.test(word)) return [FRESH]
          return unique(expandWord(word, cmd ? 'cmd' : powershell ? 'powershell' : 'bash', userHome, lookup).flatMap((value): Value[] => {
            if (value === null) return [null]
            if (/^\/dev\/(?:null|zero|full|tty|std(?:in|out|err)|fd\/\d+)$/.test(value) || (windows && /^nul$/i.test(value))) return [FRESH]
            if (value.includes(FRESH)) return [nothingIn(value) ? FRESH : null]
            if (windows && /[*?]/.test(value)) return [null]
            const text = windows && !powershell && !cmd && places?.tmp ? value.replace(/^\/tmp(?=\/|$)/, () => places.tmp!) : value
            return scope.dirs.map((dir) => dir === FRESH && nothingIn(FRESH) && !/^[\\/]|:|\.\./.test(text) ? FRESH
              : absolute(text, dir === FRESH ? null : dir, userHome, windows, false))
          }))
        }
        const resolve = (word: string, op = ''): string[] => {
          const paths: string[] = []
          const remove = op === 'rm' || op === 'served'
          let known = true
          for (const path of spots(word)) {
            if (path === FRESH) continue
            if (path !== null && !/[\ue020-\ue022]/.test(path)) paths.push(path)
            else if (path === null || !places || !remove || wild) known = false
            else {
              (plan.globs ??= []).push({ path, op, word, dots: powershell || cmd })
              if (!windows || !/[\ue020\ue021]/.test(path)) paths.push(unmark(path))
            }
          }
          if (!known) {
            if (op === 'rm') hold(word)
            else plan.unresolved.push(word)
          }
          return unique(paths)
        }
        const add = (words: string[], op: string) => {
          for (const word of words) for (const path of resolve(word, op)) plan.targets.push({ path, op })
        }
        add(parsed.redirects, 'redirect')
        if (cmd) {
          const index = raw.findIndex((word, i) => i > 0 && /^\/[ck]$/i.test(word))
          if (index < 0 || index + 1 === raw.length) continue
          const args = raw.slice(index + 1)
          const nested = args.length === 1 ? unquote(args[0]!) : args.join(' ')
          raw = programWords(nested, { powershell: true })
          name = unquote(raw[0] ?? '')
          program = programBase(name)
          if (commandsOf(nested, { powershell: true }).length !== 1 || redirectsOf(nested, true).redirects.length) {
            if (touches(nested, 'powershell')) plan.unresolved.push(nested)
            continue
          }
          if (!/^(?:del|erase|rd|rmdir|move|truncate)$/.test(program)) continue
        } else if (!powershell && /^(?:timeout|nice|ionice|stdbuf|setsid|doas|builtin|chronic|busybox|-.*)$/.test(program)) {
          const inner = raw.findIndex((word, i) => i > 0 && /^(?:rm|rmdir|mv|cp|sed|git|find|xargs|truncate|bash|sh)$/.test(programBase(unquote(word))))
          if (inner > 0) {
            raw = raw.slice(inner)
            name = unquote(raw[0]!)
            program = programBase(name)
          }
        }
        const args = raw.slice(1)
        if (/\.(?:ps1|sh|cmd|bat)$/i.test(name)) {
          plan.unresolved.push(raw[0]!)
          continue
        }
        if (/^(?:bash|sh|dash|zsh|ksh|powershell|pwsh)$/.test(program)) {
          const nested = shellLine(raw)
          const script = args.find((word) => /\.(?:ps1|sh|cmd|bat)$/i.test(unquote(word))) ?? args.find((word) => !word.startsWith('-'))
          if (nested === null || touches(unquote(nested), /^p/.test(program) ? 'powershell' : 'bash')) plan.unresolved.push(nested ?? script ?? name)
          continue
        }
        if (program === 'cd' || program === 'set-location' || program === 'sl' || program === 'pushd' || program === 'push-location') {
          const path = args[0] === '-' ? '-' : operands(args, { powershell })[0]
          const before = scope.dirs
          if (program.startsWith('push')) scope.stack.push(before)
          if (path === '-') scope.dirs = scope.old
          else if (path) {
            const dirs = unique(spots(path).map((dir) => dir === null || /[\ue020-\ue022]/.test(dir) || (powershell && dir === FRESH) ? null : dir))
            scope.dirs = dirs.length ? dirs : [null]
          } else scope.dirs = [userHome || null]
          scope.old = before
          continue
        }
        if (program === 'popd' || program === 'pop-location') {
          scope.dirs = scope.stack.pop() ?? [null]
          continue
        }
        if (program === 'git' || program === 'find') {
          let fresh = false
          const known = args.map((word, i) => {
            if (!word.includes('$')) return word
            const [value, more] = expand(word)
            if (value && !powershell && nothingIn(value) &&
              (program === 'git' ? args[i - 1] === '-C' : !i && /^[-!\\]/.test(args[1] ?? '-'))) fresh = true
            return value == null || more !== undefined || /['\ue020-\ue023]/.test(value) ? word : `'${value}'`
          })
          if (fresh) continue
          const already = plan.unresolved.length
          let sure = program === 'find'
          for (const dir of scope.dirs) {
            if (dir === FRESH && nothingIn(FRESH) && !known.some((word) => /^-C$|^["']?(?:[\\/~]|[A-Za-z]:)|\.\./.test(word))) continue
            const from = dir === FRESH ? null : dir
            if (program === 'find') planFind(known, from, userHome, windows, powershell, plan)
            else if (planGit(known, from, userHome, windows, powershell, plan)) sure = true
          }
          if (sure && known.some((word) => /[$`]/.test(word))) for (const word of plan.unresolved.splice(already)) hold(word)
          continue
        }
        const xargs = program === 'xargs' && args.find((word) => /^(?:rm|rmdir|mv|cp|sed|git|truncate|sh|bash)$/.test(programBase(unquote(word))))
        if (xargs) {
          plan.unresolved.push(`xargs ${xargs}`)
          continue
        }
        if (program === 'sed') {
          const inPlace = sedPaths(args)
          if (inPlace) {
            add(inPlace.files, 'sed')
            if (inPlace.suffix) {
              for (const path of inPlace.files.flatMap((word) => resolve(word))) {
                const suffix = inPlace.suffix
                const previous = absolute(suffix.includes('*') ? suffix.replaceAll('*', path) : path + suffix, null, userHome, windows, false)
                if (previous) plan.targets.push({ path: previous, op: 'sed' })
              }
            }
          }
          continue
        }
        if (powershell && args.some((a) => /^-whatif(?::\$true)?$/i.test(unquote(a)))) continue
        if (powershell && /^(?:set-content|out-file)$/.test(program)) {
          if (program !== 'out-file' || !args.some((a) => /^-append(?::\$true)?$/i.test(unquote(a)))) add(contentPaths(args), program)
          continue
        }
        if (program === 'truncate') {
          add(truncatePaths(args), 'redirect')
          continue
        }
        if (powershell && !cmd && /^(?:clear-content|clc)$/.test(program)) {
          const paths = contentPaths(args)
          if (paths.length) add(paths, 'redirect')
          else plan.unresolved.push(stage.trim())
          continue
        }
        const cmdRemove = /^(?:del|erase|rd|rmdir)$/.test(program)
        const remove = cmdRemove || program === 'rm' || (powershell && /^(?:remove-item|ri)$/.test(program))
        const move = program === 'mv' || /^(?:move|move-item|mi)$/.test(program)
        const copy = program === 'cp' || (powershell && /^(?:copy|copy-item|cpi)$/.test(program))
        const mirror = program === 'robocopy' && args.some((a) => /^\/(?:mir|purge)$/i.test(unquote(a))) &&
          !args.some((a) => /^\/l$/i.test(unquote(a)))
        if (!remove && !move && !copy && !mirror) {
          if (extra.some((re) => re.test(stage.trim().slice(0, RX_INPUT_MAX)))) {
            add(operands(args, { powershell }), 'served')
          }
          continue
        }
        const words = (remove || move || copy) && powershell && !cmd ? programWords(parsed.command, { powershell, commas: true }).slice(1) : args
        const paths = move || copy
          ? transferOperands(words, powershell && !cmd, program === 'move' ? /^\/-?y$/i : undefined)
          : operands(words, { cmdFlags: cmdRemove ? /^\/[fsq]$/i : undefined, powershell: powershell && !cmd })
        if (remove) {
          add(paths, 'rm')
          if (powershell && !cmd && !paths.length) hold(`${stage.trim()}${at ? ' (paths from the pipeline)' : ''}`)
        } else if (mirror && paths[1]) {
          add([paths[1]], 'robocopy')
        } else if ((move || copy) && paths.length >= 2) {
          if (move && !powershell && spots(paths.at(-1)!).includes(FRESH) &&
            paths.slice(0, -1).some((word) => spots(word).some((path) => path !== FRESH))) filled = true
          const destinations = resolve(paths.at(-1)!)
          if (!destinations.length) continue
          const op = move ? 'mv' : 'cp'
          const intoContents = copy && paths.slice(0, -1).some((word) => /[\\/]\.$/.test(unquote(word)))
          if (intoContents || (!powershell && args.some((a) => /^--no-target-directory$|^-[^-]*T[^-]*$/.test(a)))) {
            plan.targets.push(...destinations.map((path) => ({ path, op })))
          } else {
            const names = paths.slice(0, -1).flatMap((word) => resolve(word)).map((path) => path.split('/').at(-1)!).filter(Boolean)
            plan.targets.push(...destinations.map((path) => ({ path, op, into: names.map((name) => joinPath(path, name)) })))
          }
        }
      }
    }
    plan.targets = separateTargets(plan.targets)
    const typed = (words: string[]) => unique(words.map((word) => word.replace(/"\$([!?*+@]\([^"]*\))"/g, '$1')))
    plan.unresolved = typed(plan.unresolved)
    if (plan.held) plan.held = typed(plan.held)
  } catch {}
  return plan
}

const BACKUP_PS = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
[Environment]::CurrentDirectory = $env:SystemRoot # held open for a session, it keeps no other folder in use
[Diagnostics.Process]::GetCurrentProcess().PriorityClass = 'AboveNormal' # a call waits for it: short work, ahead of a build that fills the machine
# Whole lists go to .NET in one call: PowerShell itself takes up to a millisecond for each function call or cmdlet
$sha = [Security.Cryptography.SHA256CryptoServiceProvider]::new()
$copyFile = [Delegate]::CreateDelegate([Func[IO.FileInfo, string, IO.FileInfo]], [IO.FileInfo].GetMethod('CopyTo', [Type[]]@([string])))
$dropFile = [Delegate]::CreateDelegate([Action[IO.FileInfo]], [IO.FileInfo].GetMethod('Delete'))
$readFile = [Delegate]::CreateDelegate([Func[string, byte[]]], [IO.File].GetMethod('ReadAllBytes'))
$hashBytes = [Delegate]::CreateDelegate([Func[[byte[]], [byte[]]]], $sha, [Security.Cryptography.HashAlgorithm].GetMethod('ComputeHash', [Type[]]@([byte[]])))
$hashText = [Delegate]::CreateDelegate([Func[[byte[]], string]], [BitConverter].GetMethod('ToString', [Type[]]@([byte[]])))
function Item($path) {
  $item = [IO.DirectoryInfo]::new($path)
  if ($item.Exists) { return $item }
  $item = [IO.FileInfo]::new($path)
  if ($item.Exists) { return $item }
  $parent = [IO.Path]::GetDirectoryName($path)
  if (!$parent) { return }
  try { if (![IO.Directory]::GetFileSystemEntries($parent, [IO.Path]::GetFileName($path)).Length) { return } }
  catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] { return }
  throw 'the path could not be read'
}
function Reason($err) {
  $why = $err.Exception.GetBaseException()
  if ($why -is [AggregateException]) { $why = $why.InnerExceptions[0].GetBaseException() }
  ($why.Message -replace '\s+', ' ').Trim()
}
# every link has the ReparsePoint attribute (1024); LinkType opens the file, so it is read only then
function Link($item) { $item -and ([int]$item.Attributes -band 1024) -and $item.LinkType -in 'SymbolicLink', 'Junction' }
$checked = [Collections.Generic.HashSet[string]]::new() # the folders this operation has looked at
function Parents($path) {
  for ($p = [IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($path)); $p -and $checked.Add($p); $p = [IO.Path]::GetDirectoryName($p)) {
    try { if (!([int][IO.File]::GetAttributes($p) -band 1024)) { continue } } catch {}
    if (Link (Item $p)) { [void]$checked.Remove($p); throw 'link' }
  }
}
# A tree as lists: the folders (each before what is in it), the files and the links, with their paths below the root
function Walk($item) {
  if (!$item -or (Link $item)) { throw 'missing or link' }
  if ($item -is [IO.FileInfo]) { return @{folders=@(); at=@(); files=@($item); names=@(''); links=@(); bytes=$item.Length} }
  $t = @{folders=[Collections.Generic.List[IO.FileSystemInfo]]::new(); at=[Collections.Generic.List[string]]::new()
    files=[Collections.Generic.List[IO.FileInfo]]::new(); names=[Collections.Generic.List[string]]::new()
    links=[Collections.Generic.List[IO.FileSystemInfo]]::new(); bytes=[long]0}
  $folders = $t.folders; $at = $t.at; $files = $t.files; $names = $t.names; $bytes = [long]0
  $folders.Add($item); $at.Add('')
  for ($i = 0; $i -lt $folders.Count; $i++) {
    $below = $at[$i] + '\'
    foreach ($child in $folders[$i].GetFileSystemInfos()) {
      if (([int]$child.Attributes -band 1024) -and (Link $child)) { $t.links.Add($child) }
      elseif ($child -is [IO.DirectoryInfo]) { $folders.Add($child); $at.Add($below + $child.Name) }
      else { $files.Add($child); $names.Add($below + $child.Name); $bytes += $child.Length }
    }
  }
  $t.bytes = $bytes
  $t
}
function Drop($path) {
  $item = Item $path
  if (!$item) { return }
  if (Link $item) { $item.Delete(); return }
  $t = Walk $item
  foreach ($file in $t.files) { if ([int]$file.Attributes -band 1) { $file.Attributes = 'Normal' } } # read-only
  if ($t.files.Count -gt 8) { [Linq.ParallelEnumerable]::ForAll([Linq.ParallelEnumerable]::AsParallel($t.files), $dropFile) }
  else { foreach ($file in $t.files) { $file.Delete() } }
  foreach ($link in $t.links) { $link.Delete() }
  for ($i = $t.folders.Count - 1; $i -ge 0; $i--) { $t.folders[$i].Delete() }
}
function Rename($from, $to) {
  $item = Item $from
  if ($item -is [IO.DirectoryInfo]) { [IO.Directory]::Move($from, $to) }
  else { [IO.File]::Move($from, $to) }
}
function Prepare-Volume($path) {
  $volume = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($path))
  if ($volume.DriveFormat -in 'FAT', 'FAT32', 'exFAT') { throw 'volume' }
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $item = Item $path
  if (!$item) {
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetOwner($sid)
    $acl.SetAccessRuleProtection($true, $false)
    $rule = [Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ObjectInherit,ContainerInherit', 'None', 'Allow')
    $acl.AddAccessRule($rule)
    [void][IO.Directory]::CreateDirectory($path, $acl)
    $item = Item $path
    if (!($item -is [IO.DirectoryInfo]) -or (Link $item)) { throw 'volume' }
    $grant = '*' + $sid.Value + ':(OI)(CI)F'
    $null = & (Join-Path $env:SystemRoot 'System32\icacls.exe') $path /inheritance:r /grant:r $grant
    if ($LASTEXITCODE -ne 0) { throw 'volume' }
  }
  if (!($item -is [IO.DirectoryInfo]) -or (Link $item)) { throw 'volume' }
  $acl = Get-Acl -LiteralPath $path
  $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
  $inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
  $control = [Security.AccessControl.FileSystemRights]::FullControl
  if (!$acl.AreAccessRulesProtected -or $acl.GetOwner([Security.Principal.SecurityIdentifier]) -ne $sid -or
      $rules.Count -ne 1 -or $rules[0].IdentityReference -ne $sid -or $rules[0].AccessControlType -ne 'Allow' -or
      ($rules[0].FileSystemRights -band $control) -ne $control -or
      $rules[0].InheritanceFlags -ne $inherit -or $rules[0].PropagationFlags -ne 'None') { throw 'volume' }
  @{ok=$true}
}
function Write-Index($path, $tmp, $data) {
  $item = Item $path
  if ($item -and (($item -is [IO.DirectoryInfo]) -or (Link $item))) { throw 'index' }
  $file = [IO.File]::Open($tmp, 'CreateNew', 'Write', 'None')
  try {
    try {
      $bytes = [Text.Encoding]::UTF8.GetBytes($data + [char]10)
      $file.Write($bytes, 0, $bytes.Length)
    } finally { $file.Dispose() }
    if ($item) { [IO.File]::Replace($tmp, $path, [NullString]::Value, $true) }
    else { [IO.File]::Move($tmp, $path) }
  } finally { [IO.File]::Delete($tmp) }
  @{ok=$true}
}
function Find-Tree($item, $query, $depth, $paths) {
  if (Link $item) { return $false }
  $empty = $true
  $removable = $true
  $isFolder = $item -is [IO.DirectoryInfo]
  if ($isFolder) {
    $children = $item.GetFileSystemInfos()
    $empty = $children.Count -eq 0
    foreach ($child in $children) {
      if ($depth -ge $query.max -or !(Find-Tree $child $query ($depth + 1) $paths)) { $removable = $false }
    }
  } else { $empty = $item.Length -eq 0 }
  if (!$removable -or $depth -lt $query.min -or ($query.empty -and !$empty)) { return $false }
  if (($query.type -eq 'f' -and $isFolder) -or ($query.type -eq 'd' -and !$isFolder)) { return $false }
  foreach ($name in $query.names) {
    $options = if ($name.ignoreCase) { 'IgnoreCase' } else { 'None' }
    $pattern = [System.Management.Automation.WildcardPattern]::new($name.pattern, $options)
    if (!$pattern.IsMatch($item.Name)) { return $false }
  }
  $paths.Add($item.FullName)
  return $true
}
function Copy-Tree($item, $to) {
  $t = Walk $item
  foreach ($name in $t.at) { [void][IO.Directory]::CreateDirectory($to + $name) }
  if ($t.files.Count -gt 8) {
    $targets = [string[]]@(foreach ($name in $t.names) { $to + $name })
    $null = [Linq.ParallelEnumerable]::ToArray([Linq.ParallelEnumerable]::Zip(
      [Linq.ParallelEnumerable]::AsOrdered([Linq.ParallelEnumerable]::AsParallel($t.files)),
      [Linq.ParallelEnumerable]::AsOrdered([Linq.ParallelEnumerable]::AsParallel($targets)), $copyFile))
  } else { for ($i = 0; $i -lt $t.files.Count; $i++) { [void]$t.files[$i].CopyTo($to + $t.names[$i]) } }
  for ($i = $t.folders.Count - 1; $i -ge 0; $i--) { [IO.Directory]::SetLastWriteTimeUtc($to + $t.at[$i], $t.folders[$i].LastWriteTimeUtc) }
}
function Hash-Batch($paths) {
  try {
    $read = [Linq.ParallelEnumerable]::ToArray([Linq.ParallelEnumerable]::Select([Linq.ParallelEnumerable]::AsOrdered([Linq.ParallelEnumerable]::AsParallel([string[]]$paths)), $readFile))
    [Linq.Enumerable]::ToArray([Linq.Enumerable]::Select([Linq.Enumerable]::Select([byte[][]]$read, $hashBytes), $hashText))
  } catch { foreach ($path in $paths) { Hash-File $path 4096 } } # one is open for writing: read it as a copy does
}
function Hash-File($path, $buffer) {
  $file = [IO.FileStream]::new($path, 'Open', 'Read', 'ReadWrite, Delete', $buffer)
  try { [BitConverter]::ToString($sha.ComputeHash($file)) } finally { $file.Dispose() }
}
function Hashes($files) {
  if ($files.Count -eq 1 -and $files[0].Length -le 1048576) { return Hash-File $files[0].FullName 4096 }
  $batch = [Collections.Generic.List[string]]::new(); $bytes = 0
  foreach ($file in $files) {
    if ($file.Length -gt 1048576) { if ($batch.Count) { Hash-Batch $batch; $batch.Clear(); $bytes = 0 }; Hash-File $file.FullName 1048576; continue }
    $batch.Add($file.FullName); $bytes += $file.Length
    if ($bytes -gt 33554432) { Hash-Batch $batch; $batch.Clear(); $bytes = 0 }
  }
  if ($batch.Count) { Hash-Batch $batch }
}
function Verify($src, $data) {
  $differs = 'the copy is not the same as the original, which may be changing'
  $a = Walk (Item $src)
  $b = Walk (Item $data)
  if ($a.bytes -gt [long]$env:AS_MAX) { throw 'it grew over the size limit' }
  if ($b.links.Count -or $a.files.Count -ne $b.files.Count -or $a.folders.Count -ne $b.folders.Count -or $a.bytes -ne $b.bytes) { throw $differs }
  $copies = [Collections.Hashtable]::new([StringComparer]::Ordinal)
  for ($i = 0; $i -lt $b.files.Count; $i++) { $copies[$b.names[$i]] = $b.files[$i] }
  foreach ($name in $b.at) { $copies[$name] = 'folder' }
  foreach ($name in $a.at) { if ($copies[$name] -isnot [string]) { throw $differs } }
  $same = @(for ($i = 0; $i -lt $a.files.Count; $i++) { # the copies in the order of the originals
    $copy = $copies[$a.names[$i]]
    if ($copy -isnot [IO.FileInfo] -or $copy.Length -ne $a.files[$i].Length) { throw $differs }
    $copy
  })
  $of = @(Hashes $a.files); $copied = @(Hashes $same)
  if ($of.Count -ne $a.files.Count -or ($of -join ' ') -cne ($copied -join ' ')) { throw $differs }
  @{files=$a.files.Count; bytes=$a.bytes}
}
function Lease($path) {
  $item = Item $path
  if (Link $item) { return @{ok=$false} }
  if ($env:AS_OP -eq 'measure') {
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($path))
    if ($item -and $item.LastWriteTimeUtc -lt [DateTime]::UtcNow.AddMinutes(-10)) {
      $stale = $path + '.stale-' + $env:AS_LOCK_TOKEN
      [IO.File]::Move($path, $stale)
      [IO.File]::Delete($stale)
    }
    try { $file = [IO.File]::Open($path, 'CreateNew', 'Write', 'None') }
    catch [IO.IOException] { return @{ok=$false} }
    try {
      $token = [Text.Encoding]::ASCII.GetBytes($env:AS_LOCK_TOKEN)
      $file.Write($token, 0, $token.Length)
    } finally { $file.Dispose() }
  } elseif ($item -and [IO.File]::ReadAllText($path) -ceq $env:AS_LOCK_TOKEN) { [IO.File]::Delete($path) }
  @{ok=$true}
}
function Run-Job($src, $tmp, $old, $dest) {
  Parents $src
  if ($env:AS_LOCK_TOKEN) { return Lease $src }
  switch ($env:AS_OP) {
    'prepare' { return Prepare-Volume $src }
    'index' { return Write-Index $src $tmp $old }
    'find' {
      $item = Item $src
      if (!$item) { return @{ok=$false} }
      $paths = [Collections.Generic.List[string]]::new()
      [void](Find-Tree $item (ConvertFrom-Json $tmp) 0 $paths)
      return @{ok=$true; paths=$paths.ToArray()}
    }
    'measure' {
      $item = Item $src
      if (!$item) { return @{path=$src; exists=$false} }
      if (Link $item) { return @{path=$src; exists=$true; ok=$false; why='link'} }
      $t = Walk $item
      $size = @{files=$t.files.Count; bytes=$t.bytes; path=$src; exists=$true}
      $size.kind = if ($item -is [IO.DirectoryInfo]) { 'dir' } else { 'file' }
      return $size
    }
    'copy' {
      Parents $tmp
      [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($tmp))
      Drop $tmp
      if (Item $old) {
        if (Item $dest) { Drop $old } else { Rename $old $dest }
      }
      $item = Item $src
      if (!$item -or (Link $item)) { throw 'it is gone or became a link' }
      [void][IO.Directory]::CreateDirectory($tmp)
      try { Copy-Tree $item (Join-Path $tmp 'data') } catch { Drop $tmp; throw }
      return @{ok=$true}
    }
    'swap' {
      Parents (Join-Path $tmp 'data')
      try { $size = Verify $src (Join-Path $tmp 'data') }
      catch { $why = Reason $_; Drop $tmp; return @{ok=$false; why='verify'; error=$why} }
      if (Item $dest) { Rename $dest $old }
      try { Rename $tmp $dest }
      catch { if (Item $old) { Rename $old $dest }; Drop $tmp; throw }
      $size.ok = $true
      return $size
    }
    'rollback' {
      Parents $dest
      Drop $dest
      if (Item $old) { Rename $old $dest }
      return @{ok=$true}
    }
    'restore' {
      Parents $tmp
      $data = Item $src
      if (!$data -or (Link $data)) { return @{ok=$false} }
      if ((Item $tmp) -and (!$old -or (Item $old))) { return @{ok=$false} }
      $parent = [IO.Path]::GetDirectoryName($tmp)
      $stage = [IO.Path]::Combine($parent, ('.agent-services-restore-' + [Guid]::NewGuid().ToString('N')))
      $staged = Join-Path $stage 'data'
      [void][IO.Directory]::CreateDirectory($stage)
      $aside = $false
      try {
        if (Item $tmp) {
          if (!$old -or (Item $old)) { return @{ok=$false} }
          Rename $tmp $old
          $aside = $true
        }
        Copy-Tree $data $staged
        Rename $staged $tmp
      } catch {
        if ($aside -and !(Item $tmp)) { Rename $old $tmp }
        throw
      } finally {
        try { Drop $stage } catch {}
      }
      return @{ok=$true; aside=$aside}
    }
    'remove' { Drop $src; return @{ok=$true} }
  }
}
while ($null -ne ($line = [Console]::ReadLine())) {
  $a = $line.Split([char]9)
  if ($a[0] -ceq '#op') { $env:AS_OP = $a[1]; $env:AS_MAX = $a[2]; $env:AS_LOCK_TOKEN = $a[3]; $checked.Clear(); continue }
  try { $answer = Run-Job $a[0] $a[1] $a[2] $a[3] }
  catch {
    $why = if ($_.Exception.Message -eq 'link') { 'link' } else { $env:AS_OP }
    $answer = @{ok=$false; why=$why; error=(Reason $_)}
  }
  [Console]::WriteLine((ConvertTo-Json -InputObject $answer -Compress))
}
`

const BACKUP_SH = String.raw`
umask 077
cd /
tab=$(printf '\t')
exists() { [ -e "$1" ] || [ -L "$1" ]; }
regular() { [ ! -L "$1" ] && { [ -d "$1" ] || [ -f "$1" ]; }; }
parents() (
  p="$1"
  case "$p" in /*) ;; *) return 1 ;; esac
  while [ "$p" != / ]; do
    p="${'${p%/*}'}"
    [ -n "$p" ] || break
    [ -L "$p" ] || continue
    case "$p" in
      /tmp|/var)
        if [ "$(uname -s)" = Darwin ]; then
          case "$(readlink "$p")" in "private$p"|"/private$p") continue ;; esac
        fi
        ;;
    esac
    return 1
  done
)
drop() { rm -rf "$1"; }
copy_tree() {
  regular "$1" || return 1
  if [ -f "$1" ]; then cp -p "$1" "$2"; return; fi
  [ -r "$1" ] && [ -x "$1" ] && mkdir "$2" || return 1
  for item in "$1"/* "$1"/.[!.]* "$1"/..?*; do
    regular "$item" || continue
    copy_tree "$item" "$2/${'${item##*/}'}" || return 1
  done
  touch -r "$1" "$2"
}
count_tree() {
  regular "$1" || return 1
  if [ -f "$1" ]; then
    size=$(wc -c < "$1") || return 1
    files=$((files + 1)); bytes=$((bytes + size))
    return
  fi
  [ -r "$1" ] && [ -x "$1" ] || return 1
  for item in "$1"/* "$1"/.[!.]* "$1"/..?*; do
    regular "$item" || continue
    count_tree "$item" || return 1
  done
}
verify_tree() {
  regular "$1" && regular "$2" || return 1
  if [ -f "$1" ]; then
    [ -f "$2" ] || return 1
    size=$(wc -c < "$1") && copied=$(wc -c < "$2") || return 1
    [ "$size" -eq "$copied" ] || return 1
    files=$((files + 1)); bytes=$((bytes + size))
    [ "$bytes" -le "$AS_MAX" ] && cmp -s "$1" "$2"
    return
  fi
  [ -d "$2" ] && [ -r "$1" ] && [ -x "$1" ] && [ -r "$2" ] && [ -x "$2" ] || return 1
  for item in "$1"/* "$1"/.[!.]* "$1"/..?*; do
    regular "$item" || continue
    verify_tree "$item" "$2/${'${item##*/}'}" || return 1
  done
  for item in "$2"/* "$2"/.[!.]* "$2"/..?*; do
    exists "$item" || continue
    regular "$item" && regular "$1/${'${item##*/}'}" || return 1
  done
}
lease() {
  [ ! -L "$1" ] || return 1
  if [ "$AS_OP" = measure ]; then
    mkdir -p "${'${1%/*}'}" || return 1
    if [ -n "$(find "$1" -type f -mmin +10 -print)" ]; then
      stale="$1.stale-$AS_LOCK_TOKEN"
      mv "$1" "$stale" && rm -f "$stale" || return 1
    fi
    (set -C; printf '%s' "$AS_LOCK_TOKEN" > "$1")
  elif [ -f "$1" ] && [ "$(cat "$1")" = "$AS_LOCK_TOKEN" ]; then
    rm -f "$1"
  fi
}
job() {
  parents "$1" || return 1
  if [ -n "$AS_LOCK_TOKEN" ]; then lease "$1"; return; fi
  case "$AS_OP" in
    index)
      [ ! -L "$1" ] && [ ! -d "$1" ] || return 1
      if (set -C; printf '' > "$2"); then
        if ! { printf '%s\n' "$3" > "$2" && mv -f "$2" "$1"; }; then rm -f "$2"; return 1; fi
      else return 1
      fi
      ;;
    measure)
      # Top-level operands contain no control characters. Escape JSON's backslash and quote for the measured path.
      escaped=$(printf '%s' "$1" | sed 's/[\\"]/\\&/g')
      if ! exists "$1"; then printf '{"path":"%s","exists":false}\n' "$escaped"; return; fi
      if ! regular "$1"; then
        printf '{"path":"%s","exists":true,"ok":false,"why":"link or special file"}\n' "$escaped"
        return
      fi
      kind=file; if [ -d "$1" ]; then kind=dir; fi
      files=0; bytes=0
      count_tree "$1" || return 1
      printf '{"path":"%s","exists":true,"kind":"%s","files":%s,"bytes":%s}\n' "$escaped" "$kind" "$files" "$bytes"
      ;;
    copy)
      parents "$2" && mkdir -p "${'${2%/*}'}" && drop "$2" || return 1
      if exists "$3"; then
        if exists "$4"; then drop "$3" || return 1; else mv "$3" "$4" || return 1; fi
      fi
      mkdir "$2" || return 1
      if ! copy_tree "$1" "$2/data"; then drop "$2"; return 1; fi
      ;;
    swap)
      parents "$2/data" || return 1
      files=0; bytes=0
      if ! verify_tree "$1" "$2/data"; then drop "$2"; printf '%s\n' '{"ok":false,"why":"verify"}'; return; fi
      if exists "$4"; then mv "$4" "$3" || return 1; fi
      if ! mv "$2" "$4"; then
        if exists "$3"; then mv "$3" "$4"; fi
        drop "$2"
        return 1
      fi
      printf '{"ok":true,"files":%s,"bytes":%s}\n' "$files" "$bytes"
      ;;
    rollback)
      parents "$4" && drop "$4" || return 1
      if exists "$3"; then mv "$3" "$4"; fi
      ;;
    restore)
      parents "$2" && regular "$1" || return 1
      parent="${'${2%/*}'}"
      [ -n "$parent" ] || parent=/
      mkdir -p "$parent" || return 1
      stage=$(mktemp -d "$parent/.agent-services-restore-XXXXXXXX") || return 1
      aside=false
      if exists "$2"; then
        if ! { [ -n "$3" ] && ! exists "$3" && mv "$2" "$3"; }; then drop "$stage"; return 1; fi
        aside=true
      fi
      if ! { copy_tree "$1" "$stage/data" && ! exists "$2" && mv "$stage/data" "$2"; }; then
        if [ "$aside" = true ] && ! exists "$2"; then mv "$3" "$2"; fi
        drop "$stage"
        return 1
      fi
      drop "$stage"
      printf '{"ok":true,"aside":%s}\n' "$aside"
      ;;
    remove) drop "$1" ;;
    *) return 1 ;;
  esac
}
while IFS="$tab" read -r src tmp old dest; do
  if [ "$src" = '#op' ]; then AS_OP=$tmp; AS_MAX=$old; AS_LOCK_TOKEN=$dest; continue; fi
  answer=$(job "$src" "$tmp" "$old" "$dest" 2>&1)
  failed=$?
  answer=$(printf '%s\n' "$answer" | tail -n 1)
  if [ "$failed" -ne 0 ]; then
    printf '{"ok":false,"why":"%s","error":"%s"}\n' "$AS_OP" "$(printf '%s' "$answer" | tr -d '\000-\037' | sed 's/[\\"]/\\&/g')"
  else case "$answer" in
    '{"'*) printf '%s\n' "$answer" ;;
    *) printf '%s\n' '{"ok":true}' ;;
  esac; fi
done
`

function helperArgv(windows: boolean): string[] {
  return windows ? ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', BACKUP_PS] : ['sh', '-c', BACKUP_SH]
}

const newChild = (): Child => ({ text: '', answered: false, off: false })

async function closeChild($: EngineInterface, child: Child): Promise<void> {
  const { token, asking } = child
  child.off = true
  child.token = undefined
  if (token === undefined) return
  if (!asking && idle === undefined) idle = token
  else try { await $.process.close({ token }) } catch {}
}

export async function warm($: EngineInterface): Promise<void> {
  const child = newChild()
  try {
    if (!drive((await engineDirs($)).home) || idle !== undefined) return
    child.token = (await $.process.open({ argv: helperArgv(true), cwd: $.plugin.root })).token
  } catch {}
  await closeChild($, child)
}

async function askChild($: EngineInterface, child: Child, windows: boolean, text: string, count: number, stop = Infinity): Promise<string[] | null> {
  if (child.off) return null
  let timer: ReturnType<typeof setTimeout> | undefined
  const held = child.token === undefined && idle !== undefined
  try {
    if (held) { child.token = idle; idle = undefined }
    if (child.token === undefined) {
      const { token } = await $.process.open({ argv: helperArgv(windows), cwd: $.plugin.root })
      child.token = token
      if (child.off) { await closeChild($, child); return null }
    }
    const token = child.token
    child.asking = true
    const end = Math.min(stop, Date.now() + 3 * HELPER_TIMEOUT_MS)
    for (let i = 0; i < text.length; i += 1_000_000) await $.process.send({ token, text: text.slice(i, i + 1_000_000) })
    while (child.text.split('\n').length <= count) {
      const read = $.process.read({ token })
      read.catch(() => undefined)
      const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), Math.min(HELPER_TIMEOUT_MS, end - Date.now())) })
      const piece: any = await Promise.race([read, late])
      clearTimeout(timer)
      if (piece === null) { child.answered = true; throw new Error('timeout') }
      if (piece.exit) throw new Error('exit')
      if (piece.stream === 'stdout') child.text += piece.text
    }
    const lines = child.text.split('\n')
    child.text = lines.slice(count).join('\n')
    child.answered = true
    child.asking = false
    return lines.slice(0, count)
  } catch {
    const { answered, off } = child
    child.asking = true
    await closeChild($, child)
    if (held && !answered && !off) {
      Object.assign(child, { off: false, text: '' })
      return askChild($, child, windows, text, count, stop)
    }
    return answered ? child.text.split('\n').slice(0, -1) : null
  } finally {
    clearTimeout(timer)
  }
}

async function helper($: EngineInterface, child: Child, home: string, op: 'measure' | 'copy' | 'swap' | 'rollback' | 'restore' | 'remove' | 'prepare' | 'index' | 'find',
  jobs: string[][], token = ''): Promise<JobResult[]> {
  if (!jobs.length) return []
  const over = () => child.late && op !== 'remove' && op !== 'rollback'
  if (over()) return jobs.map(() => ({}))
  try {
    const windows = !!drive(home) || jobs.some((job) => job.some(drive))
    const max = String(backupLimits().one)
    const stop = op === 'copy' ? child.copyEnd : undefined
    const stdin = `${jobs.map((job) => job.join('\t')).join('\n')}\n`
    let lines = await askChild($, child, windows, `#op\t${op}\t${max}\t${token}\n${stdin}`, jobs.length, stop)
    if (!lines && over()) return jobs.map(() => ({}))
    if (!lines) {
      const r: any = await $.process.run(helperArgv(windows), {
        cwd: $.plugin.root, env: { AS_OP: op, AS_MAX: max, AS_LOCK_TOKEN: token }, stdin,
        timeoutMs: Math.max(1, Math.min(HELPER_TIMEOUT_MS, (stop ?? Infinity) - Date.now())),
      })
      lines = String(r?.stdout ?? '').split(/\r?\n/).filter((line) => line.trim())
    }
    return jobs.map((_, i) => {
      try { return JSON.parse(lines[i] ?? '') ?? {} } catch { return {} }
    })
  } catch {
    return jobs.map(() => ({}))
  }
}

function indexPath(home: string): string {
  return joinPath(backupRoot(home, home), 'index.json')
}

function rootsFor(path: string, home: string): string[] {
  const volume = drive(path)
  return [backupRoot(home, home), ...(volume ? [`${volume}/.agent-services-backups`] : [])]
}

function entryKey(path: string): string {
  return sha256Hex(utf8(pathIdentity(path))).slice(0, 16)
}

function natural(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
}

class BackupIndexError extends Error {}

function indexError(error: unknown): string {
  return `${NOTE_PREFIX}: ${error instanceof BackupIndexError ? error.message : 'The backup store operation failed.'}`
}

async function readIndex($: EngineInterface, home: string, notes: string[]): Promise<Index> {
  const file = indexPath(home)
  const index: Index = { version: 1, entries: {} }
  let got: Obj
  try {
    if (!(await $.fs.exists(file))) return index
    got = JSON.parse(String(await $.fs.read(file)))
  } catch {
    throw new BackupIndexError('The backup index could not be read.')
  }
  if (got?.version !== 1 || !got.entries || typeof got.entries !== 'object' || Array.isArray(got.entries)) {
    throw new BackupIndexError('The backup index has an invalid format.')
  }
  let bad = 0
  for (const [key, raw] of Object.entries(got.entries)) {
    const row = raw as Entry | null
    const path = typeof row?.path === 'string' ? absolute(row.path, null, home, !!drive(home), false) : null
    const root = typeof row?.root === 'string' ? absolute(row.root, null, home, !!drive(home), false) : null
    if (!row || !path || path !== row.path || key !== entryKey(path) || !root ||
      ![backupRoot(path, home), backupRoot(home, home)].some((base) => pathIdentity(base) === pathIdentity(root)) ||
      rootsFor(path, home).some((root) => within(path, root) || within(root, path)) ||
      !natural(row.at) || !Number.isFinite(new Date(expiry(row)).getTime()) || !natural(row.files) || !natural(row.bytes) ||
      (row.kind !== 'file' && row.kind !== 'dir') || row.verified !== 'sha256' ||
      typeof row.permanent !== 'boolean' || typeof row.op !== 'string') {
      bad++
      continue
    }
    index.entries[key] = { ...row, root }
  }
  if (bad) notes.push(`${NOTE_PREFIX}: Skipped ${bad} invalid ${bad === 1 ? 'entry' : 'entries'} in the backup index.`)
  return index
}

async function writeIndex($: EngineInterface, child: Child, home: string, index: Index): Promise<void> {
  const path = indexPath(home)
  const nonce = sha256Hex(utf8(`${Date.now()}:${Math.random()}`)).slice(0, 16)
  const [result] = await helper($, child, home, 'index', [[path, `${path}.${nonce}.tmp`, JSON.stringify(index)]])
  if (result?.ok !== true) throw new BackupIndexError('The backup index could not be updated.')
}

function entryDirs(root: string, key: string): [tmp: string, old: string, dest: string] {
  const dest = joinPath(root, key)
  return [`${dest}.tmp`, `${dest}.old`, dest]
}

async function takeLease($: EngineInterface, child: Child, home: string): Promise<Lease | null> {
  const previous = pending
  let done!: () => void
  pending = new Promise<void>((resolve) => { done = resolve })
  await previous
  const path = joinPath(backupRoot(home, home), '.backup.lock')
  const token = sha256Hex(utf8(`${Date.now()}:${Math.random()}`))
  const [answer] = await helper($, child, home, 'measure', [[path]], token)
  if (answer?.ok === true) return { path, token, done }
  if (child.late) await helper($, child, home, 'remove', [[path]], token)
  done()
  return null
}

async function releaseLease($: EngineInterface, child: Child, home: string, lease: Lease): Promise<void> {
  try { await helper($, child, home, 'remove', [[lease.path]], lease.token) } finally { lease.done() }
}

async function gitText($: EngineInterface, dir: string, args: string[], literal = true, stdin?: string): Promise<string | null> {
  try {
    const r: any = await $.process.run(['git', '-C', dir, '--no-optional-locks', '-c', 'core.fsmonitor=false',
      '-c', 'core.hooksPath=/dev/null', '-c', 'core.quotePath=false', '-c', 'protocol.allow=never', ...args], {
      cwd: $.plugin.root,
      env: { GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_LITERAL_PATHSPECS: literal ? '1' : '0', LC_ALL: 'C' }, timeoutMs: 15_000, stdin,
    })
    return r?.exitCode === 0 && !r.isStdoutTruncated ? String(r.stdout ?? '') : null
  } catch {
    return null
  }
}

function cleanFlags(args: string[]): string[] {
  const flags: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--') return flags.concat(args.slice(i))
    if (/^--(?:interactive|quiet|dry-run)$/.test(arg)) continue
    const short = /^-([dfiqnxX]*)(e.*)?$/.exec(arg)
    if (!short) { flags.push(arg); continue }
    const keep = `${short[1]!.replace(/[iqn]/g, '')}${short[2] ?? ''}`
    if (keep) flags.push(`-${keep}`)
    if (short[2] === 'e' && args[i + 1] !== undefined) flags.push(args[++i]!)
  }
  return flags
}

function gitOperands(job: GitTarget): { paths: string[]; tree?: string; branch?: boolean } {
  const args = job.args
  const sep = args.indexOf('--')
  if (job.kind === 'checkout' || job.kind === 'switch') {
    const flags = sep < 0 ? args : args.slice(0, sep)
    const names: string[] = []
    let branch = job.kind === 'switch'
    for (let i = 0; i < flags.length; i++) {
      const word = flags[i]!
      if (/^-(?:b|B|c|C)$|^--(?:create|force-create|orphan|conflict)$/.test(word)) {
        if (word !== '--conflict') branch = true
        i++
      } else if (word === '-' || !word.startsWith('-')) names.push(word)
    }
    if (sep >= 0 && job.kind === 'checkout') return { paths: args.slice(sep + 1), tree: names.at(-1) }
    if (sep >= 0) names.push(...args.slice(sep + 1))
    if (branch) return { paths: [], tree: names.at(-1) ?? 'HEAD', branch }
    return { paths: names }
  }
  if (job.kind === 'reset') return { paths: [], tree: operands(sep < 0 ? args : args.slice(0, sep)).at(-1) }
  const paths: string[] = []
  const flags = sep < 0 ? args : args.slice(0, sep)
  let tree = flags.some((word) => /^(?:--staged|-[SW]*S[SW]*)$/.test(word)) ? 'HEAD' : undefined
  for (let i = 0; i < args.length; i++) {
    const word = args[i]!
    if (word === '--') return { paths: paths.concat(args.slice(i + 1)), tree }
    if (word.startsWith('--source=')) tree = word.slice(9)
    else if (word === '--source' || word === '-s') tree = args[++i]
    else if (!word.startsWith('-')) paths.push(word)
  }
  return { paths, tree }
}

type GitFile = { name: string; hash: string; mode: string; stage: string }

async function gitFiles($: EngineInterface, dir: string, paths: string[], literal: boolean): Promise<GitFile[] | null> {
  const text = await gitText($, dir, ['ls-files', '--stage', '--full-name', '-z', '--', ...paths], literal)
  if (text === null) return null
  const files: GitFile[] = []
  for (const item of text.split('\0').filter(Boolean)) {
    const match = /^(\d{6}) ([a-f0-9]+) ([0-3])\t([\s\S]+)$/.exec(item)
    if (!match) return null
    files.push({ mode: match[1]!, hash: match[2]!, stage: match[3]!, name: match[4]! })
  }
  return files
}

async function gitWorktreeChanges($: EngineInterface, root: string, files: GitFile[], includeMissing = false): Promise<string[]> {
  const changed: string[] = []
  const limit = backupLimits().one
  for (let i = 0; i < files.length; i += 128) {
    const batch = await Promise.all(files.slice(i, i + 128).map(async (file) => {
      if (file.mode === '160000') return null
      if (!absolute(file.name, root, '', !!drive(root), false)) { changed.push(file.name); return null }
      const path = joinPath(root, file.name)
      let stat: any
      try { stat = await $.fs.stat(path) } catch {
        if (includeMissing || await $.fs.exists(path)) changed.push(file.name)
        return null
      }
      if (file.stage !== '0' || !file.mode.startsWith('100') || stat?.kind !== 'file' || Number(stat.size) > limit) {
        changed.push(file.name)
        return null
      }
      return { ...file, path }
    }))
    const regular = batch.filter((file) => file !== null)
    if (!regular.length) continue
    const hashes = await gitText($, root, ['hash-object', '--no-filters', '--stdin-paths'], true, `${regular.map((file) => file.path).join('\n')}\n`)
    const lines = hashes?.trimEnd().split(/\r?\n/)
    for (const [at, file] of regular.entries()) if (lines?.[at] !== file.hash) changed.push(file.name)
  }
  return changed
}

async function gitTree($: EngineInterface, dir: string, ref: string): Promise<string | undefined> {
  const branch = ref === '-' ? '@{-1}' : ref
  const oid = (await gitText($, dir, ['rev-parse', '--verify', '--end-of-options', `${branch}^{tree}`]))?.trim()
  return oid && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid) ? oid : undefined
}

function cachedDiff(paths: string[], ref?: string): string[] {
  return ['diff', '--cached', '--name-only', '-z', '--no-relative', '--no-renames', '--no-ext-diff', '--no-textconv',
    ...(ref ? [ref] : []), '--', ...paths]
}

async function gitBlockingParent($: EngineInterface, path: string, root: string): Promise<string | null> {
  for (let at = path.lastIndexOf('/'); at > root.length; at = path.lastIndexOf('/', at - 1)) {
    const parent = path.slice(0, at)
    try {
      const stat = await $.fs.stat(parent)
      return stat.kind === 'dir' || stat.kind === 'directory' ? null : parent
    } catch {}
  }
  return null
}

async function gitTargets($: EngineInterface, home: string, plan: Plan): Promise<Target[]> {
  const targets: Target[] = []
  for (const job of plan.git) {
    const windows = !!drive(job.dir)
    const missing = `git ${job.kind} in ${job.dir}`
    let root = job.dir
    let paths: string[]
    const replacements = new Set<string>()
    if (job.kind === 'clean') {
      const text = await gitText($, job.dir, ['clean', '-n', ...cleanFlags(job.args)], false)
      if (text === null) { plan.unresolved.push(missing); continue }
      paths = text.split(/\r?\n/).filter((line) => line.startsWith('Would remove ')).map((line) => line.slice(13))
    } else {
      const top = await gitText($, job.dir, ['rev-parse', '--show-toplevel'])
      const repo = top === null ? null : absolute(top.replace(/\r?\n$/, ''), null, home, windows, false)
      if (!repo) { plan.unresolved.push(missing); continue }
      root = repo
      const selected = gitOperands(job)
      const sep = job.args.indexOf('--')
      const force = gitForce(sep < 0 ? job.args : job.args.slice(0, sep))
      let ref = selected.tree ? await gitTree($, job.dir, selected.tree) : undefined
      if (job.kind === 'checkout' && sep < 0 && !selected.branch) {
        const first = selected.paths[0]
        if (first) {
          ref = await gitTree($, job.dir, first)
          if (ref) {
            selected.paths.shift()
            if (!force && !selected.paths.length) continue
          }
        }
      }
      if ((selected.tree && !ref) || (job.kind === 'restore' && !selected.paths.length)) {
        plan.unresolved.push(missing)
        continue
      }
      const queryDir = selected.paths.length ? job.dir : root
      const files = await gitFiles($, queryDir, selected.paths, false)
      if (!files) { plan.unresolved.push(missing); continue }
      paths = await gitWorktreeChanges($, root, files)
      if (ref || job.kind === 'reset' || (force && selected.paths.length === 0)) {
        const other = await gitText($, queryDir, cachedDiff(selected.paths, ref), false)
        if (other === null) plan.unresolved.push(missing)
        else {
          for (const name of other.split('\0').filter(Boolean)) replacements.add(name)
          paths.push(...replacements)
        }
      } else if (!files.length && selected.paths.length) {
        plan.unresolved.push(missing)
      }
    }
    for (const name of paths) {
      let word = name
      if (job.kind === 'clean' && word.startsWith('"')) {
        try { word = JSON.parse(word) } catch { plan.unresolved.push(name); continue }
      }
      const path = absolute(word, root, home, windows, false)
      if (path) {
        const parent = replacements.has(name) ? await gitBlockingParent($, path, root) : null
        targets.push({ path: parent ?? path, op: job.kind })
      }
      else plan.unresolved.push(name)
    }
  }
  return targets
}

function windowsFindArgs(job: FindTarget, home: string): string[][] | null {
  const firstTest = job.args.findIndex((arg) => /^[-!(]/.test(arg))
  if (job.args.at(-1) !== '-print0') return null
  const roots = job.args.slice(0, firstTest)
  const query = { min: 0, max: Number.MAX_SAFE_INTEGER, type: '', names: [] as { pattern: string; ignoreCase: boolean }[], empty: false }
  for (let i = firstTest; i < job.args.length - 1; i++) {
    const flag = job.args[i]!
    if (flag === '-name' || flag === '-iname') query.names.push({ pattern: job.args[++i]!, ignoreCase: flag === '-iname' })
    else if (flag === '-mindepth' || flag === '-maxdepth') {
      const value = Number(job.args[++i])
      if (!natural(value)) return null
      query[flag === '-mindepth' ? 'min' : 'max'] = value
    } else if (flag === '-type' && !query.type && /^[fd]$/.test(job.args[i + 1] ?? '')) query.type = job.args[++i]!
    else if (flag === '-empty') query.empty = true
    else if (!/^-(?:depth|true|a|and)$/.test(flag)) return null
  }
  const rootsAbsolute = roots.map((root) => absolute(root, job.dir, home, true, false))
  if (rootsAbsolute.some((root) => !root)) return null
  return rootsAbsolute.map((root) => [root!, JSON.stringify(query)])
}

async function findTargets($: EngineInterface, child: Child, home: string, plan: Plan): Promise<Target[]> {
  const targets: Target[] = []
  for (const job of plan.find ?? []) {
    const { dir, args } = job
    try {
      const windowsJobs = drive(dir) ? windowsFindArgs(job, home) : null
      let names: string[]
      if (windowsJobs) {
        const results = await helper($, child, home, 'find', windowsJobs)
        if (results.some((result) => !result.ok)) plan.unresolved.push(`find -delete in ${dir}`)
        names = results.flatMap((answer) => answer.paths ?? [])
      } else {
        const result = await $.process.run(['sh', '-c', 'cd -- "$1" && shift && exec find "$@"', 'find', dir, ...args],
          { cwd: $.plugin.root, env: { LC_ALL: 'C' }, timeoutMs: 15_000 })
        if (result.exitCode !== 0 || result.isStdoutTruncated) plan.unresolved.push(`find -delete in ${dir}`)
        if (result.isStdoutTruncated) continue
        names = String(result.stdout ?? '').split('\0').filter(Boolean)
      }
      for (const word of names) {
        const path = absolute(word, dir, home, !!drive(dir), false)
        if (path) targets.push({ path, op: 'find' })
        else plan.unresolved.push(word)
      }
    } catch { plan.unresolved.push(`find -delete in ${dir}`) }
  }
  return targets
}

function segmentRx(segment: string, ignoreCase: boolean): RegExp | null {
  let source = ''
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i]!
    if (c === MARKS[0]) source += '.*'
    else if (c === MARKS[1]) source += '.'
    else if (c === MARKS[2]) {
      const set = /^([!^]?)(\]?[^\]]*)\]/.exec(segment.slice(i + 1))
      if (!set) { source += '\\['; continue }
      if (/[\ue020-\ue022]/.test(set[2]!)) return null
      source += `[${set[1] ? '^' : ''}${set[2]!.replace(/[\\\]^]/g, '\\$&')}]`
      i += set[0].length
    } else source += c.replace(/[.+^${}()|\\\]*?[]/g, '\\$&')
  }
  try { return new RegExp(`^${source}$`, ignoreCase ? 'is' : 's') } catch { return null }
}

async function globTargets($: EngineInterface, plan: Plan): Promise<Target[]> {
  const targets: Target[] = []
  for (const glob of plan.globs ?? []) {
    const [root, ...segments] = glob.path.split('/')
    let found = [root!]
    let known = true
    for (const [at, segment] of segments.entries()) {
      if (!/[\ue020-\ue022]/.test(segment)) { found = found.map((dir) => `${dir}/${segment}`); continue }
      const rx = segmentRx(segment, !!drive(glob.path))
      const next: string[] = []
      if (!rx) known = false
      for (const dir of rx ? found : []) {
        let entries: any[] = []
        try { entries = await $.fs.list(dir.includes('/') ? dir : `${dir}/`) } catch {
          if (await Promise.resolve($.fs.exists(dir)).catch(() => true)) known = false
        }
        for (const entry of entries) {
          if (!rx!.test(entry.name) || (!glob.dots && entry.name.startsWith('.') && !segment.startsWith('.'))) continue
          if (at === segments.length - 1 || entry.kind !== 'file') next.push(`${dir}/${entry.name}`)
        }
      }
      found = next
      if (found.length > EXPAND_MAX) known = false
      if (!known) break
    }
    if (known) targets.push(...found.map((path) => ({ path, op: glob.op })))
    else {
      plan.unresolved.push(glob.word)
      if (glob.op === 'rm') (plan.held ??= []).push(glob.word)
    }
  }
  return targets
}

async function existing($: EngineInterface, targets: Target[]): Promise<Target[]> {
  const there = await Promise.all(targets.map(async ({ path }) => {
    try { return (await $.fs.exists(path)) !== false } catch { return true }
  }))
  return targets.filter((_, i) => there[i])
}

async function recoverable($: EngineInterface, targets: readonly Measured[]): Promise<Set<Measured>> {
  const roots = new Map<string, Map<string, Measured>>()
  const folders = new Map<string, Measured[]>()
  for (const target of targets) {
    if (/^(?:clean|checkout|restore|reset|switch|served)$/.test(target.op)) continue
    if (target.kind === 'dir' && await $.fs.exists(joinPath(target.path, '.git'))) continue
    const parent = target.path.slice(0, target.path.lastIndexOf('/') + 1)
    folders.set(parent, [...folders.get(parent) ?? [], target])
  }
  const list = [...folders]
  for (let i = 0; i < list.length; i += 8) {
    await Promise.all(list.slice(i, i + 8).map(async ([dir, inside]) => {
      const [top, prefix] = (await gitText($, dir, ['rev-parse', '--show-toplevel', '--show-prefix']))?.split(/\r?\n/) ?? []
      const root = top && absolute(top, null, '', !!drive(dir), false)
      if (!root) return
      const names = roots.get(root) ?? new Map<string, Measured>()
      roots.set(root, names)
      for (const target of inside) names.set(prefix + target.path.slice(dir.length), target)
    }))
  }
  const safe = new Set<Measured>()
  for (const [root, names] of roots) {
    const all = [...names.keys()]
    for (let i = 0; i < all.length; i += 60) {
      const batch = all.slice(i, i + 60)
      const [tracked, staged] = await Promise.all([gitFiles($, root, batch, true), gitText($, root, cachedDiff(batch))])
      if (!tracked?.length || staged === null) continue
      const changed = new Set([...staged.split('\0'), ...await gitWorktreeChanges($, root, tracked, true)])
      for (const name of batch) {
        const target = names.get(name)!
        const under = (file: string) => file === name || file.startsWith(`${name}/`)
        if (tracked.filter((file) => under(file.name)).length === target.files && target.files && ![...changed].some(under)) safe.add(target)
      }
    }
  }
  return safe
}

async function resolveMoves($: EngineInterface, targets: Target[]): Promise<Target[]> {
  const selected: Target[] = []
  for (const t of targets) {
    if (!t.into) { selected.push(t); continue }
    let dir = false
    try {
      const st: any = await $.fs.stat(t.path)
      if (st?.kind === undefined) { await $.fs.list(t.path); dir = true }
      else dir = st.kind === 'dir' || st.kind === 'directory'
    } catch {}
    for (const path of dir ? t.into : [t.path]) selected.push({ path, op: t.op })
  }
  return separateTargets(selected)
}

function expiry(row: Entry): number {
  return row.at + backupLimits().days * 86_400_000
}

function forgetDryRuns(key: string): void {
  for (const remembered of dryRuns.keys()) if (remembered.endsWith(`\n${key}`)) dryRuns.delete(remembered)
}

async function removeEntries($: EngineInterface, child: Child, home: string, index: Index, keys: string[]): Promise<number> {
  const records = keys.map((key) => ({ key, dirs: entryDirs(index.entries[key]!.root, key) }))
  const removed = await helper($, child, home, 'remove', records.flatMap(({ dirs }) => dirs.map((path) => [path])))
  let count = 0
  for (let i = 0; i < records.length; i++) {
    if (!removed.slice(i * 3, i * 3 + 3).every((answer) => answer.ok === true)) continue
    const key = records[i]!.key
    delete index.entries[key]
    forgetDryRuns(key)
    count++
  }
  if (count) await writeIndex($, child, home, index)
  return count
}

async function purgeIndex($: EngineInterface, child: Child, home: string, index: Index, now: number): Promise<void> {
  const expired = Object.entries(index.entries).filter(([, row]) => !row.permanent && now >= expiry(row)).map(([key]) => key)
  if (expired.length) await removeEntries($, child, home, index, expired)
}

export async function backupPurge($: EngineInterface): Promise<string[]> {
  const notes: string[] = []
  const child = newChild()
  try {
    const { home: rawHome } = await engineDirs($)
    const home = absolute(rawHome, null, '', !!drive(rawHome), false)
    if (!home || !(await $.fs.exists(indexPath(home)))) return notes
    const lease = await takeLease($, child, home)
    if (!lease) return notes
    try {
      await purgeIndex($, child, home, await readIndex($, home, notes), Number(await $.clock.now()))
    } finally {
      await releaseLease($, child, home, lease)
    }
  } catch (error) { notes.push(indexError(error)) }
  finally { await closeChild($, child) }
  return notes
}

function displaySize(bytes: number): string {
  if (bytes < 1024) return `${bytes} ${bytes === 1 ? 'byte' : 'bytes'}`
  const unit = Math.min(4, Math.floor(Math.log(bytes) / Math.log(1024)))
  return `${(bytes / 1024 ** unit).toFixed(2).replace(/\.?0+$/, '')} ${['bytes', 'KB', 'MB', 'GB', 'TB'][unit]}`
}

function listed(items: readonly string[], max = 5): string {
  const shown = items.slice(0, max).map((item) => (item.length > 300 ? `${item.slice(0, 300)}...` : item)).join(', ')
  return items.length > max ? `${shown} and ${items.length - max} more` : shown
}

function because(what: string, answer: JobResult | undefined): string {
  const why = answer?.error || (answer?.ok === undefined ? 'the copy program gave no answer' : '')
  return why ? `${what}: ${why.slice(0, 300).replace(/\.$/, '')}` : what
}

function failureNotes(failed: readonly Failed[]): string[] {
  const reasons = unique(failed.map((f) => f.why))
  const note = (why: string, those: readonly Failed[]) => `${NOTE_PREFIX}: no backup was made for ${listed(those.map((f) => f.path))}: ${why}.`
  const rest = failed.filter((f) => reasons.indexOf(f.why) > 4)
  return [...reasons.slice(0, rest.length ? 4 : 5).map((why) => note(why, failed.filter((f) => f.why === why))),
    ...(rest.length ? [note(`${reasons[4]}, and other reasons`, failed.filter((f) => reasons.indexOf(f.why) > 3))] : [])]
}

async function secretFiles($: EngineInterface, data: string, target: Measured): Promise<string[]> {
  const looksSecret = (name: string) => /^(?:\.env|id_|credentials)|\.(?:pem|key)$|secret/i.test(name)
  if (target.kind === 'file') return looksSecret(target.path.split('/').at(-1)!) ? [target.path] : []
  const secrets: string[] = []
  const folders = ['']
  while (folders.length) {
    const folder = folders.pop()!
    const dir = folder ? joinPath(data, folder) : data
    for (const item of await $.fs.list(dir)) {
      const relative = folder ? `${folder}/${item.name}` : item.name
      if (item.kind === 'dir') folders.push(relative)
      else if (item.kind === 'file' && looksSecret(item.name)) secrets.push(`${target.path}/${relative}`)
    }
  }
  return secrets
}

async function saveBackups($: EngineInterface, child: Child, home: string, targets: Measured[], notes: string[], failed: Failed[]): Promise<void> {
  const now = Number(await $.clock.now())
  const index = await readIndex($, home, notes)
  await purgeIndex($, child, home, index, now)
  const local = backupRoot(home, home)
  const preferred = [...new Set(targets.map((target) => backupRoot(target.path, home)))].filter((root) => root !== local)
  const checked = await helper($, child, home, 'prepare', preferred.map((root) => [root]))
  const privateRoots = new Set(preferred.filter((_, i) => checked[i]?.ok === true))
  const inGit = recoverable($, targets).catch(() => new Set<Measured>())
  const jobs = targets.map((target) => {
    const preferred = backupRoot(target.path, home)
    const root = privateRoots.has(preferred) ? preferred : local
    const key = entryKey(target.path)
    return { target, key, root, priorRoot: index.entries[key]?.root, args: [target.path, ...entryDirs(root, key)] }
  })
  const copied = await helper($, child, home, 'copy', jobs.map((job) => job.args))
  const cut = (answer: JobResult | undefined) => answer?.ok === undefined && Date.now() >= (child.copyEnd ?? Infinity) - 100
  const unfinished = jobs.filter((_, i) => cut(copied[i]))
  const ready = jobs.filter((job, i) => {
    if (copied[i]?.ok === true) return true
    if (unfinished.includes(job)) return false
    failed.push({ path: job.target.path, why: because('copy failed', copied[i]) })
    return false
  })
  const swapped = await helper($, child, home, 'swap', ready.map((job) => job.args))
  let timer: ReturnType<typeof setTimeout> | undefined
  const tooLate = new Promise<Set<Measured>>((done) => { timer = setTimeout(() => done(new Set()), Math.max(0, child.copyEnd! - Date.now())) })
  const expires = await Promise.race([inGit, tooLate])
  clearTimeout(timer)
  const written: typeof jobs = []
  const swapCut: typeof jobs = []
  let bytes = 0
  for (let i = 0; i < ready.length; i++) {
    const job = ready[i]!
    const { target, root, key } = job
    const got = swapped[i]
    if (cut(got)) { swapCut.push(job); continue }
    if (got?.ok !== true || !natural(got.bytes) || !natural(got.files)) {
      failed.push({ path: target.path, why: because(got?.why === 'verify' ? 'verify failed' : 'swap failed', got) })
      continue
    }
    index.entries[key] = { path: target.path, root, at: now, kind: target.kind, bytes: got.bytes,
      files: got.files, verified: 'sha256', permanent: !expires.has(target), op: target.op }
    written.push(job)
    bytes += got.bytes
  }
  if (unfinished.length) await helper($, child, home, 'remove', unfinished.map(({ args }) => [args[1]!]))
  if (swapCut.length) await dropUnfinished($, child, home, swapCut)
  child.unfinished = [...unfinished, ...swapCut].map(({ target }) => target)
  const count = written.length
  if (!count) return
  const named = count <= 2 ? `: ${listed(written.map((job) => job.target.path))}` : ''
  const copiedNote = `${NOTE_PREFIX}: backed up ${count} path${count === 1 ? '' : 's'} before this command (${displaySize(bytes)})${named}; the undo tool with backup "list" shows them.`
  try {
    await (child.indexing = writeIndex($, child, home, index))
    child.saved = copiedNote
  } catch (error) {
    const rolledBack = await helper($, child, home, 'rollback', written.map((job) => job.args))
    const stuck = written.filter((_, i) => rolledBack[i]?.ok !== true).map((job) => job.target.path)
    if (stuck.length) notes.push(`${NOTE_PREFIX}: Could not roll back the backup for ${listed(stuck)} after the index update failed.`)
    throw error
  }
  const oldPaths = written.map(({ args }) => args[2]!)
  const present = await Promise.all(oldPaths.map((path) => $.fs.exists(path))).catch(() => oldPaths.map(() => true))
  const previous = oldPaths.filter((_, i) => present[i])
  const removed = await helper($, child, home, 'remove', previous.map((path) => [path]))
  const left = previous.filter((_, i) => !removed[i]?.ok)
  if (left.length) notes.push(`${NOTE_PREFIX}: Could not remove the previous backup at ${listed(left)}.`)
  notes.unshift(copiedNote)
  const stale: string[] = []
  const secret: { key: string; names: string[] }[] = []
  const unchecked: string[] = []
  for (const { target, root, key, priorRoot, args } of written) {
    forgetDryRuns(key)
    if (priorRoot && pathIdentity(priorRoot) !== pathIdentity(root)) {
      const removed = pathIdentity(priorRoot) === pathIdentity(local) || privateRoots.has(priorRoot)
        ? await helper($, child, home, 'remove', entryDirs(priorRoot, key).map((path) => [path])) : []
      if (!removed.length || removed.some((result) => !result.ok)) {
        stale.push(`${target.path} could not be removed from ${priorRoot}`)
      }
    }
    if (expires.has(target)) continue
    try {
      const names = await secretFiles($, joinPath(args[3]!, 'data'), target)
      if (names.length) secret.push({ key, names })
    } catch { unchecked.push(target.path) }
  }
  if (stale.length) notes.push(`${NOTE_PREFIX}: The previous copy of ${listed(stale)}.`)
  for (const { key, names } of secret.slice(0, 5)) {
    notes.push(`${NOTE_PREFIX}: ${SUGGESTION_PREFIX}: Tell the user a permanent backup kept ${listed(names.map((name) => JSON.stringify(name)), 20)}. ` +
      `To delete the copy, call the undo tool with backup "remove ${key}".`)
  }
  if (secret.length > 5) notes.push(`${NOTE_PREFIX}: ${secret.length - 5} more permanent backups kept files with secret-like names; the undo tool with backup "list" shows them.`)
  if (unchecked.length) notes.push(`${NOTE_PREFIX}: The permanent backup of ${listed(unchecked)} could not be checked for secret-like file names.`)
  const rows = Object.values(index.entries)
  const total = rows.reduce((n, row) => n + row.bytes, 0)
  if (total > backupLimits().total) {
    const biggest = rows.sort((a, b) => b.bytes - a.bytes).slice(0, 3).map((row) => `${row.path} (${displaySize(row.bytes)})`)
    notes.push(`${NOTE_PREFIX}: ${SUGGESTION_PREFIX}: the backups now take ${displaySize(total)} (more than ${displaySize(backupLimits().total)}). ` +
      `Tell the user the total and the biggest entries: ${biggest.join(', ')}; they can delete old ones with the undo tool ` +
      '(backup "remove <id>").')
  }
}

async function placesOf($: EngineInterface): Promise<Places> {
  const text = async (read: () => Promise<unknown>) => { try { return String((await read()) ?? '') } catch { return '' } }
  const tmp = await text(async () => $.env.get('TEMP'))
  return { tmp: drive(tmp) ? normpath(normPath(tmp)) : '', tmpdir: await text(async () => $.env.get('TMPDIR')) }
}

async function beforeBackup($: EngineInterface, child: Child, e: Obj): Promise<Report> {
  const notes: string[] = []
  const failed: Failed[] = []
  const report = (): Report => ({ notes: [...notes, ...failureNotes(failed)] })
  const { home: rawHome } = await engineDirs($)
  const cwd = String(await $.session.cwd())
  const windows = !!(drive(rawHome) || drive(cwd))
  const home = absolute(rawHome, null, '', windows, false)
  if (!home) return { notes }
  const command = String(e.command ?? '')
  const tool = String(e.tool ?? '')
  const key = JSON.stringify([e.agentId ?? '', tool, cwd, command])
  const now = Number(await $.clock.now())
  for (const [key, { until }] of refused) if (now >= until) refused.delete(key)
  const retried = refused.get(key)
  child.key = key
  const limit = backupLimits()
  const plan = backupPlan(tool, command, cwd, home, windows, limit.patterns, await placesOf($))
  const git = await gitTargets($, home, plan)
  const find = await findTargets($, child, home, plan)
  const globs = await globTargets($, plan)
  const selected = await existing($, await resolveMoves($, [...plan.targets, ...git, ...find, ...globs]))
  const sealed = selected.length ? absolute(`${await dataDir($)}/sealed`, null, '', windows, false) : null
  const paths = selected.filter(({ path, op }) => {
    if (sealedDeny({ path }) || (sealed && (within(path, sealed) || within(sealed, path)))) {
      failed.push({ path, why: 'protected key files are never copied' })
      if (REMOVES.test(op)) (plan.held ??= []).push(path)
      return false
    }
    const roots = rootsFor(path, home)
    if (roots.some((root) => within(path, root))) return false
    if (retried?.late.includes(path)) {
      failed.push({ path, why: 'its copy was not finished in time, and the command was sent again' })
      return false
    }
    if (!roots.some((root) => within(root, path))) return true
    failed.push({ path, why: 'the target contains a backup folder' })
    return false
  })
  child.waiting = paths
  const results = await helper($, child, home, 'measure', paths.map(({ path }) => [path]))
  const measured: Measured[] = []
  for (let i = 0; i < paths.length; i++) {
    const t = paths[i]!
    const size = results[i]
    if (size?.exists === false) continue
    if (!size || (size.kind !== 'file' && size.kind !== 'dir') || !natural(size.bytes) || !natural(size.files)) {
      failed.push({ path: t.path, why: size?.why?.startsWith('link') ? 'a link or special file was skipped' : because('measure failed', size) })
      continue
    }
    measured.push({ ...t, kind: size.kind, files: size.files, bytes: size.bytes })
  }
  const held = unique(plan.held ?? [])
  const rest = unique(plan.unresolved).filter((word) => !held.includes(word))
  if (rest.length) notes.push(`${NOTE_PREFIX}: no backup was made for ${listed(rest)} (the plugin could not resolve these paths).`)
  const over = measured.filter((t) => t.bytes > limit.one)
  if (held.length && !retried) {
    refuseOnce(key, now)
    const words = [...held.map((word) => word.slice(0, 200)), ...over.map((t) => `${t.path} (${displaySize(t.bytes)}, more than one backup takes)`)]
    return { notes: [], deny: `${NOTE_PREFIX}: ${SUGGESTION_PREFIX}: this command deletes ${listed(words)}, which the plugin could not ` +
      'resolve or back up, so the command did not run. Write the paths out, or give the variable a literal value in the same command, and they ' +
      'are backed up first. Sending the same command again unchanged within ten minutes runs it without a backup for those paths.' }
  }
  if (!measured.length) return report()
  if (over.length && !retried) {
    refuseOnce(key, now)
    const sizes = listed(over.map((t) => `${t.path} (${displaySize(t.bytes)})`))
    return { notes: [], deny: `${NOTE_PREFIX}: ${SUGGESTION_PREFIX}: this command would delete or overwrite ${sizes}, ` +
      `more than the ${displaySize(limit.one)} one backup takes, so no backup was made and the command did not run. Tell the user the size and ` +
      'the paths before going on. Sending the same command again unchanged within ten minutes runs it without a backup for those paths.' }
  }
  const eligible = measured.filter((t) => t.bytes <= limit.one)
  child.waiting = eligible
  if (!eligible.length) return report()
  const lease = await takeLease($, child, home)
  if (!lease) {
    child.waiting = []
    failed.push(...eligible.map((t) => ({ path: t.path, why: 'the backup store is busy or unavailable' })))
    return report()
  }
  try { await saveBackups($, child, home, eligible, notes, failed) } catch (error) { notes.push(indexError(error)) }
  finally { await releaseLease($, child, home, lease) }
  if (!child.unfinished?.length || child.late) return report()
  const late = await lateReport($, child, child.unfinished)
  notes.push(...late.notes)
  return late.deny ? late : report()
}

function refuseOnce(key: string, now: number, late: string[] = []): void {
  refused.set(key, { until: now + 10 * 60_000, late: [...refused.get(key)?.late ?? [], ...late] })
}

async function lateReport($: EngineInterface, child: Child, left: readonly Waiting[]): Promise<Report> {
  const seconds = Math.round(limits.wait / 1000)
  const sized: Waiting[] = await Promise.all(left.map(async (t) => {
    if (t.files !== undefined) return t
    const s: any = await Promise.resolve().then(() => $.fs.stat(t.path)).catch(() => null)
    return { ...t, kind: s?.kind, bytes: s?.kind === 'file' ? s.size : undefined }
  }))
  const slow = sized.filter((t) => (t.bytes ?? 0) > SMALL || (REMOVES.test(t.op) && (t.files !== undefined || t.kind === 'dir')))
  if (!slow.length) {
    const why = `the copy was not finished after ${seconds} seconds, so the command ran without one`
    return { notes: failureNotes(left.map(({ path }) => ({ path, why }))) }
  }
  refuseOnce(child.key!, Number(await $.clock.now()), slow.map(({ path }) => path))
  const sizes = listed(slow.map((t) => t.bytes === undefined ? t.path : `${t.path} (${displaySize(t.bytes)})`))
  return { notes: [], deny: `${NOTE_PREFIX}: ${SUGGESTION_PREFIX}: this command would delete or overwrite ${sizes}, and the copy was ` +
    `not finished after ${seconds} seconds, as long as a call can wait, so no backup was made and the command did not run. Tell the user ` +
    'the paths before going on. Sending the same command again unchanged within ten minutes runs it at once, without a backup for those paths.' }
}

async function dropUnfinished($: EngineInterface, child: Child, home: string, jobs: { args: string[]; root: string; priorRoot?: string }[]): Promise<void> {
  const there = async (path: string) => { try { return !!(await $.fs.exists(path)) } catch { return true } }
  const swapped: string[][] = []
  for (const { args, root, priorRoot } of jobs) if (await there(args[2]!) || (priorRoot !== root && !(await there(args[1]!)))) swapped.push(args)
  await helper($, child, home, 'rollback', swapped)
  await helper($, child, home, 'remove', jobs.map(({ args }) => [args[1]!]))
}

export async function backupCall($: EngineInterface, e: Obj, next: (e: Obj) => Promise<any>): Promise<any> {
  if (sealedDeny(e)) return next(e)
  let report: Report | undefined
  const child = newChild()
  child.copyEnd = Date.now() + COPY_SHARE * limits.wait
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<Report>((resolve) => { timer = setTimeout(async () => {
    if (child.indexing) await Promise.race([child.indexing.catch(() => undefined), new Promise((done) => setTimeout(done, 1000))])
    child.late = true
    const left = child.saved ? child.unfinished ?? [] : child.waiting ?? [{ path: 'what this command deletes or overwrites', op: '' }]
    const report = await lateReport($, child, left).catch((): Report => ({ notes: [] }))
    resolve(child.saved ? { ...report, notes: [child.saved, ...report.notes] } : report)
  }, limits.wait) })
  try { report = await Promise.race([beforeBackup($, child, e), late]) } catch {} finally { clearTimeout(timer); await closeChild($, child) }
  if (report?.deny) return { deny: report.deny }
  const ran = await next(e)
  if (!report?.notes.length || !ran || ran.deny !== undefined) return ran
  return { ...ran, context: [...(Array.isArray(ran.context) ? ran.context : []), ...report.notes] }
}

export function installBackup(on: any): void {
  on('tool.call', { tool: ['Bash', 'PowerShell'] }, async ($: EngineInterface, e: Obj, next: any) => backupCall($, e, (x) => {
    if (++shellCalls === 2) void warm($)
    return next(x)
  }))
    .catch(($: EngineInterface, e: Obj, next: any) => next(e))
}

function describeEntry(key: string, entry: Entry): string {
  return `${key}  ${entry.path}  ${new Date(entry.at).toISOString()}  ${displaySize(entry.bytes)}  ` +
    `${entry.files} ${entry.files === 1 ? 'file' : 'files'}  ` +
    (entry.permanent ? 'permanent' : `expires ${new Date(expiry(entry)).toISOString()}`)
}

async function applyUndo($: EngineInterface, child: Child, home: string, e: Obj, key: string, remove: boolean, notes: string[]): Promise<{ result: string }> {
  const index = await readIndex($, home, notes)
  const row = index.entries[key]
  if (!row) return { result: `No backup found for ${key}.` }
  if (remove) {
    const removed = await removeEntries($, child, home, index, [key])
    return { result: removed ? `Removed backup ${key} for ${row.path}.` : `Could not remove backup ${key} for ${row.path}.` }
  }
  const id = `${String(await $.session.id())}\n${key}`
  const seal = JSON.stringify(row)
  const exists = await $.fs.exists(row.path)
  if (e.apply !== true) {
    dryRuns.set(id, seal)
    return { result: `${describeEntry(key, row)}\n` + (exists
      ? 'The path already exists. Applying with overwrite true moves the current path aside and restores the backup.'
      : 'The path does not exist. Applying restores it from this backup.') }
  }
  if (dryRuns.get(id) !== seal) return { result: `Run a dry run for backup ${key} before applying it in this session.` }
  if (exists && e.overwrite !== true) return { result: `${row.path} already exists. Apply with overwrite true to move it aside and restore the backup.` }
  const [, old, dest] = entryDirs(row.root, key)
  const data = (await $.fs.exists(joinPath(dest, 'data'))) ? joinPath(dest, 'data') : joinPath(old, 'data')
  const at = new Date(Number(await $.clock.now())).toISOString().slice(0, 19).replace(/\D/g, '')
  const aside = e.overwrite === true ? `${row.path}.before-restore-${at}` : ''
  const [answer] = await helper($, child, home, 'restore', [[data, row.path, aside]])
  if (answer?.ok !== true) return { result: `Could not restore backup ${key} to ${row.path}.` }
  return { result: `Restored ${row.path} from backup ${key}.` + (!answer.aside ? ''
    : row.op === 'mv' ? ` The command had moved another file or folder onto this path. That one is now at ${aside}, no longer at its old name: move it back from there.`
    : ` The previous path was kept at ${aside}.`) }
}

export async function backupUndo($: EngineInterface, e: Obj): Promise<{ result: string }> {
  const notes: string[] = []
  const child = newChild()
  const report = (answer: string) => ({ result: [...notes, answer].join('\n') })
  try {
    if (e.agentId) return { result: 'Only the main conversation can manage local backups.' }
    const { home: rawHome } = await engineDirs($)
    const home = absolute(rawHome, null, '', !!drive(rawHome), false)
    if (!home) return { result: 'The local backup folder is unavailable.' }
    const word = String(e.backup ?? '').trim()
    if (word === 'list') {
      const index = await readIndex($, home, notes)
      const rows = Object.entries(index.entries).sort(([, a], [, b]) => b.at - a.at)
      return report(rows.length ? rows.map(([key, row]) => describeEntry(key, row)).join('\n') : 'There are no local backups.')
    }
    const match = /^(?:(remove)\s+)?([a-f0-9]{16})$/.exec(word)
    if (!match) return { result: 'Use backup "list", a backup id for a dry run, or "remove <id>".' }
    const remove = match[1] === 'remove'
    if (!remove && e.apply !== true) return report((await applyUndo($, child, home, e, match[2]!, false, notes)).result)
    const lease = await takeLease($, child, home)
    if (!lease) return { result: 'The local backup store is busy or unavailable. Try again.' }
    try { return report((await applyUndo($, child, home, e, match[2]!, remove, notes)).result) }
    finally { await releaseLease($, child, home, lease) }
  } catch (error) {
    return report(error instanceof BackupIndexError ? indexError(error) : 'Undo could not finish the local backup operation.')
  } finally { await closeChild($, child) }
}
