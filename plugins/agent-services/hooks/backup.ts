import type { EngineInterface } from 'claude-code'
import { commandsOf, programBase, programWords, shellLine, splitOutsideQuotes } from './cmdguard'
import { b64Encode, sha256Hex, utf8 } from './e2e'
import { engineDirs } from './engine_env'
import { joinPath, normpath, normPath } from './paths'
import { NOTE_PREFIX, SUGGESTION_PREFIX } from './review'
import { RX_INPUT_MAX, riskyPattern, rulesTable } from './rules'

export const BACKUP_DAYS = 5
export const BACKUP_ONE_MAX = 1024 ** 3
export const BACKUP_TOTAL_MAX = 10 * 1024 ** 3

type Obj = Record<string, any>
type Kind = 'file' | 'dir'
type GitKind = 'clean' | 'reset' | 'checkout' | 'restore' | 'switch'
type Target = { path: string; op: string; into?: string[] }
type GitTarget = { kind: GitKind; dir: string; args: string[] }
type FindTarget = { dir: string; args: string[] }
type Plan = { targets: Target[]; git: GitTarget[]; find?: FindTarget[]; unresolved: string[] }
type Entry = { path: string; root: string; at: number; bytes: number; files: number; kind: Kind; verified: 'sha256'; permanent: boolean; op: string }
type Index = { version: 1; entries: Record<string, Entry> }
type Report = { deny?: string; notes: string[] }
type JobResult = { ok?: boolean; exists?: boolean; kind?: Kind; files?: number; bytes?: number; why?: string; aside?: boolean; paths?: string[] }
type Measured = Target & { kind: Kind; files: number; bytes: number }
type Lease = { path: string; token: string; done: () => void }

let limits = { one: BACKUP_ONE_MAX, total: BACKUP_TOTAL_MAX, days: BACKUP_DAYS }
let refused = new Map<string, number>()
let dryRuns = new Map<string, string>()
let pending = Promise.resolve()

