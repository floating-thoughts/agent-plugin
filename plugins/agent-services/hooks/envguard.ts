import { bracePaths, candidatePaths, commandScript, credentialLike, gitGrepOperands, globMeets, isAbsPath, isMetadataOnly, knownForm, literal, matchesExpandedWord, patternReadOperands, psArguments, psProgram, resolveRelPath, screenWidely, shellBase, shellOf, wideGlob, wideSecret, winSegment } from './shell_parse'
import type { GlobAtom, Pipeline, Script, Shell, ShellWord, Stage } from './shell_parse'
import type { EngineInterface } from 'claude-code'
import { vaultMask } from './vault'

type Obj = Record<string, any>
type Format = 'lines' | 'nul' | 'objects' | 'raw'
type Kind = 'env' | 'secret' | 'unknown'
type Dump = { format: Format; hit: string; kind: Kind; fromCall?: boolean; sticky?: boolean; maybe?: boolean }
type Ask = { pattern: string; powershell: boolean; cwd?: string; deep: boolean; expanded?: boolean; hit: string }
type View = { asks?: Ask[]; fed?: boolean; maybe?: boolean; textOnly?: boolean }

export const ENVGUARD_NOTE =
  'agent-services note: this command was stopped by the secret dump guard: it would print every environment ' +
  'variable or a whole secret store, which puts every API key and token into the conversation, where it stays. It ' +
  'matched: {command}\n' +
  'Instead, read one named variable (echo $HTTP_PROXY, $env:HTTPS_PROXY, printenv HTTP_PROXY, reg query ' +
  'HKCU\\Environment /v HTTP_PROXY) or list names only (compgen -e, (Get-ChildItem env:).Name, ' +
  '(Get-Item HKCU:\\Environment).GetValueNames()).\n' +
  'If the full listing is truly needed (for example the user asked for it), start the Bash or PowerShell description ' +
  'with "env dump ok: <reason>", or put a comment "# env dump ok: <reason>" in the command; it then runs and its ' +
  'output stays in the transcript.'

