
import type { EngineInterface } from 'claude-code'
import { dataDir } from './engine_env'
import { bracePaths, commandScript, resolveRelPath, shellBase } from './shell_parse'
import type { Script, ShellWord, Stage } from './shell_parse'

type Obj = Record<string, any>

let knownDir = ''

export function setSealedDataDir(dir: string): void {
  knownDir = normal(String(dir ?? '').trim()).replace(/\/+$/, '')
}

export async function primeSealedDeny($: EngineInterface): Promise<void> {
  try {
    setSealedDataDir(await dataDir($))
  } catch {}
}

type Walk = { out: string[]; cut: boolean }

function stringsIn(v: unknown, w: Walk, depth = 0): Walk {
  if (w.out.length > 2000 || depth > 32) {
    w.cut = true
    return w
  }
  if (typeof v === 'string') w.out.push(v)
  else if (Array.isArray(v)) for (const x of v) stringsIn(x, w, depth + 1)
  else if (v !== null && typeof v === 'object') {
    for (const [k, x] of Object.entries(v as Obj)) {
      w.out.push(k)
      stringsIn(x, w, depth + 1)
    }
  }
  return w
}

function mentions(v: unknown): boolean {
  let n = 0
  const hit = (s: string) => /sealed|identity/i.test(s)
  const go = (x: unknown, depth: number): boolean => {
    if (++n > 200000 || depth > 500) throw new Error('too big')
    if (typeof x === 'string') return hit(x)
    if (x === null || typeof x !== 'object') return false
    let keys: string[] = []
    try {
      keys = Object.keys(x as Obj)
    } catch {
      return false
    }
    for (const k of keys) {
      if (hit(k)) return true
      let y: unknown
      try {
        y = (x as Obj)[k]
      } catch {
        continue
      }
      if (go(y, depth + 1)) return true
    }
    return false
  }
  try {
    return go(v, 0)
  } catch {
    return true
  }
}