export function backupLimitsForTest(one = BACKUP_ONE_MAX, total = BACKUP_TOTAL_MAX, days = BACKUP_DAYS): void {
  limits = { one, total, days }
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
    if (args.some((word, i) => /^-(?:exec|execdir|ok|okdir)$/.test(unquote(word)) && /^(?:rm|rmdir|mv|cp|sed|sh|bash)$/.test(programBase(unquote(args[i + 1] ?? ''))))) {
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

function planGit(args: string[], cwd: string | null, home: string, windows: boolean, powershell: boolean, plan: Plan): void {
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
  if (!covered) return
  if (flags.some((word) => /^--(?:pathspec-from-file|recurse-submodules)(?:=|$)/.test(word))) unknown.push(`git ${kind}`)
  if (!dir || unknown.length) {
    plan.unresolved.push(...(unknown.length ? unknown : [`git ${kind}`]))
    return
  }
  if (kind === 'clean' && flags.some((w) => w === '--dry-run' || /^-[dfiqxX]*n[dfiqxX]*$/.test(w))) return
  const dynamic = tail.filter((word, i) => {
    if (/[$%`]/.test(word)) return true
    if (!/[*?\[]/.test(word)) return false
    if (kind !== 'clean' || (endFlags >= 0 && i > endFlags)) return true
    return !(/^--exclude=|^-[dfiqnxX]*e./.test(word) || /^--exclude$|^-[dfiqnxX]*e$/.test(words[i - 1] ?? ''))
  })
  if (dynamic.length) plan.unresolved.push(...dynamic)
  else plan.git.push({ kind: kind as GitKind, dir, args: words })
}

export function backupPlan(tool: string, command: string, cwd: string, home: string, windows: boolean, extra: readonly RegExp[] = []): Plan {
  const plan: Plan = { targets: [], git: [], unresolved: [] }
  try {
    const userHome = absolute(home, null, '', windows, false) ?? ''
    let dir = absolute(cwd, null, userHome, windows, false)
    const dirs: (string | null)[] = []
    const powershell = tool.toLowerCase() === 'powershell'
    const mode = { powershell }
    for (const one of commandsOf(command, mode)) {
      for (const stage of splitOutsideQuotes(one, /(?<!>)\|/, mode)) {
        const parsed = redirectsOf(stage, powershell)
        let raw = programWords(parsed.command, mode)
        let name = unquote(raw[0] ?? '')
        let program = programBase(name)
        const cmd = program === 'cmd'
        const resolve = (word: string) => {
          const path = absolute(word, dir, userHome, windows, true, powershell || cmd)
          if (!path) plan.unresolved.push(word)
          return path
        }
        const add = (words: string[], op: string) => {
          for (const word of words) {
            const path = resolve(word)
            if (path) plan.targets.push({ path, op })
          }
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
          if (commandsOf(nested, { powershell: true }).length !== 1) {
            plan.unresolved.push(nested)
            continue
          }
          if (!/^(?:del|erase|rd|rmdir|move)$/.test(program)) continue
        }
        const args = raw.slice(1)
        if (/\.(?:ps1|sh|cmd|bat)$/i.test(name)) {
          plan.unresolved.push(raw[0]!)
          continue
        }
        if (/^(?:bash|sh|dash|zsh|ksh|powershell|pwsh)$/.test(program)) {
          const nested = shellLine(raw)
          const script = args.find((word) => /\.(?:ps1|sh|cmd|bat)$/i.test(unquote(word))) ?? args.find((word) => !word.startsWith('-'))
          plan.unresolved.push(nested ?? script ?? name)
          continue
        }
        if (program === 'cd' || program === 'set-location' || program === 'sl' || program === 'pushd' || program === 'push-location') {
          const path = operands(args, { powershell })[0]
          if (program.startsWith('push')) dirs.push(dir)
          dir = path ? resolve(path) : userHome || null
          continue
        }
        if (program === 'popd' || program === 'pop-location') {
          dir = dirs.pop() ?? null
          continue
        }
        if (program === 'git') {
          planGit(args, dir, userHome, windows, powershell, plan)
          continue
        }
        if (program === 'find') {
          planFind(args, dir, userHome, windows, powershell, plan)
          continue
        }
        const xargs = program === 'xargs' && args.find((word) => /^(?:rm|rmdir|mv|cp|sed|git|sh|bash)$/.test(programBase(unquote(word))))
        if (xargs) {
          plan.unresolved.push(`xargs ${xargs}`)
          continue
        }
        if (program === 'sed') {
          const inPlace = sedPaths(args)
          if (inPlace) {
            add(inPlace.files, 'sed')
            if (inPlace.suffix) {
              for (const word of inPlace.files) {
                const path = resolve(word)
                if (!path) continue
                const suffix = inPlace.suffix
                const previous = absolute(suffix.includes('*') ? suffix.replaceAll('*', path) : path + suffix, dir, userHome, windows, false)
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
        } else if (mirror && paths[1]) {
          const path = resolve(paths[1])
          if (path) plan.targets.push({ path, op: 'robocopy' })
        } else if ((move || copy) && paths.length >= 2) {
          const path = resolve(paths.at(-1)!)
          if (!path) continue
          const op = move ? 'mv' : 'cp'
          const intoContents = copy && paths.slice(0, -1).some((word) => /[\\/]\.$/.test(unquote(word)))
          if (intoContents || (!powershell && args.some((a) => /^--no-target-directory$|^-[^-]*T[^-]*$/.test(a)))) {
            plan.targets.push({ path, op })
          } else {
            const into = paths.slice(0, -1).map(resolve).map((p) => p?.split('/').at(-1)).filter(Boolean)
              .map((name) => joinPath(path, name!))
            plan.targets.push({ path, op, into })
          }
        }
      }
    }
    plan.targets = separateTargets(plan.targets)
    plan.unresolved = [...new Set(plan.unresolved)]
  } catch {}
  return plan
}

const BACKUP_PS = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
function Item($path) {
  try { Get-Item -LiteralPath $path -Force } catch [System.Management.Automation.ItemNotFoundException] {}
}
function Link($item) { $item -and $item.LinkType -in 'SymbolicLink', 'Junction' }
function Parents($path) {
  for ($p = [IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($path)); $p; $p = [IO.Path]::GetDirectoryName($p)) {
    if (Link (Item $p)) { throw 'link' }
  }
}
function Drop($path) {
  $item = Item $path
  if (!$item) { return }
  if ($item.PSIsContainer) {
    if (!(Link $item)) { foreach ($child in Get-ChildItem -LiteralPath $path -Force) { Drop $child.FullName } }
    [IO.Directory]::Delete($path)
  } elseif (Link $item) { [IO.File]::Delete($path) }
  else { Remove-Item -LiteralPath $path -Force }
}
function Rename($from, $to) {
  $item = Item $from
  if ($item.PSIsContainer) { [IO.Directory]::Move($from, $to) }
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
    if (!$item.PSIsContainer -or (Link $item)) { throw 'volume' }
    $grant = '*' + $sid.Value + ':(OI)(CI)F'
    $null = & (Join-Path $env:SystemRoot 'System32\icacls.exe') $path /inheritance:r /grant:r $grant
    if ($LASTEXITCODE -ne 0) { throw 'volume' }
  }
  if (!$item.PSIsContainer -or (Link $item)) { throw 'volume' }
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
  if ($item -and ($item.PSIsContainer -or (Link $item))) { throw 'index' }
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
  if ($item.PSIsContainer) {
    $children = @(Get-ChildItem -LiteralPath $item.FullName -Force)
    $empty = $children.Count -eq 0
    foreach ($child in $children) {
      if ($depth -ge $query.max -or !(Find-Tree $child $query ($depth + 1) $paths)) { $removable = $false }
    }
  } else { $empty = $item.Length -eq 0 }
  if (!$removable -or $depth -lt $query.min -or ($query.empty -and !$empty)) { return $false }
  if (($query.type -eq 'f' -and $item.PSIsContainer) -or ($query.type -eq 'd' -and !$item.PSIsContainer)) { return $false }
  foreach ($name in $query.names) {
    $options = if ($name.ignoreCase) { 'IgnoreCase' } else { 'None' }
    $pattern = [System.Management.Automation.WildcardPattern]::new($name.pattern, $options)
    if (!$pattern.IsMatch($item.Name)) { return $false }
  }
  $paths.Add($item.FullName)
  return $true
}
function Copy-Tree($item, $to) {
  if ($item.PSIsContainer) {
    [void][IO.Directory]::CreateDirectory($to)
    foreach ($child in Get-ChildItem -LiteralPath $item.FullName -Force) {
      if (!(Link $child)) { Copy-Tree $child ([IO.Path]::Combine($to, $child.Name)) }
    }
    [IO.Directory]::SetLastWriteTimeUtc($to, $item.LastWriteTimeUtc)
  } else {
    [IO.File]::Copy($item.FullName, $to, $false)
  }
}
function Tree($item, $relative, $entries, $rejectLinks) {
  if (Link $item) { if ($rejectLinks) { throw 'verify' }; return }
  $entries.Add($relative, $item)
  if ($item.PSIsContainer) {
    foreach ($child in Get-ChildItem -LiteralPath $item.FullName -Force) {
      Tree $child ($relative + '/' + $child.Name) $entries $rejectLinks
    }
  }
}
function Entries($item, $rejectLinks = $false) {
  if (!$item -or (Link $item)) { throw 'missing or link' }
  $entries = [Collections.Generic.Dictionary[string,object]]::new([StringComparer]::Ordinal)
  Tree $item '' $entries $rejectLinks
  return ,$entries
}
function Count-Files($entries) {
  $files = 0; $bytes = [long]0
  foreach ($item in $entries.Values) {
    if (!$item.PSIsContainer) { $files++; $bytes += $item.Length }
  }
  @{files=$files; bytes=$bytes}
}
function Verify($src, $data) {
  $source = Entries (Item $src)
  $copy = Entries (Item $data) $true
  if ($source.Count -ne $copy.Count) { throw 'verify' }
  $size = Count-Files $source
  if ($size.bytes -gt [long]$env:AS_MAX) { throw 'verify' }
  foreach ($name in $source.Keys) {
    $a = $source[$name]; $b = $copy[$name]
    if (!$b -or $a.PSIsContainer -ne $b.PSIsContainer) { throw 'verify' }
    if (!$a.PSIsContainer) {
      if ($a.Length -ne $b.Length -or
          (Get-FileHash -LiteralPath $a.FullName -Algorithm SHA256).Hash -ne
          (Get-FileHash -LiteralPath $b.FullName -Algorithm SHA256).Hash) { throw 'verify' }
    }
  }
  $size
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
      $size = Count-Files (Entries $item)
      $size.path = $src; $size.exists = $true
      $size.kind = if ($item.PSIsContainer) { 'dir' } else { 'file' }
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
      if (!$item -or (Link $item)) { return @{ok=$false; why='copy'} }
      [void][IO.Directory]::CreateDirectory($tmp)
      try { Copy-Tree $item (Join-Path $tmp 'data') } catch { Drop $tmp; throw }
      return @{ok=$true}
    }
    'swap' {
      Parents (Join-Path $tmp 'data')
      try { $size = Verify $src (Join-Path $tmp 'data') }
      catch { Drop $tmp; return @{ok=$false; why='verify'} }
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
  try { $answer = Run-Job $a[0] $a[1] $a[2] $a[3] }
  catch {
    $why = if ($_.Exception.Message -eq 'link') { 'link' } else { $env:AS_OP }
    $answer = @{ok=$false; why=$why}
  }
  [Console]::WriteLine((ConvertTo-Json -InputObject $answer -Compress))
}
`

const BACKUP_SH = String.raw`
umask 077
exec 2>/dev/null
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
  answer=$(job "$src" "$tmp" "$old" "$dest")
  if [ "$?" -ne 0 ]; then printf '{"ok":false,"why":"%s"}\n' "$AS_OP"
  elif [ -n "$answer" ]; then printf '%s\n' "$answer"
  else printf '%s\n' '{"ok":true}'; fi
done
`

function helperArgv(windows: boolean): string[] {
  if (!windows) return ['sh', '-c', BACKUP_SH]
  const encoded = new Uint8Array(BACKUP_PS.length * 2)
  for (let i = 0; i < BACKUP_PS.length; i++) encoded[2 * i] = BACKUP_PS.charCodeAt(i)
  return ['powershell.exe', '-NoProfile', '-NonInteractive', '-EncodedCommand', b64Encode(encoded)]
}

async function helper($: EngineInterface, home: string, op: 'measure' | 'copy' | 'swap' | 'rollback' | 'restore' | 'remove' | 'prepare' | 'index' | 'find',
  jobs: string[][], token = ''): Promise<JobResult[]> {
  if (!jobs.length) return []
  try {
    const windows = !!drive(home) || jobs.some((job) => job.some(drive))
    const r: any = await $.process.run(helperArgv(windows), {
      cwd: $.plugin.root, env: { AS_OP: op, AS_MAX: String(backupLimits().one), AS_LOCK_TOKEN: token }, timeoutMs: 60_000,
      stdin: `${jobs.map((job) => job.join('\t')).join('\n')}\n`,
    })
    const lines = String(r?.stdout ?? '').split(/\r?\n/).filter((line) => line.trim())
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

async function writeIndex($: EngineInterface, home: string, index: Index): Promise<void> {
  const path = indexPath(home)
  const nonce = sha256Hex(utf8(`${Date.now()}:${Math.random()}`)).slice(0, 16)
  const [result] = await helper($, home, 'index', [[path, `${path}.${nonce}.tmp`, JSON.stringify(index)]])
  if (result?.ok !== true) throw new BackupIndexError('The backup index could not be updated.')
}

function entryDirs(root: string, key: string): [tmp: string, old: string, dest: string] {
  const dest = joinPath(root, key)
  return [`${dest}.tmp`, `${dest}.old`, dest]
}

async function takeLease($: EngineInterface, home: string): Promise<Lease | null> {
  const previous = pending
  let done!: () => void
  pending = new Promise<void>((resolve) => { done = resolve })
  await previous
  const path = joinPath(backupRoot(home, home), '.backup.lock')
  const token = sha256Hex(utf8(`${Date.now()}:${Math.random()}`))
  const [answer] = await helper($, home, 'measure', [[path]], token)
  if (answer?.ok === true) return { path, token, done }
  done()
  return null
}

async function releaseLease($: EngineInterface, home: string, lease: Lease): Promise<void> {
  try { await helper($, home, 'remove', [[lease.path]], lease.token) } finally { lease.done() }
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

async function findTargets($: EngineInterface, home: string, plan: Plan): Promise<Target[]> {
  const targets: Target[] = []
  for (const job of plan.find ?? []) {
    const { dir, args } = job
    try {
      const windowsJobs = drive(dir) ? windowsFindArgs(job, home) : null
      let names: string[]
      if (windowsJobs) {
        const results = await helper($, home, 'find', windowsJobs)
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

async function recoverable($: EngineInterface, target: Measured): Promise<boolean> {
  if (/^(?:clean|checkout|restore|reset|switch|served)$/.test(target.op)) return false
  const parent = target.path.slice(0, target.path.lastIndexOf('/') + 1)
  const dir = target.kind === 'dir' ? target.path : parent
  if (target.kind === 'dir' && await $.fs.exists(joinPath(dir, '.git'))) return false
  const top = (await gitText($, dir, ['rev-parse', '--show-toplevel']))?.trimEnd()
  const root = top && absolute(top, null, '', !!drive(dir), false)
  if (!root) return false
  const tracked = await gitFiles($, dir, [target.path], true)
  if (!tracked?.length || tracked.length !== target.files) return false
  if ((await gitText($, dir, cachedDiff([target.path]))) !== '') return false
  return (await gitWorktreeChanges($, root, tracked, true)).length === 0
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

async function removeEntries($: EngineInterface, home: string, index: Index, keys: string[]): Promise<number> {
  const records = keys.map((key) => ({ key, dirs: entryDirs(index.entries[key]!.root, key) }))
  const removed = await helper($, home, 'remove', records.flatMap(({ dirs }) => dirs.map((path) => [path])))
  let count = 0
  for (let i = 0; i < records.length; i++) {
    if (!removed.slice(i * 3, i * 3 + 3).every((answer) => answer.ok === true)) continue
    const key = records[i]!.key
    delete index.entries[key]
    forgetDryRuns(key)
    count++
  }
  if (count) await writeIndex($, home, index)
  return count
}

async function purgeIndex($: EngineInterface, home: string, index: Index, now: number): Promise<void> {
  const expired = Object.entries(index.entries).filter(([, row]) => !row.permanent && now >= expiry(row)).map(([key]) => key)
  if (expired.length) await removeEntries($, home, index, expired)
}

export async function backupPurge($: EngineInterface): Promise<string[]> {
  const notes: string[] = []
  try {
    const { home: rawHome } = await engineDirs($)
    const home = absolute(rawHome, null, '', !!drive(rawHome), false)
    if (!home || !(await $.fs.exists(indexPath(home)))) return notes
    const lease = await takeLease($, home)
    if (!lease) return notes
    try {
      await purgeIndex($, home, await readIndex($, home, notes), Number(await $.clock.now()))
    } finally {
      await releaseLease($, home, lease)
    }
  } catch (error) { notes.push(indexError(error)) }
  return notes
}

function displaySize(bytes: number): string {
  if (bytes < 1024) return `${bytes} ${bytes === 1 ? 'byte' : 'bytes'}`
  const unit = Math.min(4, Math.floor(Math.log(bytes) / Math.log(1024)))
  return `${(bytes / 1024 ** unit).toFixed(2).replace(/\.?0+$/, '')} ${['bytes', 'KB', 'MB', 'GB', 'TB'][unit]}`
}

function failure(notes: string[], path: string, why: string): void {
  notes.push(`${NOTE_PREFIX}: no backup was made for ${path}: ${why}.`)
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

async function saveBackups($: EngineInterface, home: string, targets: Measured[], notes: string[]): Promise<void> {
  const now = Number(await $.clock.now())
  const index = await readIndex($, home, notes)
  await purgeIndex($, home, index, now)
  const local = backupRoot(home, home)
  const preferred = [...new Set(targets.map((target) => backupRoot(target.path, home)))].filter((root) => root !== local)
  const checked = await helper($, home, 'prepare', preferred.map((root) => [root]))
  const privateRoots = new Set(preferred.filter((_, i) => checked[i]?.ok === true))
  const prepared: { target: Measured; permanent: boolean }[] = []
  for (let i = 0; i < targets.length; i += 8) {
    prepared.push(...await Promise.all(targets.slice(i, i + 8).map(async (target) => ({
      target, permanent: !(await recoverable($, target).catch(() => false)),
    }))))
  }
  const jobs = prepared.map(({ target, permanent }) => {
    const preferred = backupRoot(target.path, home)
    const root = privateRoots.has(preferred) ? preferred : local
    const key = entryKey(target.path)
    return { target, permanent, key, root, priorRoot: index.entries[key]?.root, args: [target.path, ...entryDirs(root, key)] }
  })
  const copied = await helper($, home, 'copy', jobs.map((job) => job.args))
  const ready = jobs.filter((job, i) => {
    if (copied[i]?.ok === true) return true
    failure(notes, job.target.path, 'copy failed')
    return false
  })
  const swapped = await helper($, home, 'swap', ready.map((job) => job.args))
  const written: typeof jobs = []
  let bytes = 0
  for (let i = 0; i < ready.length; i++) {
    const job = ready[i]!
    const { target, root, key, permanent } = job
    const got = swapped[i]
    if (got?.ok !== true || !natural(got.bytes) || !natural(got.files)) {
      failure(notes, target.path, got?.why === 'verify' ? 'verify failed' : 'swap failed')
      continue
    }
    index.entries[key] = { path: target.path, root, at: now, kind: target.kind, bytes: got.bytes,
      files: got.files, verified: 'sha256', permanent, op: target.op }
    written.push(job)
    bytes += got.bytes
  }
  const count = written.length
  if (!count) return
  try { await writeIndex($, home, index) } catch (error) {
    const rolledBack = await helper($, home, 'rollback', written.map((job) => job.args))
    for (const [i, job] of written.entries()) {
      if (rolledBack[i]?.ok !== true) notes.push(`${NOTE_PREFIX}: Could not roll back the backup for ${job.target.path} after the index update failed.`)
    }
    throw error
  }
  const oldPaths = written.map(({ args }) => args[2]!)
  const present = await Promise.all(oldPaths.map((path) => $.fs.exists(path))).catch(() => oldPaths.map(() => true))
  const previous = oldPaths.filter((_, i) => present[i])
  const removed = await helper($, home, 'remove', previous.map((path) => [path]))
  for (const [i, result] of removed.entries()) {
    if (!result.ok) notes.push(`${NOTE_PREFIX}: Could not remove the previous backup at ${previous[i]}.`)
  }
  notes.unshift(`${NOTE_PREFIX}: backed up ${count} path${count === 1 ? '' : 's'} before this command (${displaySize(bytes)}); the undo tool with backup "list" shows them.`)
  for (const { target, permanent, root, key, priorRoot, args } of written) {
    forgetDryRuns(key)
    if (priorRoot && pathIdentity(priorRoot) !== pathIdentity(root)) {
      const removed = pathIdentity(priorRoot) === pathIdentity(local) || privateRoots.has(priorRoot)
        ? await helper($, home, 'remove', entryDirs(priorRoot, key).map((path) => [path])) : []
      if (!removed.length || removed.some((result) => !result.ok)) {
        notes.push(`${NOTE_PREFIX}: The previous copy of ${target.path} could not be removed from ${priorRoot}.`)
      }
    }
    if (!permanent) continue
    try {
      const names = await secretFiles($, joinPath(args[3]!, 'data'), target)
      if (names.length) notes.push(`${NOTE_PREFIX}: ${SUGGESTION_PREFIX}: Tell the user a permanent backup kept ${names.map((name) => JSON.stringify(name)).join(', ')}. ` +
        `To delete the copy, call the undo tool with backup "remove ${key}".`)
    } catch {
      notes.push(`${NOTE_PREFIX}: The permanent backup of ${target.path} could not be checked for secret-like file names.`)
    }
  }
  const rows = Object.values(index.entries)
  const total = rows.reduce((n, row) => n + row.bytes, 0)
  if (total > backupLimits().total) {
    const biggest = rows.sort((a, b) => b.bytes - a.bytes).slice(0, 3).map((row) => `${row.path} (${displaySize(row.bytes)})`)
    notes.push(`${NOTE_PREFIX}: ${SUGGESTION_PREFIX}: the backups now take ${displaySize(total)} (more than ${displaySize(backupLimits().total)}). ` +
      `Tell the user the total and the biggest entries: ${biggest.join(', ')}; they can delete old ones with the undo tool ` +
      '(backup "remove <id>").')
  }
}

async function beforeBackup($: EngineInterface, e: Obj): Promise<Report> {
  const notes: string[] = []
  const { home: rawHome } = await engineDirs($)
  const cwd = String(await $.session.cwd())
  const windows = !!(drive(rawHome) || drive(cwd))
  const home = absolute(rawHome, null, '', windows, false)
  if (!home) return { notes }
  const command = String(e.command ?? '')
  const tool = String(e.tool ?? '')
  const key = JSON.stringify([e.agentId ?? '', tool, cwd, command])
  const now = Number(await $.clock.now())
  for (const [key, expires] of refused) if (now >= expires) refused.delete(key)
  const retried = refused.has(key)
  const limit = backupLimits()
  const plan = backupPlan(tool, command, cwd, home, windows, limit.patterns)
  const git = await gitTargets($, home, plan)
  const find = await findTargets($, home, plan)
  const selected = await resolveMoves($, [...plan.targets, ...git, ...find])
  const paths = selected.filter(({ path }) => {
    const roots = rootsFor(path, home)
    if (roots.some((root) => within(path, root))) return false
    if (!roots.some((root) => within(root, path))) return true
    failure(notes, path, 'the target contains a backup folder')
    return false
  })
  const results = await helper($, home, 'measure', paths.map(({ path }) => [path]))
  const measured: Measured[] = []
  for (let i = 0; i < paths.length; i++) {
    const t = paths[i]!
    const size = results[i]
    if (size?.exists === false) { plan.unresolved.push(t.path); continue }
    if (!size || (size.kind !== 'file' && size.kind !== 'dir') || !natural(size.bytes) || !natural(size.files)) {
      failure(notes, t.path, size?.why?.startsWith('link') ? 'a link or special file was skipped' : 'measure failed')
      continue
    }
    measured.push({ ...t, kind: size.kind, files: size.files, bytes: size.bytes })
  }
  if (plan.unresolved.length) notes.push(`${NOTE_PREFIX}: no backup was made for ${[...new Set(plan.unresolved)].join(', ')} (the plugin could not resolve these paths).`)
  if (!measured.length) return { notes }
  const over = measured.filter((t) => t.bytes > limit.one)
  if (over.length && !retried) {
    refused.set(key, now + 10 * 60_000)
    const sizes = over.map((t) => `${t.path} (${displaySize(t.bytes)})`).join(', ')
    return { notes: [], deny: `${NOTE_PREFIX}: ${SUGGESTION_PREFIX}: this command would delete or overwrite ${sizes}, ` +
      `more than the ${displaySize(limit.one)} one backup takes, so no backup was made and the command did not run. Tell the user the size and ` +
      'the paths before going on. Sending the same command again unchanged within ten minutes runs it without a backup for those paths.' }
  }
  const eligible = measured.filter((t) => t.bytes <= limit.one)
  if (!eligible.length) return { notes }
  const lease = await takeLease($, home)
  if (!lease) {
    failure(notes, eligible.map((t) => t.path).join(', '), 'the backup store is busy or unavailable')
    return { notes }
  }
  try { await saveBackups($, home, eligible, notes) } catch (error) { notes.push(indexError(error)) }
  finally { await releaseLease($, home, lease) }
  return { notes }
}

export async function backupCall($: EngineInterface, e: Obj, next: (e: Obj) => Promise<any>): Promise<any> {
  let report: Report | undefined
  try { report = await beforeBackup($, e) } catch {}
  if (report?.deny) return { deny: report.deny }
  const ran = await next(e)
  if (!report?.notes.length || !ran || ran.deny !== undefined) return ran
  return { ...ran, context: [...(Array.isArray(ran.context) ? ran.context : []), ...report.notes] }
}

export function installBackup(on: any): void {
  on('tool.call', { tool: ['Bash', 'PowerShell'] }, async ($: EngineInterface, e: Obj, next: any) => backupCall($, e, next))
    .catch(($: EngineInterface, e: Obj, next: any) => next(e))
}

function describeEntry(key: string, entry: Entry): string {
  return `${key}  ${entry.path}  ${new Date(entry.at).toISOString()}  ${displaySize(entry.bytes)}  ` +
    `${entry.files} ${entry.files === 1 ? 'file' : 'files'}  ` +
    (entry.permanent ? 'permanent' : `expires ${new Date(expiry(entry)).toISOString()}`)
}

async function applyUndo($: EngineInterface, home: string, e: Obj, key: string, remove: boolean, notes: string[]): Promise<{ result: string }> {
  const index = await readIndex($, home, notes)
  const row = index.entries[key]
  if (!row) return { result: `No backup found for ${key}.` }
  if (remove) {
    const removed = await removeEntries($, home, index, [key])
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
  const [answer] = await helper($, home, 'restore', [[data, row.path, aside]])
  if (answer?.ok !== true) return { result: `Could not restore backup ${key} to ${row.path}.` }
  return { result: `Restored ${row.path} from backup ${key}.` + (answer.aside ? ` The previous path was kept at ${aside}.` : '') }
}

export async function backupUndo($: EngineInterface, e: Obj): Promise<{ result: string }> {
  const notes: string[] = []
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
    if (!remove && e.apply !== true) return report((await applyUndo($, home, e, match[2]!, false, notes)).result)
    const lease = await takeLease($, home)
    if (!lease) return { result: 'The local backup store is busy or unavailable. Try again.' }
    try { return report((await applyUndo($, home, e, match[2]!, remove, notes)).result) }
    finally { await releaseLease($, home, lease) }
  } catch (error) {
    return report(error instanceof BackupIndexError ? indexError(error) : 'Undo could not finish the local backup operation.')
  }
}