function envKey(raw: string, glob = false): boolean {
  const k = raw.trim().replace(/^(?:microsoft\.powershell\.core\\)?registry::/i, '')
    .replace(/^(hkcu|hklm|hku):[\\/]?/i, '$1\\').replace(/[\\/]+/g, '\\').replace(/\\$/, '').replace(/\s+/g, ' ')
  if (/^(?:hkcu|hkey_current_user)\\environment$/i.test(k) || /^(?:hku|hkey_users)\\[^\\]+\\environment$/i.test(k) ||
    /^(?:hklm|hkey_local_machine)\\system\\(?:currentcontrolset|controlset\d+)\\control\\session manager\\environment$/i.test(k)) return true
  if (!glob || !/[*?[]/.test(k)) return false
  const parts = k.split('\\')
  const same = (key: string[]) => parts.length === key.length && parts.every((p, i) => globMeets(p, key[i]!))
  if (['hkcu', 'hkey_current_user'].some((root) => same([root, 'environment']))) return true
  if (['hku', 'hkey_users'].some((root) => same([root, '*', 'environment']))) return true
  return ['hklm', 'hkey_local_machine'].some((root) => ['currentcontrolset', 'controlset[0-9][0-9][0-9]'].some((set) =>
    same([root, 'system', set, 'control', 'session manager', 'environment'])))
}

function envDrive(raw: string): string | null {
  const m = /^(?:env:|(?:microsoft\.powershell\.core\\)?environment::)[\\/]*(.*)$/i.exec(raw)
  return m ? m[1]! : null
}

function literalSecret(path: string): boolean {
  if (wideSecret(path)) return true
  const parts = path.toLowerCase().split(/[\\/]+/).map(winSegment)
  const name = parts.at(-1) ?? ''
  return parts.includes('.agent_secrets') ||
    ((/^\.env(?:\..+)?$/.test(name) || /.\.env$/.test(name)) && !/\.(?:example|sample|template|dist|defaults?|md|markdown)$/.test(name)) ||
    /^id_(?:rsa|ed25519|ecdsa|dsa)(?:_[\w-]*)?$/.test(name)
}

function globSecret(pattern: string, dotGlob: boolean): boolean {
  if (wideGlob(pattern)) return true
  const parts = pattern.split(/\/+/).map(winSegment)
  const last = parts.at(-1) ?? ''
  const canBeHidden = (p: string) => dotGlob || p.startsWith('.') || p.startsWith('[.]')
  if (parts.some((p) => canBeHidden(p) && globMeets(p, '.agent_secrets'))) return true
  if (globMeets(last, '?*.env')) return true
  if (canBeHidden(last)) {
    if (globMeets(last, '.env')) return true
    if (globMeets(last, '.env.?*', ['.example', '.sample', '.template', '.dist', '.default', '.defaults', '.md', '.markdown'])) return true
  }
  const suffix: GlobAtom[] = [{ accepts: (c) => c === '_' }, { accepts: (c) => /[\w-]/.test(c), many: true }]
  for (const stem of ['id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa']) {
    if (globMeets(last, stem) || globMeets(last, stem, [], suffix)) return true
  }
  return false
}

function wideBraces(pattern: string, dotGlob: boolean): { pattern: string; dotGlob: boolean } | 'any' | null {
  if (!pattern.replace(/\\./g, '').includes('{')) return null
  let variants = 0
  for (const _ of bracePaths(pattern)) if (++variants >= 1024) break
  if (variants < 1024) return null
  let broader = pattern
  while (/\{[^{}]*\}/.test(broader)) {
    if (/\{[^{}]*\/[^{}]*\}/.test(broader)) return 'any'
    broader = broader.replace(/\{[^{}]*\}/g, widenGroup)
  }
  return { pattern: broader, dotGlob: dotGlob || pattern.split('/').some((seg) => seg.includes('{') && seg.includes('.')) }
}

function widenGroup(group: string): string {
  const choices = group.slice(1, -1).split(',')
  const size = choices[0]!.length
  if (choices.length < 2 || !size || choices.some((c) => c.length !== size || /[*?[\]\\]/.test(c))) return '*'
  const chars = [...new Set(choices.join(''))].map((c) => /[\]\\!^\-[]/.test(c) ? '\\' + c : c).join('')
  return ('[' + chars + ']').repeat(size)
}

function readsSecret(w: ShellWord, providerGlob: boolean): boolean {
  const wide = wideBraces(providerGlob ? w.value.replace(/\\/g, '/') : w.pattern, providerGlob)
  if (wide === 'any') return true
  if (wide) return literalSecret(w.value) || globSecret(wide.pattern, wide.dotGlob)
  return matchesExpandedWord(w, providerGlob, literalSecret, globSecret)
}

function procEnvironment(w: ShellWord): boolean {
  const meets = (part: string, name: string) => /[*?[\\]/.test(part) ? globMeets(part, name) : part.toLowerCase() === name
  const numeric = (part: string) => /^\$(?:[\w$!]+|\\?\{\w+\\?\})$/.test(part) || part === '\u0000' || /^\d+$/.test(part) ||
    (/[*?[\\]/.test(part) && globMeets(part, '', [], [{ accepts: (c) => /\d/.test(c) }, { accepts: (c) => /\d/.test(c), many: true }]))
  const named = (name: string) => (part: string) => meets(part, name)
  const process = (part: string) => numeric(part) || meets(part, 'self') || meets(part, 'thread-self')
  const any = () => true
  const matches = (parts: string[], layout: ((part: string) => boolean)[]) => {
    let positions = new Set([0])
    for (const part of parts) {
      const next = new Set<number>()
      for (const i of positions) {
        if (part === '**') for (let j = i; j <= layout.length; j++) next.add(j)
        else if (layout[i]?.(part)) next.add(i + 1)
      }
      positions = next
    }
    return positions.has(layout.length)
  }
  const proc = [named('proc'), process]
  const task = [...proc, named('task'), numeric]
  const normalize = (raw: string): string[] => {
    const absolute = raw.startsWith('/')
    let out: string[] = []
    for (const part of raw.split('/')) {
      if (!part || part === '.') continue
      if (part === '..') {
        if (out.length && out.at(-1) !== '**') out.pop()
        else if (!out.length && !absolute) out.push('**')
        continue
      }
      out.push(part)
      if (out.length < 3) continue
      const root = [named('root')]
      const unknown = [(p: string) => meets(p, 'cwd') || meets(p, 'root')]
      const link = [(p: string) => meets(p, 'fd') || meets(p, 'map_files'), any]
      if (part === 'root' && !out.includes('**') && (matches(out, [...proc, ...root]) || matches(out, [...task, ...root]))) out = []
      else if ([proc, task].some((base) => matches(out, [...base, ...unknown]) || matches(out, [...base, ...link])) ||
        matches(out, [named('dev'), named('fd'), any])) out = ['**']
    }
    return out
  }
  const environ = (parts: string[]) => parts.at(-1) !== '**' &&
    (matches(parts, [...proc, named('environ')]) || matches(parts, [...task, named('environ')]))
  const value = w.value.replace(/\\/g, '/')
  if (environ(normalize(value.replace(/[*?[]/g, '\\$&')))) return true
  const wide = wideBraces(w.pattern, false)
  if (wide === 'any') return true
  for (const pattern of wide ? [wide.pattern] : bracePaths(w.pattern)) {
    if (environ(normalize(pattern))) return true
  }
  return false
}

function cutNames(args: string[], format: Format): boolean {
  let delimiter = ''
  let fields = ''
  let nul = false
  let only = false
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (/^(?:-z|--zero-terminated)$/.test(a)) nul = true
    else if (/^(?:-s|--only-delimited)$/.test(a)) only = true
    else if (/^(?:--|-)$/.test(a)) continue
    else if (a === '-d' || a === '--delimiter') delimiter = args[++i] ?? ''
    else if (a.startsWith('--delimiter=')) delimiter = a.slice(12)
    else if (a.startsWith('-d')) delimiter = a.slice(2)
    else if (a === '-f' || a === '--fields') fields = args[++i] ?? ''
    else if (a.startsWith('--fields=')) fields = a.slice(9)
    else if (a.startsWith('-f')) fields = a.slice(2)
    else return false
  }
  return delimiter === '=' && fields === '1' && (nul ? format === 'nul' : format === 'lines' && only)
}

function safeFilter(stage: Stage, name: string, args: string[], format: Format): boolean {
  if (stage.redirects.some((r) => r.operator.startsWith('<'))) return false
  if (name === 'wc' && args.every((a) => /^-(?:[clmwL]+|-bytes|-chars|-lines|-words|-max-line-length)$/.test(a))) return true
  if ((name === 'measure-object' || name === 'out-null') && stage.shell === 'powershell' && !args.length) return true
  if (name === 'cut') return cutNames(args, format)
  if (format !== 'objects' || stage.shell !== 'powershell') return false
  const nameField = /^(?:name|key|pschildname)$/i
  if (/^(?:select-object|format-(?:table|list|wide))$/.test(name)) {
    const binding = psArguments(args, ['property', 'expandproperty'])
    const fields = [...binding.positional, ...binding.bound.values()].flat()
    return !binding.unknown && fields.length > 0 && fields.every((p) => nameField.test(p))
  }
  if (name !== 'foreach-object') return false
  if (args.length === 1 && nameField.test(args[0]!)) return true
  const groups = stage.groups.flatMap((g) => g.script.pipes)
  const expression = groups[0]?.[0]
  return !args.length && groups.length === 1 && groups[0]!.length === 1 && expression?.words.length === 1 &&
    !expression.groups.length && !expression.redirects.length && /^\$_\.(?:name|key|pschildname)$/i.test(expression.words[0]!.value)
}

function linePreserving(program: string, args: string[]): boolean {
  if (program === 'cat') return args.every((a) => a === '-')
  if (program === 'tee' || program === 'tee-object') return true
  if (program === 'sort' || program === 'uniq') return args.length === 0
  return /^(?:head|tail)$/.test(program) && args.every((a) => /^(?:-n|-?\d+|--lines(?:=-?\d+)?)$/.test(a))
}

function pipeFormat(program: string, args: string[], format: Format): Format {
  if (linePreserving(program, args)) return format
  if (program === 'tr' && args.length === 2 && format === 'nul' &&
    /^(?:\\0{1,3}|\u0000)$/.test(args[0]!) && /^(?:\\n|\\012|\n)$/.test(args[1]!)) return 'lines'
  return 'raw'
}

function psShowsEnvironment(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === '-E') return true
    if (a.startsWith('--')) {
      if (!a.includes('=') && /^--(?:pid|ppid|sid|tty|user|User|group|Group|format|sort|cols|columns|rows|width|quick-pid|context)$/.test(a)) i++
      continue
    }
    if (a.startsWith('-')) {
      if (/^-[a-zA-Z]*[CGUgpqstuoOkN]$/.test(a)) i++
      continue
    }
    if (!/^[a-zA-Z]+$/.test(a)) continue
    if (a.includes('e')) return true
    if (/[ptUoOkqgG]$/.test(a)) i++
  }
  return false
}

function shellSource(stage: Stage, name: string, args: string[]): Format | null {
  const low = args.map((a) => a.toLowerCase())
  if (name === 'env') {
    if (stage.groups.some((g) => g.kind === 'call') || args.some((a) => /^(?:-i|-|--ignore-environment|--help|--version)$/.test(a))) return null
    return args.some((a) => /^(?:-[a-zA-Z]*0[a-zA-Z]*|--null)$/.test(a)) ? 'nul' : 'lines'
  }
  if (name === 'printenv') {
    if (args.includes('--help') || args.includes('--version')) return null
    const stop = args.indexOf('--')
    const before = stop < 0 ? args : args.slice(0, stop)
    if ((stop < 0 || stop === args.length - 1) && before.every((a) => /^(?:-0|--null)$/.test(a))) return before.length ? 'nul' : 'lines'
  }
  if (name === 'set' && stage.shell === 'cmd') {
    const after = stage.source.slice(stage.source.toLowerCase().indexOf('set') + 3)
    return /^\/[ap]$/i.test(args[0] ?? '') || after.includes('=') ? null : 'lines'
  }
  if (name === 'set' && stage.shell !== 'powershell') return !args.length ? 'raw' : null
  if (name === 'export' && args.every((a) => a.startsWith('-'))) return 'raw'
  if ((name === 'declare' || name === 'typeset') && args.every((a) => a.startsWith('-')) &&
    (!args.length || args.some((a) => /^-\w*[xp]/.test(a)))) return 'raw'
  if (name === 'ps' && stage.shell !== 'powershell' && psShowsEnvironment(args)) return 'raw'
  if (name === 'reg' && /^(?:export|save|copy)$/.test(low[0] ?? '') && envKey(args[1] ?? '')) return 'raw'
  if (name === 'reg' && low[0] === 'query') {
    const options = args.findIndex((a, i) => i > 0 && /^[/-]/.test(a))
    const key = args.slice(1, options < 0 ? undefined : options).join(' ')
    if (envKey(key) && !low.some((a) => /^[/-]ve?$/.test(a))) return 'raw'
  }
  if (name === 'cmdkey' && low.some((a) => /^\/list(?::|$)/.test(a))) return 'raw'
  return null
}

function powerSource(stage: Stage, name: string, args: string[], inEnv: boolean): Format | null {
  if (/(?:^\[(?:system\.)?environment\]|)::(['"]?)getenvironmentvariables\1(?:\.invoke(?:returnasis)?)?$/i.test(name)) return 'objects'
  if (/^\[(?:system\.)?environment\]::(?:\$|$)/i.test(name) || /^\[(?:system\.)?environment\]\.getmethod$/i.test(name)) return 'objects'
  if (/^\[(?:microsoft\.win32\.)?registry(?:key)?\]::/i.test(name) && /environment/i.test(stage.source)) return 'objects'
  const bulkDrive = (path: string, wildcard: boolean) => {
    const rest = envDrive(path)
    return rest !== null && (rest === '' || (wildcard && /[*?[]/.test(rest)))
  }
  for (const chain of stage.psChains ?? []) {
    if (chain.steps.some((s) => /^getenvironmentvariables$/i.test(s.name ?? ''))) return 'objects'
    if (chain.receiverKind === 'type' && /^(?:microsoft\.win32\.)?registry(?:key)?$/i.test(chain.receiver) &&
      /environment/i.test(stage.source)) return 'objects'
    for (const step of chain.steps) {
      if (step.resolvedArgs?.some((a) => bulkDrive(a, true) || envKey(a, true))) return 'objects'
    }
  }
  if (!/^(?:get-childitem|get-item|get-itemproperty|get-itempropertyvalue)$/.test(name)) return null
  const properties = name.startsWith('get-itemproperty')
  const binding = psArguments(args, ['path', 'literalpath', 'include', 'exclude', 'filter', 'depth', 'credential',
    ...(properties ? ['name'] : [])], ['force', 'recurse', 'file', 'directory', 'hidden', 'readonly', 'system',
    ...(name === 'get-childitem' ? ['name'] : [])])
  const paths = expandCwdStrings([...binding.positional, ...(binding.bound.get('path') ?? [])], stage)
  const literalPaths = expandCwdStrings(binding.bound.get('literalpath') ?? [], stage)
  const implicitEnv = inEnv && (name === 'get-childitem' && !paths.length && !literalPaths.length ||
    [...paths, ...literalPaths].some((p) => /^[.\/\\]*$/.test(p)) ||
    paths.some((p) => !p.includes(':') && /[*?[]/.test(p)))
  const bulkEnv = implicitEnv || paths.some((p) => bulkDrive(p, true)) || literalPaths.some((p) => bulkDrive(p, false))
  const namesOnly = name === 'get-childitem' && binding.flags.has('name') &&
    !args.some((a) => /^[-\u2013\u2014\u2015]n[a-z]*:/i.test(a) && !/:\$true$/i.test(a))
  if (bulkEnv && !namesOnly) return 'objects'
  if (!paths.some((p) => envKey(p, true)) && !literalPaths.some((p) => envKey(p))) return null
  if (name === 'get-item' || name === 'get-childitem') return 'objects'
  const names = binding.bound.get('name') ?? binding.positional.slice(1)
  return !names.length || names.some((n) => n === '' || /[*?[\u0000]/.test(n)) ? 'objects' : null
}

function expandCwdStrings(raws: string[], stage: Stage): string[] {
  if (!stage.cwd && !stage.cwdCandidates?.length && !stage.cwdPattern) return raws
  const out: string[] = []
  for (const raw of raws) {
    if (!raw || isAbsPath(raw)) { out.push(raw); continue }
    if (stage.cwd) out.push(resolveRelPath(stage.cwd, raw))
    else out.push(raw)
    if (stage.cwdPattern) out.push(resolveRelPath(stage.cwdPattern, raw))
    for (const cand of stage.cwdCandidates ?? []) out.push(resolveRelPath(cand, raw))
  }
  return out
}

function withCwd(words: ShellWord[], stage: Stage): ShellWord[] {
  const { cwd, cwdCandidates, cwdPattern } = stage
  if (!cwd && !cwdCandidates?.length && !cwdPattern) return words
  const litCwd = cwdPattern ?? (cwd ? literal(cwd) : '')
  const out: ShellWord[] = []
  for (const w of words) {
    out.push(w)
    if (!w.value || isAbsPath(w.value)) continue
    if (cwd || cwdPattern) {
      const val = cwd ? resolveRelPath(cwd, w.value) : w.value
      const pat = litCwd ? resolveRelPath(litCwd, w.pattern) : w.pattern
      if (val !== w.value || pat !== w.pattern) out.push({ value: val, pattern: pat, quoted: w.quoted })
    }
    for (const cand of cwdCandidates ?? []) {
      const val = resolveRelPath(cand, w.value)
      const litCand = literal(cand)
      const pat = resolveRelPath(litCand, w.pattern)
      if (val !== w.value) out.push({ value: val, pattern: pat, quoted: w.quoted })
    }
  }
  return out
}

function globReader(name: string): boolean {
  return /^(?:cat|head|tail|nl|tac|cut|wc|sort|uniq|diff|cmp|comm|od|strings|md5sum|sha1sum|sha256sum|cksum|column|fold|grep|egrep|fgrep|rg|sed|get-content|select-string|format-hex)$/.test(name)
}

function wildcard(w: ShellWord, plain: boolean): boolean {
  return /[*?[]/.test(plain ? w.value : w.pattern.replace(/\\./g, ''))
}

function asksFor(w: ShellWord, stage: Stage, name: string, view: View): Ask[] | null {
  const powershell = stage.shell === 'powershell'
  if (!view.asks || !globReader(name) || stage.cwdUnknown || stage.cwdPattern || stage.cwdCandidates?.length) return null
  if ((!powershell && stage.shell !== 'bash') || w.value.startsWith('-') || w.hasExpansion || w.procSub || w.subs?.length) return null
  if (!wildcard(w, powershell) && (powershell || !w.pattern.replace(/\\./g, '').includes('{'))) return null
  const pattern = powershell ? w.value.replace(/\\/g, '/') : w.pattern
  const hit = stage.source.length > 160 ? stage.source.slice(0, 160) + '...' : stage.source
  if (view.fed) {
    const all = [pattern, ...(pattern.endsWith('/*') ? [pattern.slice(0, -2)] : [])].map((p) => ({ pattern: p, powershell, deep: true, hit }))
    return stage.cwd ? [...all, { pattern: '', powershell, cwd: stage.cwd, deep: false, hit }] : all
  }
  const deep = name === 'rg' || name === 'diff' ||
    (/grep$/.test(name) && stage.words.slice(1).some((a) => /^(?:-[^-]*[rRd]|--[dr])/.test(a.value)))
  return [{ pattern, powershell, ...(stage.cwd ? { cwd: stage.cwd } : {}), deep, hit }]
}

function secretOperand(words: ShellWord[], stage: Stage, name: string, provider: boolean, view: View, spell = (w: ShellWord) => withCwd([w], stage)): boolean {
  let found = false
  for (const w of words) {
    if (!spell(w).some((x) => readsSecret(x, provider))) continue
    const asks = asksFor(w, stage, name, view)
    if (asks) { view.asks!.push(...asks); continue }
    const plain = provider || stage.shell === 'powershell'
    if (!wildcard(w, plain) || literalSecret(w.value.replace(/[^\\/]*$/, 'x'))) { view.maybe = false; return true }
    found = true
  }
  if (found) view.maybe = true
  return found
}

function pathSource(stage: Stage, name: string, view: View): Format | null {
  let args = stage.words.slice(1)
  const files = withCwd(stage.redirects.filter((r) => r.operator === '<' || r.operator === '<>').flatMap((r) => r.word ? [r.word] : []), stage)
  if (files.some(procEnvironment)) return 'nul'
  if (files.some((w) => readsSecret(w, false))) { view.maybe = files.every((w) => !readsSecret(w, false) || wildcard(w, false)); return 'raw' }
  if (isMetadataOnly(stage, name, args)) return null
  if (stage.shell === 'powershell') {
    if (view.textOnly && (/^(?:where-object|get-process|get-service)$/.test(name) || /^\$_(?:\.\w+)?$/.test(stage.words[0]!.value))) return null
    if (name === 'git' && isMetadataOnly({ ...stage, shell: 'bash' }, name, args)) {
      const config = args.some((w) => w.value === 'config')
      args = args.filter((w) => !wildcard(w, true) || (config && !w.quoted))
    }
  }
  if (name === 'ssh') return null
  if (name === 'scp' || name === 'sftp') {
    const filtered: ShellWord[] = []
    for (let i = 0; i < args.length; i++) {
      if (args[i]!.value === '-i' || args[i]!.value === '-F' || args[i]!.value === '-o') { i++; continue }
      filtered.push(args[i]!)
    }
    const cands = candidatePaths(filtered, stage.shell)
    if (withCwd(cands, stage).some(procEnvironment)) return 'nul'
    return secretOperand(cands, stage, name, false, view) ? 'raw' : null
  }
  if (/^(?:grep|egrep|fgrep|rg|sed|awk|gawk|mawk|nawk)$/.test(name)) {
    const ops = patternReadOperands(name, args)
    if (withCwd(ops, stage).some(procEnvironment)) return 'nul'
    if (view.asks && stage.shell === 'bash') {
      for (const w of args) if (!ops.includes(w) && wildcard(w, false)) view.asks.push(...(asksFor(w, stage, name, view) ?? []).map((a) => ({ ...a, expanded: true })))
    }
    return secretOperand(ops, stage, name, false, view) ? 'raw' : null
  }
  if (name === 'get-content' || name === 'format-hex') {
    const binding = psArguments(args.map((w) => w.value), ['path', 'literalpath', 'filter', 'include', 'exclude', 'credential',
      'encoding', 'delimiter', 'totalcount', 'tail', 'readcount', 'stream', 'inputobject', 'count', 'offset'], ['raw', 'force', 'wait', 'asbytestream'])
    for (const path of expandCwdStrings(binding.bound.get('literalpath') ?? [], stage)) {
      if (procEnvironment({ value: path, pattern: path, quoted: true })) return 'nul'
      if (literalSecret(path)) return 'raw'
    }
    const paths = [...binding.positional, ...(binding.bound.get('path') ?? [])]
    if (expandCwdStrings(paths, stage).some((value) => procEnvironment({ value, pattern: value, quoted: false }))) return 'nul'
    return secretOperand(paths.map((value) => ({ value, pattern: value, quoted: false })), stage, name, true, view,
      (w) => expandCwdStrings([w.value], stage).map((value) => ({ value, pattern: value, quoted: false }))) ? 'raw' : null
  }
  if (name === 'select-string') {
    const binding = psArguments(args.map((w) => w.quoted ? w.value.replace(/,/g, '\ue000') : w.value), ['path', 'literalpath', 'pattern', 'encoding', 'context',
      'include', 'exclude', 'culture', 'inputobject'], ['simplematch', 'casesensitive', 'quiet', 'list', 'allmatches', 'notmatch', 'raw', 'noemphasis'])
    for (const path of expandCwdStrings((binding.bound.get('literalpath') ?? []).flatMap((p) => p.split('\ue000')), stage)) {
      if (procEnvironment({ value: path, pattern: path, quoted: true })) return 'nul'
      if (literalSecret(path)) return 'raw'
    }
    const posPaths = binding.bound.has('pattern') ? binding.positional : binding.positional.slice(1)
    const paths = [...posPaths, ...(binding.bound.get('path') ?? [])].flatMap((p) => p.split('\ue000'))
    if (expandCwdStrings(paths, stage).some((value) => procEnvironment({ value, pattern: value, quoted: false }))) return 'nul'
    return secretOperand(paths.map((value) => ({ value, pattern: value, quoted: false })), stage, name, true, view,
      (w) => expandCwdStrings([w.value], stage).map((value) => ({ value, pattern: value, quoted: false }))) ? 'raw' : null
  }
  const extra: ShellWord[] = []
  if (stage.shell === 'powershell' && /^\[.+\]::/.test(name)) {
    for (const g of stage.groups) {
      if (g.kind === 'group') {
        for (const p of g.script.pipes) for (const st of p) extra.push(...st.words)
      }
    }
  }
  if (stage.shell === 'powershell' && stage.psChains?.length) {
    for (const chain of stage.psChains) {
      for (const step of chain.steps) {
        for (const a of step.resolvedArgs ?? []) extra.push({ value: a, pattern: a, quoted: true })
      }
    }
  }
  const own = name === 'git' && args[0]?.value === 'grep' ? gitGrepOperands(args.slice(1)) : args
  const cands = candidatePaths([...own, ...extra], stage.shell)
  if (withCwd(cands, stage).some(procEnvironment)) return 'nul'
  return secretOperand(cands, stage, name, stage.shell === 'powershell', view) ? 'raw' : null
}

type Location = { inEnv: boolean; stacks: Map<string, boolean[]>; asks?: Ask[]; textOnly: boolean }

function quiet(r: Stage['redirects'][number]): boolean {
  return r.operator.startsWith('<') || (!!r.word && (r.operator === '>&'
    ? /^(?:\d+|-)$/.test(r.word.value) : /^(?:\/dev\/null|\$null)$/i.test(r.word.value)))
}

function textOnly(script: Script): boolean {
  const assigns = (s: Script): boolean => s.pipes.some((p) => p.some((st) => st.assign !== undefined || st.groups.some((g) => assigns(g.script))))
  const alone = !assigns(script)
  const plain = (s: Script): boolean => !s.unscreenable && s.pipes.every((pipe) => pipe.every((st) => {
    if (st.shell !== 'powershell' || st.fnDef || st.loop || st.callOp || st.dotSource || st.envAssigns?.length || st.wrappers?.length || !st.redirects.every(quiet)) return false
    if (alone && pipe.length === 1 && /^[^$(){}@`<>|]+$/.test(st.source)) return true
    if (st.groups.some((g) => g.kind === 'call' || !plain(g.script)) || st.words.some((w) => /^@|=$/.test(w.value))) return false
    if (st.psChains?.some((c) => c.steps.some((x) => x.args !== undefined || x.op === '::'))) return false
    const head = st.words[0]
    if (!head || head.quoted || /^(?:\$[\w.:]+|\d+)$/.test(head.value)) return true
    const name = psProgram(head.value)
    if (name === 'foreach-object') return st.words.length === 1 || (st.words.length === 2 && /^(?:name|fullname|id|path|processname|displayname|status)$/i.test(st.words[1]!.value))
    return /^(?:get-(?:process|service|childitem|item|command|date|location|ciminstance)|resolve-path|test-path|split-path|join-path|write-(?:output|host)|(?:where|select|sort|measure|group)-object|format-(?:table|list|wide)|out-(?:string|null|host)|set-location|stop-process|stop-service|start-sleep|convertto-json)$/.test(name)
  }))
  return plain(script)
}

function scriptDumps(script: Script, location: Location): Dump[] {
  return script.pipes.flatMap((pipe) => pipelineDumps(pipe, location))
}

function pipedPathTaker(stage: Stage, name: string, args: string[]): boolean {
  if (!/^(?:get-content|get-childitem|get-item|get-itemproperty|get-itempropertyvalue|select-string|format-hex)$/.test(name)) return false
  const binding = psArguments(args, ['path', 'literalpath', 'filter', 'include', 'exclude', 'credential', 'encoding',
    'delimiter', 'totalcount', 'tail', 'readcount', 'stream', 'inputobject', 'count', 'offset', 'first', 'last', 'depth',
    'name', 'pattern', 'context', 'culture'], ['raw', 'force', 'wait', 'asbytestream', 'recurse', 'file', 'directory',
    'hidden', 'readonly', 'system', 'simplematch', 'casesensitive', 'quiet', 'list', 'allmatches', 'notmatch', 'noemphasis'])
  if (['path', 'literalpath', 'inputobject'].some((k) => binding.bound.has(k))) return false
  const pattern = name === 'select-string' && !binding.bound.has('pattern') ? 1 : 0
  const names = name === 'get-itempropertyvalue' && !binding.bound.has('name') ? 1 : 0
  return binding.positional.length <= pattern + names && !stage.redirects.some((r) => r.operator.startsWith('<'))
}

function pipedPaths(stage: Stage, name: string, args: string[], upstream: string[] | null | undefined): string[] | null {
  if (stage.words[0]?.quoted && !stage.groups.length) return stage.words.flatMap((w) => w.value.split(','))
  if (name === 'write-output') return args.flatMap((a) => a.split(','))
  if (/^(?:where-object|sort-object|select-object)$/.test(name)) return upstream ?? null
  if (!/^(?:get-childitem|get-item|resolve-path)$/.test(name)) return null
  const binding = psArguments(args, ['path', 'literalpath', 'filter', 'include', 'exclude', 'depth', 'credential',
    'relativebasepath', 'stream'], ['force', 'recurse', 'file', 'directory', 'hidden', 'readonly', 'system', 'name', 'relative'])
  const filters = [...(binding.bound.get('filter') ?? []), ...(binding.bound.get('include') ?? [])]
  const paths = expandCwdStrings([...binding.positional, ...(binding.bound.get('path') ?? []),
    ...(binding.bound.get('literalpath') ?? [])], stage)
  if (!paths.length) paths.push(...expandCwdStrings(['.'], stage))
  const children = name === 'get-childitem' || binding.flags.has('recurse')
  return paths.flatMap((p) => {
    const base = p.replace(/[\\/]+$/, '') || p
    if (filters.length) return filters.map((f) => base + '/' + f)
    return children && !/.\.\w{1,10}$/.test(base.split(/[\\/]/).at(-1) ?? '') ? [base + '/*'] : [p]
  })
}

function providerVariables(stage: Stage): Format | null {
  let found: Format | null = null
  for (const m of stage.source.matchAll(/\$\{((?:[^}`]|`.)*)\}/gs)) {
    const inner = m[1]!.replace(/`(.)/gs, '$1')
    const drive = /^([a-z][\w-]*):(.*)$/is.exec(inner)
    if (!drive) continue
    const scope = drive[1]!.toLowerCase()
    if (scope === 'env') {
      if (!drive[2] || /[*?[]/.test(drive[2])) return 'objects'
    } else if (!/^(?:global|local|script|private|using|variable|function|alias|workflow)$/.test(scope)) {
      for (const value of expandCwdStrings([inner], stage)) {
        if (procEnvironment({ value, pattern: value, quoted: true })) return 'nul'
        if (readsSecret({ value, pattern: value, quoted: false }, true)) found = 'raw'
      }
    }
  }
  return found
}

function writesStdout(stage: Stage): boolean {
  return stage.redirects.some((r) => (/^(?:&>>?|\*>>?)$/.test(r.operator) || /^>(?:>|\||)$/.test(r.operator) &&
    (r.fd === '' || r.fd === '1' || r.fd === '*')) || (r.operator === '>&' && (r.fd === '' || r.fd === '1') && !!r.word &&
    !/^(?:\d+|-)$/.test(r.word.value)))
}

function pipelineDumps(pipe: Pipeline, location: Location): Dump[] {
  let carried: Dump[] = []
  let upstream: string[] | null | undefined
  let listed = false
  for (const s of pipe) {
    const argv = s.words.map((w) => w.value)
    const program = s.shell === 'powershell' ? psProgram(argv[0] ?? '') : shellBase(argv[0] ?? '')
    const args = argv.slice(1)
    const hit = s.source.length > 160 ? s.source.slice(0, 160) + '...' : s.source
    carried = carried.filter((d) => d.sticky || !safeFilter(s, program, args, d.format))
    carried = carried.map((d) => ({ ...d, format: pipeFormat(program, args, d.format) }))
    if (/^(?:tee|tee-object)$/.test(program) && args.length) carried = carried.map((d) => ({ ...d, sticky: true }))
    if (s.shell === 'powershell' && /^(?:set|push|pop)-location$/.test(program)) {
      const binding = psArguments(args, ['path', 'literalpath', 'stackname'], ['passthru'])
      const stackName = (binding.bound.get('stackname')?.[0] ?? '').toLowerCase()
      const stack = location.stacks.get(stackName) ?? []
      const path = binding.bound.get('literalpath')?.[0] ?? binding.bound.get('path')?.[0] ?? binding.positional[0]
      if (program === 'push-location') { stack.push(location.inEnv); location.stacks.set(stackName, stack) }
      if (program === 'pop-location') location.inEnv = stack.pop() ?? location.inEnv
      else if (path !== undefined && (envDrive(path) !== null || path.includes(':'))) location.inEnv = envDrive(path) !== null
    }
    const own = (s.shell === 'powershell' ? powerSource(s, program, args, location.inEnv) : null) ?? shellSource(s, program, args)
    const view: View = { textOnly: location.textOnly, ...(location.asks ? { asks: location.asks } : {}) }
    const read = own ? null : pathSource(s, program, view)
    const found: Dump[] = []
    if (own) found.push({ format: own, hit, kind: 'env' })
    if (read) found.push({ format: read, hit, kind: read === 'raw' ? 'secret' : 'env', maybe: view.maybe === true })
    if (s.shell === 'powershell') {
      const provider = providerVariables(s)
      if (provider) found.push({ format: provider, hit, kind: provider === 'raw' ? 'secret' : 'env', maybe: /[*?[]/.test(s.source) })
      if (upstream !== undefined && pipedPathTaker(s, program, args)) {
        if (upstream === null) {
          if (!/^(?:select-string|format-hex)$/.test(program)) found.push({ format: 'raw', hit: 'piped path input to ' + program + ': ' + hit, kind: 'unknown' })
        } else {
          for (const path of upstream) {
            const fed: Stage = { ...s, words: [...s.words, { value: path, pattern: path, quoted: false }] }
            const fedArgs = [...args, path]
            const env = powerSource(fed, program, fedArgs, location.inEnv)
            const fedView: View = { fed: true, ...(listed && location.asks ? { asks: location.asks } : {}) }
            const file = env ? null : pathSource(fed, program, fedView)
            if (env || file) { found.push({ format: env ?? file!, hit, kind: env || file === 'nul' ? 'env' : 'secret', maybe: fedView.maybe === true }); break }
          }
        }
      }
      upstream = pipedPaths(s, program, args, upstream)
      listed = /^(?:get-childitem|get-item)$/.test(program)
        ? args.every((a) => !/^[-\u2013\u2014\u2015]/.test(a) || /^-(?:path|file|directory|force|hidden|recurse)$/i.test(a))
        : listed && (/^(?:where|sort)-object$/.test(program) || (program === 'select-object' && args.every((a) => /^(?:-(?:first|last|skip)|\d+)$/i.test(a))))
    }
    const safeMember = (m: string | undefined) => !!m && /^(?:name|key|keys|pschildname|property|getvaluenames|count)$/i.test(m)
    const nested = s.groups.flatMap((g) => scriptDumps(g.script, location).map((d) => ({
      ...(g.kind === 'substitution' && s.words.length > 0 ? { ...d, format: 'raw' as const } : d),
      fromCall: d.fromCall || g.kind === 'call',
      groupMember: g.member,
    })))
    if (!safeMember(s.member)) carried.push(...found)
    else carried.push(...found.filter((d) => d.kind === 'unknown'))
    carried.push(...nested
      .filter((d) => {
        if (d.fromCall || d.kind === 'unknown' || d.sticky) return true
        const m = d.groupMember ?? s.member
        if (!safeMember(m)) return true
        return d.format !== 'objects' && m?.toLowerCase() !== 'count'
      })
      .map(({ groupMember: _, ...d }) => d))
    if (writesStdout(s)) carried = carried.map((d) => ({ ...d, sticky: true }))
    carried = [...new Map(carried.map((d) => [`${d.format}:${d.kind}:${d.fromCall ? 1 : 0}:${d.sticky ? 1 : 0}:${d.maybe ? 1 : 0}`, d])).values()]
  }
  return carried
}

function skipEnvguard(script: Script, description?: unknown): boolean {
  if (typeof description === 'string' && /^[\s>*_`"']*env dump ok\s*:[ \t]*\S/i.test(description)) return true
  return script.comments.some((c) => /^[ \t]*env dump ok\s*:[ \t]*\S/i.test(c))
}

function failClosedNote(reason: string): string {
  const masked = vaultMask(reason)
  let detail: string
  if (/^(?:relative |unresolved tilde path)/i.test(reason)) {
    detail = 'it could not tell which directory this runs in; use an absolute path'
  } else if (/^(?:dynamically written|written |execution of dynamically written|unparseable written|dynamic [\w/]+ with written files|php auto_)/i.test(reason) ||
    /^(?:dynamic|unscreenable|unresolved|unparseable) (?:git (?:config|core\.hooksPath|exec|alias)|npm|pip|PYTHONSTARTUP|PIP_CONFIG_FILE|WGETRC|ZDOTDIR|BASH_ENV|NODE_OPTIONS|PERL5OPT|RUBYOPT|MAKEFILES|PROMPT_COMMAND)/i.test(reason)) {
    detail = 'the file or config this program loads at startup is written or changed in the same command; run the write and the program separately'
  } else if (/^(?:[\w ]*limit exceeded$|unclosed )/i.test(reason)) {
    detail = 'the command was too deeply nested or complex to screen statically; split it into simpler commands'
  } else if (/^piped path input to /i.test(reason)) {
    detail = 'it could not tell which files the piped input names; pass the path as an argument instead'
  } else if (/^(?:unresolved expansion|dynamic (?:argument to|command variable))/i.test(reason)) {
    detail = 'it could not statically verify what a variable or expression in it holds; write the path out, or set the variable once, ' +
      'from plain text, in the same command (Join-Path, $PWD, $HOME and foreach over written-out names are followed)'
  } else {
    detail = 'it could not statically verify what this command reads or runs; use literal paths and arguments'
  }
  return (
    'agent-services note: this command was stopped by the secret dump guard: ' + detail + '. It matched: ' + masked + '\n' +
    'This check has no skip phrase. Change the command as described, or ask the user to run it themselves.'
  )
}

function secretFileNote(hit: string, how: 'names' | 'matches' | 'could'): string {
  const file = 'a secret file (an .env file, a private key or the agent secrets folder)'
  return (
    'agent-services note: this command was stopped by the secret dump guard: ' + (how === 'could'
      ? 'a wildcard in it could match ' + file + ', and this could not be ruled out; reading one would put its keys into ' +
        'the conversation, where they stay. It matched: '
      : (how === 'names' ? 'it reads ' + file : 'a wildcard in it matches ' + file) +
        ', which puts its keys into the conversation, where they stay. It matched: ') +
    vaultMask(hit) + '\n' + (how === 'could'
      ? 'If no secret file is meant, name the files, or start with cd to the absolute folder and use only reading commands on that line.\n' : '') +
    'Instead, check that it exists or how big it is (ls -l, wc -c, Test-Path), or ask the user. If its contents are truly ' +
    'needed (for example the user asked for them), start the Bash or PowerShell description with "env dump ok: <reason>", ' +
    'or put a comment "# env dump ok: <reason>" in the command.'
  )
}

function listedRead(script: Script): { reason: string; kind: Kind } | null {
  let found: { reason: string; kind: Kind } | null = null
  const lists = (st: Stage): Kind | undefined => {
    if (!st.asked) return undefined
    const b = psArguments(st.asked, ['path', 'literalpath', 'filter', 'include', 'exclude', 'depth', 'attributes'], ['force', 'recurse', 'file', 'directory', 'hidden', 'name'])
    const names = [...b.positional, ...['path', 'literalpath', 'filter', 'include'].flatMap((k) => b.bound.get(k) ?? [])]
    if (names.some((n) => literalSecret(n.replace(/\*/g, 'x')) || literalSecret(n.replace(/\*/g, '')) || /(?:^|[\\/])id_\*$/.test(n))) return 'secret'
    return names.includes('\u0000') ? 'unknown' : undefined
  }
  const held = (text: string, vars: Map<string, Kind>) =>
    vars.get(/^\$\{?(\w+)\}?(?:$|\[|\.(?:fullname|name|path|pspath)$)/i.exec(text)?.[1]?.toLowerCase() ?? '')
  const walk = (s: Script, vars: Map<string, Kind>): Kind | undefined => {
    let fed: Kind | undefined
    for (const pipe of s.pipes) {
      fed = undefined
      for (const st of pipe) {
        const words = st.shell === 'powershell' ? st.words.map((w) => w.value) : []
        const name = psProgram(words[0] ?? '')
        const reader = /^(?:get-content|select-string|format-hex|import-csv)$/.test(name)
        const read = reader ? words.slice(1).map((w) => held(w, vars)).find(Boolean) ?? fed
          : st.psChains?.flatMap((c) => /io\.file$/.test(c.receiver) ? c.steps.flatMap((x) => /^read/i.test(x.name ?? '') ? x.args ?? [] : []) : []).map((a) => held(a.raw, vars)).find(Boolean)
        if (read) found ??= read === 'secret' ? { reason: st.source.slice(0, 160), kind: read } : { reason: 'unresolved expansion in screened reader: get-item', kind: read }
        const loop = /^foreach$/i.test(words[0] ?? '') ? /^\s*\$(\w+)\s+in\s/i.exec(st.groups[0]?.raw ?? '')?.[1]?.toLowerCase() : undefined
        const head = st.groups[0]?.script.pipes[0]?.[0]
        let next = lists(st) ?? (/^(?:where|sort|select)-object$/.test(name) ? fed : words.length === 1 ? held(words[0]!, vars) : undefined)
        for (const g of st.groups) {
          const inner = g.kind === 'scriptblock' ? new Map(vars) : vars
          if (g.kind === 'scriptblock' && name === 'foreach-object' && fed) inner.set('_', fed)
          if (g.kind === 'scriptblock' && loop && head) {
            const over = head.words.slice(2)
            const kind = (over[0] && (held(over[0].value, vars) ?? lists({ ...head, ...(/^get-/.test(psProgram(over[0].value)) ? { asked: over.slice(1).map((w) => w.value) } : {}) }))) || head.groups.map((x) => walk(x.script, vars)).find(Boolean)
            if (kind) inner.set(loop, kind)
          }
          const kind = walk(g.script, inner)
          if ((!words.length || words[0] === '@') && g.kind !== 'scriptblock') next ??= kind
        }
        fed = next
      }
      const to = pipe[0]?.assign
      if (to && fed) vars.set(to, fed)
      else if (to) vars.delete(to)
    }
    return fed
  }
  walk(script, new Map())
  return found
}

function finding(script: Script, description?: unknown, asks?: Ask[]): { reason: string; kind: Kind; maybe?: boolean } | null {
  if (script.unscreenable) return { reason: script.unscreenable, kind: 'unknown' }
  const dumps = scriptDumps(script, { inEnv: false, stacks: new Map(), textOnly: textOnly(script), ...(asks ? { asks } : {}) })
  const closed = dumps.find((d) => d.kind === 'unknown')
  if (closed) return { reason: closed.hit, kind: 'unknown' }
  if (!dumps.length) {
    const read = listedRead(script)
    return read && (read.kind === 'unknown' || !skipEnvguard(script, description)) ? read : null
  }
  if (skipEnvguard(script, description)) return null
  return { reason: dumps[0]!.hit, kind: dumps[0]!.kind, maybe: dumps[0]!.maybe }
}

function secondLook(command: string, shell: Shell, found: { kind: Kind; maybe?: boolean }, until: number): Script | null {
  if (found.kind !== 'unknown' && !found.maybe) return null
  const text = knownForm(command, shell)
  if (text === null || /\b(?:[ef]?grep|rg|ag|ack|tar|diff)\b[^;|&\n]*\s['"]?\.\/?['"]?(?=[\s;|&)]|$)/.test(text) || text.split(/[\s'"`;,|&(){}<>=]+/).some((w) => /[\\/.~]/.test(w) && !/^\$[\w:.]+$/.test(w) && credentialLike(w))) return null
  return screenWidely(() => {
    const script = commandScript(text, shell, until)
    return finding({ ...script, comments: [] }) ? null : script
  })
}

export function envDumpOf(script: Script, description?: unknown): string | null {
  return finding(script, description)?.reason ?? null
}

export function envDump(command: unknown, description?: unknown, shell?: Shell): string | null {
  try {
    if (typeof command !== 'string' || !command.trim()) return null
    return envDumpOf(commandScript(command, shell ?? shellOf(command)), description)
  } catch {
    return null
  }
}

function tooComplexNote(failed = false): string {
  return 'agent-services note: ' + (failed
    ? 'the safety check could not process this command, so it was not run. '
    : 'this command was too long or complex for the safety check to finish, so it was not run. ') +
    'Split it into shorter, simpler commands and run them one at a time; write long file contents with the file ' +
    'writing tool instead of a large heredoc. If the machine was busy, running the same command again may pass.'
}

function shellTool(tool: unknown): boolean {
  return tool === 'Bash' || tool === 'PowerShell' || tool === 'Monitor'
}

function shellCommandText(e: Obj): string {
  return e.command === undefined || e.command === null ? '' : String(e.command)
}

export function envguardDeny(e: Obj | null | undefined, script?: Script | null, until?: number): string | null {
  try {
    if (!e || !shellTool(e.tool)) return null
    const by = until ?? Date.now() + 1500
    const command = script ? '' : shellCommandText(e)
    const parsed = script ?? (command.trim() ? commandScript(command, e.tool === 'PowerShell' ? 'powershell' : 'bash', by) : null)
    const found = parsed ? finding(parsed, e.description) : null
    if (Date.now() >= by) return tooComplexNote()
    if (!found) return null
    const again = secondLook(shellCommandText(e), e.tool === 'PowerShell' ? 'powershell' : 'bash', found, by)
    if (again) {
      if (script) { delete script.unscreenable; Object.assign(script, again) }
      return null
    }
    if (found.kind === 'unknown') return failClosedNote(found.reason)
    if (found.kind === 'secret') return secretFileNote(found.reason, found.maybe ? 'could' : 'names')
    return ENVGUARD_NOTE.split('{command}').join(vaultMask(found.reason))
  } catch (err) {
    return tooComplexNote(!(err instanceof Error && err.message === 'screen deadline passed'))
  }
}

export function envguardScreen(e: Obj | null | undefined, ms = 1500): { script: Script | null; deny: string | null } {
  try {
    const until = Date.now() + Math.max(0, Number(ms) || 0)
    const command = e ? shellCommandText(e) : ''
    const script = command.trim()
      ? commandScript(command, e?.tool === 'PowerShell' ? 'powershell' : 'bash', until)
      : { pipes: [], comments: [] }
    const deny = envguardDeny(e, script, until)
    return { script: deny === null ? script : null, deny }
  } catch (err) {
    const late = err instanceof Error && err.message === 'screen deadline passed'
    return { script: null, deny: tooComplexNote(!late) }
  }
}

function plainScript(script: Script, command: string): boolean {
  let moves = 0
  const args = (name: string, a: string[]): boolean => {
    if (name === 'cd' || name === 'set-location') {
      moves++
      return a.length === 1 ? !a[0]!.startsWith('-') : a.length === 2 && /^-(?:literal)?path$/i.test(a[0]!)
    }
    if (name === 'foreach-object') return !a.length
    if (name === 'printf') return !a.includes('-v')
    if (name === 'sort') return !a.some((x) => /^(?:-[^-]*o|--[co])/.test(x))
    if (name === 'uniq') return a.filter((x) => !x.startsWith('-')).length < 2
    if (name === 'rg') return !a.some((x) => /^--(?:pre|hostname)/.test(x))
    if (name === 'sed') {
      const at = a.findIndex((x) => !/^-[nErsz]+$/.test(x))
      return at >= 0 && /^(?:(?:\d+|\$)(?:,\s*(?:\+?\d+|\$))?[pdq];?\s*)+$/.test(a[at]!) && !a.slice(at + 1).some((x) => x.startsWith('-'))
    }
    if (name === 'git') return /^(?:status|log|diff|show|grep|ls-files|rev-parse)$/.test(a[0] ?? '') && !a.some((x) => /^(?:-[^-]*[oO]|--(?:ou|op|ext))/.test(x))
    return true
  }
  const plain = (s: Script): boolean => !s.unscreenable && s.pipes.every((pipe) => pipe.every((st) => {
    if (st.fnDef || st.loop || st.assign || st.envAssigns?.length || st.wrappers?.length || st.callOp || st.dotSource || st.cwdUnknown) return false
    if ((st.shell !== 'bash' && st.shell !== 'powershell') || !st.redirects.every(quiet) || st.words.some((w) => w.procSub)) return false
    if (st.groups.some((g) => g.kind === 'call' || g.head || !plain(g.script))) return false
    const head = st.words[0]
    if (!head) return true
    const words = st.words.slice(1).map((w) => w.value)
    if (st.shell === 'powershell') {
      if (st.psChains?.some((c) => c.steps.some((x) => x.args !== undefined || x.op === '::'))) return false
      if (words.some((w) => /^@|=$/.test(w))) return false
      if (head.quoted || /^(?:\$[\w.]+|\d+)$/.test(head.value)) return true
    } else if (!/^(?:echo|printf)$/.test(head.value) && st.words.some((w) => w.hasExpansion || w.value.includes('\u0000'))) return false
    if (!/^(?:[\w-]+|:|%|\?|\[\[?)$/.test(head.value) || !st.source.trimStart().startsWith(head.value)) return false
    const name = st.shell === 'powershell' ? psProgram(head.value) : head.value
    return (/^(?::|\[\[?|basename|cat|cd|cksum|cmp|column|comm|cut|date|df|diff|dirname|du|echo|egrep|false|fgrep|fold|git|grep|head|jq|ls|md5sum|nl|od|printf|pwd|readlink|realpath|rg|sed|sha1sum|sha256sum|sleep|sort|stat|strings|tac|tail|test|tr|true|uname|uniq|wc|which|whoami)$/.test(name) ||
      (st.shell === 'powershell' && /^(?:get-content|select-string|format-hex|get-childitem|get-item|resolve-path|test-path|split-path|join-path|write-output|write-host|select-object|where-object|sort-object|measure-object|group-object|foreach-object|format-table|format-list|format-wide|out-string|out-null|out-host|set-location|get-location|get-date|get-process|get-ciminstance|convertfrom-json|convertto-json)$/.test(name))) &&
      args(name, words)
  }))
  if (!plain(script)) return false
  return moves === 0 || (moves === 1 &&
    /^\s*(?:cd|chdir|sl|set-location(?:[ \t]+-(?:literal)?path)?)[ \t]+(?:"[^"$`]*"|'[^']*'|[^\s;&|<>()'"$`]+)[ \t]*(?:&&|;|\r?\n)/i.test(command))
}

type Disk = {
  start: string | null
  windows: boolean
  list: (dir: string) => Promise<string[] | null>
  kind: (path: string) => Promise<'file' | 'dir' | null>
}

function folderOf(path: string, disk: Disk, powershell: boolean): { root: string; parts: string[] } | null {
  const p = path.replace(/\\/g, '/')
  const drive = /^([a-z]):(?:\/|$)/i.exec(p) ?? (powershell ? null : /^\/([a-z])(?:\/|$)/i.exec(p))
  let at: { root: string; parts: string[] } | null
  let rest = p
  if (disk.windows && drive) { at = { root: drive[1]!.toUpperCase() + ':/', parts: [] }; rest = p.slice(2) }
  else if (p.startsWith('/')) at = disk.windows ? null : { root: '/', parts: [] }
  else at = disk.start === null || disk.start === path ? null : folderOf(disk.start, disk, powershell)
  if (!at || p.startsWith('//')) return null
  const parts = [...at.parts]
  for (const part of rest.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') { if (!parts.length) return null; parts.pop(); continue }
    if (/[~:$`\u0000]|[. ]$/.test(part)) return null
    parts.push(part)
  }
  return { root: at.root, parts }
}

function globPieces(segment: string, powershell: boolean): string[] | null {
  const pieces = ['']
  let last = -1
  for (let i = 0; i < segment.length; i++) {
    if (!powershell && segment[i] === '\\') i++
    else if (segment[i] === ']') last = i
  }
  for (let i = 0; i < segment.length; i++) {
    let c = segment[i]!
    if (c === '*' || c === '?' || (c === '[' && last > i)) {
      if (c === '[') i = last
      pieces.push('')
      continue
    }
    if (c === '\\' && !powershell) {
      if (++i >= segment.length) return null
      c = segment[i]!
    }
    pieces[pieces.length - 1] += c
  }
  return pieces.map(foldName)
}

function foldName(name: string): string {
  return name.normalize('NFC').toUpperCase().toLowerCase()
}

function piecesMatch(pieces: string[], name: string): boolean {
  const s = foldName(name)
  if (pieces.length === 1) return s === pieces[0]
  const first = pieces[0]!
  const last = pieces.at(-1)!
  if (s.length < first.length + last.length || !s.startsWith(first) || !s.endsWith(last)) return false
  let at = first.length
  for (const piece of pieces.slice(1, -1)) {
    const found = s.indexOf(piece, at)
    if (found < 0) return false
    at = found + piece.length
  }
  return at <= s.length - last.length
}

async function askDisk(ask: Ask, disk: Disk): Promise<'clear' | 'hit' | 'unsure'> {
  const variants: string[] = []
  if (ask.powershell) variants.push(ask.pattern)
  else for (const v of bracePaths(ask.pattern)) if (variants.push(v) > 64) return 'unsure'
  for (const v of variants) {
    const answer = await askVariant(v, ask, disk)
    if (answer !== 'clear') return answer
  }
  return 'clear'
}

async function askVariant(pattern: string, ask: Ask, disk: Disk): Promise<'clear' | 'hit' | 'unsure'> {
  if (/[~$`\u0000]|\\\\/.test(pattern) || pattern.startsWith('//') || (ask.powershell && /[{}]/.test(pattern))) return 'unsure'
  const segments = pattern.split('/')
  const fixed: string[] = []
  while (segments.length && !/[*?[\\]/.test(segments[0]!)) fixed.push(segments.shift()!)
  const relative = !/^(?:\/|[a-z]:)/i.test(pattern)
  const named = segments.length || !pattern ? null : fixed.pop()!
  if (segments.some((s) => s.includes(':') || s === '..')) return 'unsure'
  if (fixed.some((s, i) => s === '..' && fixed.slice(0, i).some((x) => x !== '..' && x !== '.'))) return 'unsure'
  const settled = async (at: { root: string; parts: string[] } | null) => {
    if (!at) return false
    const kinds = await Promise.all(at.parts.map((_, i) => disk.kind(at.root + at.parts.slice(0, i + 1).join('/'))))
    return kinds.every((k) => k === 'dir')
  }
  const cwd = relative ? folderOf(ask.cwd ?? '.', disk, ask.powershell) : null
  if (relative && !(await settled(cwd))) return 'unsure'
  const base = folderOf(relative ? [cwd!.root + cwd!.parts.join('/'), ...fixed].join('/') : fixed.join('/') + '/', { ...disk, start: null }, ask.powershell)
  if (!(await settled(base))) return 'unsure'
  let dirs = [base!.root + base!.parts.join('/')]
  const join = (dir: string, name: string) => dir.endsWith('/') ? dir + name : dir + '/' + name
  if (named !== null) return literalSecret(join(dirs[0]!, named)) ? 'hit' : 'clear'

  const below = async (dir: string, read: boolean): Promise<string[] | 'hit' | 'unsure'> => {
    const out = [dir]
    for (let i = 0; i < out.length; i++) {
      const names = out.length > 64 ? null : await disk.list(out[i]!)
      if (!names) return 'unsure'
      const paths = names.map((n) => join(out[i]!, n))
      if (read && paths.some(literalSecret)) return 'hit'
      const kinds = await Promise.all(paths.map(disk.kind))
      if (kinds.includes(null)) return 'unsure'
      out.push(...paths.filter((_, k) => kinds[k] === 'dir'))
    }
    return out
  }
  const steps = segments.filter((s) => s && s !== '.')
  for (const [i, step] of steps.entries()) {
    const final = i === steps.length - 1
    if (/^\*{2,}$/.test(step)) {
      const next: string[] = []
      for (const dir of dirs) {
        const all = await below(dir, final)
        if (typeof all === 'string') return all
        next.push(...all)
      }
      dirs = next
      continue
    }
    const pieces = globPieces(step, ask.powershell)
    if (!pieces || (pieces.length === 1 && /[. ]$/.test(pieces[0]!))) return 'unsure'
    const next: string[] = []
    for (const dir of dirs) {
      const names = await disk.list(dir)
      if (!names) return 'unsure'
      const paths = names.filter((n) => piecesMatch(pieces, n)).map((n) => join(dir, n))
      if (final && paths.some(literalSecret)) return 'hit'
      if (paths.length > 400) return 'unsure'
      const kinds = await Promise.all(paths.map(disk.kind))
      if (kinds.includes(null) || (disk.windows && paths.some((p) => /\.lnk$/i.test(p)))) return 'unsure'
      next.push(...paths.filter((_, k) => kinds[k] === 'dir'))
      if (next.length > 64) return 'unsure'
    }
    if (final && ask.deep) {
      for (const dir of next) {
        const all = await below(dir, true)
        if (typeof all === 'string') return all
      }
    }
    dirs = next
  }
  return 'clear'
}

function diskOf($: EngineInterface, start: string | null): Disk {
  const lists = new Map<string, Promise<string[] | null>>()
  const kinds = new Map<string, Promise<'file' | 'dir' | null>>()
  let left = 4000
  const list = async (dir: string) => {
    try {
      const got: any = await $.fs.list(dir)
      if (!Array.isArray(got) || (got as any).truncated || (got as any).isTruncated || (left -= got.length) < 0) return null
      const names = got.map((x: any) => x?.name)
      return names.every((n: unknown) => typeof n === 'string' && n !== '') ? names as string[] : null
    } catch {
      return null
    }
  }
  const kind = async (path: string) => {
    try {
      const st: any = await $.fs.stat(path)
      if (!st || st.isLink || st.isReparsePoint || (Number(st.attributes) & 0x400)) return null
      return st.kind === 'file' || st.kind === 'dir' ? st.kind as 'file' | 'dir' : null
    } catch {
      return null
    }
  }
  const once = <T>(seen: Map<string, Promise<T>>, read: (p: string) => Promise<T>) => (p: string) => {
    let got = seen.get(p)
    if (!got) seen.set(p, got = read(p))
    return got
  }
  return { start, windows: /^[a-z]:/i.test(start ?? ''), list: once(lists, list), kind: once(kinds, kind) }
}

export async function envguardCheck($: EngineInterface, e: Obj | null | undefined, ms = 1500): Promise<{ script: Script | null; deny: string | null }> {
  const first = envguardScreen(e, ms)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const command = e ? shellCommandText(e) : ''
    if (!e || !shellTool(e.tool) || (first.deny === null && !/[*?[{]/.test(command))) return first
    const until = Date.now() + ms
    const script = first.script ?? commandScript(command, e.tool === 'PowerShell' ? 'powershell' : 'bash', until)
    if (skipEnvguard(script, e.description) || !plainScript(script, command)) return first
    const asks: Ask[] = []
    if (finding(script, e.description, asks) || Date.now() >= until) return first
    const open = first.deny === null ? asks.filter((a) => a.expanded) : asks
    if (!open.length) return first
    const late = new Promise<'unsure'>((resolve) => { timer = setTimeout(() => resolve('unsure'), 1000) })
    const look = async () => {
      const cwd = String((await $.session.cwd()) ?? '')
      const disk = diskOf($, cwd || null)
      const from = e.agentId === undefined || e.agentId === null ? disk : { ...disk, start: null }
      return Promise.all(open.map(async (ask) => ({ ask, answer: await askDisk(ask, from) })))
    }
    const answers = await Promise.race([look(), late])
    if (answers === 'unsure') return first
    const hit = answers.find((a) => a.answer === 'hit')
    if (hit) return { script: null, deny: secretFileNote(hit.ask.hit, 'matches') }
    return answers.every((a) => a.answer === 'clear' || a.ask.expanded) ? { script, deny: null } : first
  } catch {
    return first
  } finally {
    if (timer) clearTimeout(timer)
  }
}