function normal(s: string): string {
  let t = s.toLowerCase().replace(/[`"'^]/g, '').replace(/[\\/]+/g, '/')
  for (let i = 0; i < 4 && t.includes('/./'); i++) t = t.replace(/\/\.\//g, '/')
  return t
}

export function sealedTouch(input: unknown): string | null {
  const w = stringsIn(input, { out: [], cut: false })
  const dir = knownDir
  for (const raw of w.out) {
    const s = normal(raw)
    if (/\.agent-services\/+(?:[a-z0-9_*?-]+\/+)?seal(?:ed(?:\.+(?![a-z0-9_.-])|(?![a-z0-9_.-]))|[*?[])/.test(s)) return 'key folder'
    if (s.includes('.agent-services') && /\bidentity(-[a-z0-9_-]+)?\.bin\b/.test(s)) return 'key folder'
    if (dir && dir !== '.agent-services') {
      const at = s.indexOf(`${dir}/seal`)
      if (at >= 0 && (at === 0 || !/[a-z0-9_.-]/.test(s[at - 1]!)) && /^\/seal(ed(\/|[^a-z0-9_.-]|$)|[*?[])/.test(s.slice(at + dir.length))) return 'key folder'
    }
    if (/(^|[^a-z0-9_.-])sealed\/(identity(-[a-z0-9_-]+)?(\.bin\b|[*?[])|ident[*?[]|\*)/.test(s)) return 'key folder'
    if (/\bidentity(-[a-z0-9_-]+)?\.bin\b/.test(s) && /(^|[\s;&|(])(cd|pushd|chdir|set-location|sl)\s+([^;&|\n]*[^a-z0-9_.;&|\n-])?sealed([\s;&|)/]|$)/.test(s)) return 'key folder'
    if (s.includes('agent-services-recovery-') || /agent-services-recovery[*?[]/.test(s)) return 'recovery sheet'
    if (s.includes('agent-services-sealed')) return 'keychain item'
    if (/(^|[\s;&|(])security\s+(find-generic-password|find-internet-password|dump-keychain|delete-generic-password|export)\b/.test(s)) return 'keychain item'
    if (/\bunprotect\b/.test(s) && /protecteddata|dpapi|system\.security/.test(s)) return 'dpapi unprotect'
    if (/cryptunprotectdata/.test(s)) return 'dpapi unprotect'
  }
  if (w.cut && mentions(input)) return 'unchecked input'
  return null
}

function segments(path: string): string[] {
  const s = normal(path)
    .replace(/\$(?:env:)?\{?(?:env:)?agent_svc_data_dir\}?|%agent_svc_data_dir%/g, () => knownDir || '.agent-services')
    .replace(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?=\/|$)/, '$1:')
  const out: string[] = []
  for (const x of s.split('/')) {
    if (x === '..' && out.length) out.pop()
    else if (x && x !== '.') out.push(x)
  }
  return out
}

function like(part: string | undefined, name: string): boolean {
  if (!part || part === name) return part === name
  if (!/[*?[]/.test(part) || !/[a-z]/.test(part)) return false
  try {
    return new RegExp(`^${part.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*+/g, '.*').replace(/\?/g, '.')}$`).test(name)
  } catch {
    return true
  }
}

function place(path: string): 'keys' | 'parent' | null {
  const at = segments(path)
  const root = segments(knownDir)
  const known = root.length > 0 && root.every((x, i) => at[i] === x)
  const from = known ? root.length : at.findIndex((x) => like(x, '.agent-services')) + 1
  if (!from) return null
  let rest = at.slice(from)
  if (like(rest[0], 'codex')) rest = rest.slice(1)
  if (!rest.length || (rest.length === 1 && /^\*+$/.test(rest[0]!))) return 'parent'
  if (/^\*+$/.test(rest[0]!)) return 'keys'
  return like(rest[0], 'sealed') || like(rest[1], 'sealed') ? 'keys' : null
}

function goesInto(stage: Stage, first: boolean): { paths: string[]; here: boolean } | null {
  const name = shellBase(stage.words[0]?.value ?? '')
  const args = stage.words.slice(1).map((w) => w.value)
  const cmdlet = name.includes('-') || (stage.shell === 'powershell' && /^(ls|dir|gci|cp|copy|cpi|mv|move|mi|rm|del|erase|ri|rd|rmdir|ren|rni)$/.test(name))
  const flag = (letters: string, long: RegExp) => args.some((a) => new RegExp(`^-[a-zA-Z]*[${letters}]`).test(a) || long.test(a))
  const slash = (letters: string) => args.some((a) => new RegExp(`^/(?:${letters})$`, 'i').test(a))
  const psDeep = args.some((a) => /^-(?:r|re|rec|recu|recur|recurs|recurse)(?::\$?true)?$/i.test(a) || /^-depth$/i.test(a))
  const plain = (valued?: RegExp): string[] => args.filter((a, i) => !/^-./.test(a) && !(valued && i > 0 && valued.test(args[i - 1]!)))
  const named = args.filter((_, i) => i > 0 && /^-(?:path|literalpath|lp|pspath)$/i.test(args[i - 1]!))
  const psPlain = plain(/^-(?:path|literalpath|lp|pspath|dest\w*|filter|include|exclude|depth|newname|compressionlevel|erroraction|ea)$/i)
  const split = (list: string[]) => list.flatMap((x) => x.split(',')).map((x) => x.trim()).filter(Boolean)
  const psFrom = split(named.length ? named : args.some((a) => /^-dest/i.test(a)) ? psPlain : psPlain.slice(0, 1))
  const unixFrom = () => {
    const words = plain(/^(?:-t|--target-directory)$/)
    return args.some((a) => /^(?:-t|--target-directory)/.test(a)) ? words : words.slice(0, -1)
  }
  switch (name) {
    case 'ls': case 'dir': case 'gci': case 'get-childitem':
      if (cmdlet ? psDeep : flag('R', /^--recursive$/) || (name === 'dir' && slash('s'))) return { paths: cmdlet ? split([...named, ...psPlain]) : plain().filter((a) => !/^\/[a-z]$/i.test(a)), here: true }
      return null
    case 'tree':
      return { paths: plain(), here: true }
    case 'find': {
      const depth = args.indexOf('-maxdepth')
      if (depth >= 0 && /^[01]$/.test(args[depth + 1] ?? '')) return null
      const end = args.findIndex((a) => /^(?:-[a-z]{2,}|[(!])/.test(a))
      return { paths: (end < 0 ? args : args.slice(0, end)).filter((a) => !a.startsWith('-')), here: true }
    }
    case 'grep': case 'egrep': case 'fgrep': case 'rg': case 'ag': case 'ack': {
      const rg = !name.endsWith('grep')
      if (!rg && !flag('rR', /^--(?:dereference-)?recursive$|^--directories=recurse$/)) return null
      const words = plain(rg ? /^-[a-zA-Z]*[ABCmefgtTdMjEr]$|^--(?:glob|iglob|type|type-not|max-count|regexp|file|context|after-context|before-context|max-depth|replace|sort)$/ : /^-[a-zA-Z]*[ABCmefdD]$|^--(?:include|exclude|exclude-dir|regexp|file|max-count|context)$/)
      const own = args.some((a) => /^(?:-[a-zA-Z]*[ef]|--(?:regexp|file)(?:=.*)?|--files)$/.test(a))
      return { paths: own ? words : words.slice(1), here: !rg || first }
    }
    case 'findstr':
      return slash('s') ? { paths: plain(), here: true } : null
    case 'cp': case 'copy': case 'copy-item': case 'cpi':
      if (cmdlet) return psDeep ? { paths: psFrom, here: false } : null
      return flag('rRa', /^--(?:recursive|archive)$/) ? { paths: unixFrom(), here: false } : null
    case 'mv': case 'move': case 'move-item': case 'mi': case 'ren': case 'rename-item': case 'rni':
      return { paths: cmdlet ? psFrom : unixFrom(), here: false }
    case 'rsync': case 'scp':
      return { paths: unixFrom(), here: false }
    case 'robocopy': case 'xcopy':
      return slash('e|s|mir|move|mov') ? { paths: plain().slice(0, 1), here: false } : null
    case 'rm': case 'del': case 'erase': case 'remove-item': case 'ri': case 'rd': case 'rmdir':
      return psDeep || flag('rR', /^--recursive$/) || slash('s') ? { paths: split([...named, ...plain()]), here: false } : null
    case 'chmod': case 'chown': case 'chgrp':
      return flag('R', /^--recursive$/) ? { paths: plain().slice(1), here: false } : null
    case 'icacls': case 'attrib':
      return slash('t|s') ? { paths: plain(), here: false } : null
    case 'tar': case 'bsdtar': {
      const mode = /^[A-Za-z]+$/.test(args[0] ?? '') ? args[0]! : ''
      if (!/[cru]/.test(mode) && !flag('cru', /^--(?:create|append|update)$/)) return null
      const words = plain(/^-[a-zA-Z]*[fCTXbg]$|^--(?:file|directory|files-from|exclude-from|exclude)$/)
      return { paths: mode ? words.slice(mode.includes('f') ? 2 : 1) : words, here: false }
    }
    case 'zip': case '7z': case '7za': case '7zz': case 'rar':
      return { paths: plain().slice(1), here: false }
    case 'compress-archive':
      return { paths: psFrom, here: false }
  }
  return null
}

function braced(word: ShellWord): string[] {
  const out: string[] = []
  if (word.pattern.includes('{')) for (const p of bracePaths(word.pattern)) if (out.push(p.replace(/\\(.)/g, '$1')) >= 64) break
  return out
}

function reaches(script: Script, cwd: string, depth = 0): boolean {
  if (depth > 64) throw new Error('too deep')
  for (const pipe of script.pipes) {
    let fed = false
    for (const [i, stage] of pipe.entries()) {
      const dir = stage.cwd ? resolveRelPath(cwd, stage.cwd) : cwd
      const at = (path: string) => place(resolveRelPath(dir, path))
      const words = stage.words.map((w) => w.value)
      const named = [...words, ...stage.words.flatMap(braced), ...stage.redirects.map((r) => r.word?.value ?? '')].flatMap((w) => [w, ...w.split(/[,=]/)]).filter(Boolean)
      if ((dir && place(dir) === 'keys') || named.some((w) => at(w) === 'keys')) return true
      if (shellBase(words[0] ?? '') === 'join-path' && at(words.slice(1).filter((w) => !/^-[a-z]+$/i.test(w)).join('/')) === 'keys') return true
      const into = goesInto(stage, i === 0)
      if (into && (into.paths.some((p) => at(p) === 'parent') || (!into.paths.length && ((into.here && !!dir && place(dir) === 'parent') || (fed && stage.shell === 'powershell'))))) return true
      fed ||= words.some((w) => at(w) === 'parent')
      if (stage.groups.some((g) => reaches(g.script, cwd, depth + 1))) return true
    }
  }
  return false
}

function sealedReach(e: Obj): string | null {
  const cwd = [e.cwd, e.workdir].find((x) => typeof x === 'string') ?? ''
  if (e.tool === 'Grep' || e.tool === 'Glob') {
    const base = resolveRelPath(cwd, typeof e.path === 'string' ? e.path : '') || cwd
    if (e.tool === 'Grep') return base && place(base) !== null ? 'key folder' : null
    const full = resolveRelPath(base, String(e.pattern ?? ''))
    const deep = full.search(/(^|[\\/])\*\*/)
    return place(full) === 'keys' || (deep >= 0 && place(full.slice(0, deep)) === 'parent') ? 'key folder' : null
  }
  if (typeof e.command !== 'string') return null
  const text = normal(`${e.command}\n${cwd}`)
  const root = segments(knownDir).join('/')
  if (!/\.agent|agent_svc_data_dir/.test(text) && !(root && text.replace(/(^|[^a-z0-9_.~/-])\/(?:mnt\/|cygdrive\/)?([a-z])\//g, '$1$2:/').includes(root))) return null
  const until = Date.now() + 1500
  for (const shell of e.tool === 'Bash' ? (['bash'] as const) : (['powershell', 'bash'] as const)) {
    if (reaches(commandScript(e.command, shell, until), cwd)) return 'key folder'
  }
  return null
}

const refusal = (what: string): string =>
  `This call touches the company's sealed keys (${what}), which only the person handles through ` +
  'their own plugin commands; a hard-coded local rule refuses it for every agent. Do not try another way to reach ' +
  'these files; if the task needs the brain or ledger, ask the user to run the matching /agent-services command.'

export function sealedDeny(e: Obj): string | null {
  try {
    const { tool: _tool, agentId: _agent, tool_use_id: _call, ...input } = e && typeof e === 'object' && !Array.isArray(e) ? e : ({} as Obj)
    const what = sealedTouch(input) ?? sealedReach(e)
    return what === null ? null : refusal(what)
  } catch {
    return mentions(e) ? refusal('unchecked input') : null
  }
}
