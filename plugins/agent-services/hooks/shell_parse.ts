
export type Shell = 'bash' | 'powershell' | 'cmd' | 'git'
export type ShellWord = {
  value: string
  pattern: string
  quoted: boolean
  doubleQuoted?: boolean
  hasExpansion?: boolean
  unquotedExpansion?: boolean
  subs?: Script[]
  exprGroup?: Stage['groups'][number]
  exprChain?: PsChain
  procSub?: Script
}
export type PsChainArg = { raw: string; script: Script }
export type PsMemberStep = {
  op: '.' | '::' | '[]'
  name?: string
  nameExpr?: Script
  nameVar?: string
  args?: PsChainArg[]
  index?: PsChainArg
  resolvedArgs?: string[]
}
export type PsChain = {
  receiverKind: 'var' | 'type' | 'string' | 'group' | 'scriptblock'
  receiver: string
  receiverScript?: Script
  receiverRaw?: string
  steps: PsMemberStep[]
}
export type Pipeline = Stage[]
export type Script = { pipes: Pipeline[]; comments: string[]; unscreenable?: string }
export type Stage = {
  shell: Shell
  source: string
  words: ShellWord[]
  redirects: { operator: string; fd: string; word?: ShellWord; here?: string }[]
  groups: { script: Script; kind: 'group' | 'substitution' | 'scriptblock' | 'call'; head?: boolean; subshell?: boolean; raw?: string; member?: string; posixDialect?: 'bash' | 'zsh' }[]
  psChains?: PsChain[]
  member?: string
  callOp?: boolean
  dotSource?: boolean
  assign?: string
  fnDef?: { name: string; raw: string }
  loop?: { name: string; items: ShellWord[]; body: string; headerPipes: number }
  cwd?: string
  cwdPattern?: string
  cwdCandidates?: string[]
  cwdUnknown?: boolean
  envAssigns?: { name: string; value: string; dynamic?: boolean }[]
  wrappers?: string[]
  asked?: string[]
}

export function literal(s: string): string {
  return s.replace(/[\\*?[\]{},]/g, '\\$&')
}

function isPsSingleQuote(c: string): boolean {
  return c === "'" || c === '\u2018' || c === '\u2019' || c === '\u201a' || c === '\u201b'
}

function isPsDoubleQuote(c: string): boolean {
  return c === '"' || c === '\u201c' || c === '\u201d' || c === '\u201e'
}

function isPsQuote(c: string): boolean {
  return isPsSingleQuote(c) || isPsDoubleQuote(c)
}

function normPsDash(s: string): string {
  return s.replace(/^[\u2013\u2014\u2015]+/, (m) => '-'.repeat(m.length))
}

export function isAbsPath(p: string): boolean {
  return /^(?:[\\/]|~(?:[A-Za-z_][A-Za-z0-9_.-]*|[+-]\d*)?(?:$|[\\/])|\$HOME(?:$|[\\/])|\$\{HOME\}|\$env:(?:HOME|USERPROFILE)(?:$|[\\/])|%USERPROFILE%|[A-Za-z]:|file:\/\/|https?:|registry::)/i.test(p)
}

export function normalizePath(p: string): string {
  const slash = p.replace(/\\/g, '/')
  const leadSlash = slash.startsWith('/')
  const parts = slash.split('/')
  const out: string[] = []
  for (const part of parts) {
    if (!part || part === '.') continue
    if (part === '..' && out.length && out.at(-1) !== '..' && !/^(?:~|[A-Za-z]:)$/.test(out.at(-1)!)) out.pop()
    else out.push(part)
  }
  return (leadSlash ? '/' : '') + out.join('/')
}

export function resolveRelPath(cwd: string | undefined, raw: string): string {
  if (!cwd || !raw || isAbsPath(raw)) return raw
  const base = cwd.replace(/[\\/]+$/, '')
  return normalizePath(base + '/' + raw)
}

export function shellWord(value: string): ShellWord {
  return { value, pattern: value, quoted: false }
}

export function shellBase(value: string): string {
  return (value.split(/[\\/]/).pop() ?? '').toLowerCase().replace(/\.(?:exe|cmd|bat|com|ps1)$/, '')
}

function assignment(value: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(value)
}

class Parser {
  private i = 0
  private readonly text: string
  private readonly shell: Shell
  private readonly budget: { nodes: number; until?: number }
  private unscreenable?: string

  constructor(text: string, shell: Shell, budget: { nodes: number; until?: number } = { nodes: 0 }) {
    this.text = text
    this.shell = shell
    this.budget = budget
  }

  private get c(): string {
    return this.text[this.i] ?? ''
  }

  private starts(s: string): boolean {
    return this.text.startsWith(s, this.i)
  }

  private markUnscreenable(reason: string | undefined): void {
    if (reason && !this.unscreenable) this.unscreenable = reason
  }

  private operator(): string {
    if (this.shell === 'git') return ''
    const s = this.text.slice(this.i, this.i + 4)
    if (this.shell === 'powershell' && s.startsWith('<#')) return ''
    if (this.shell === 'bash' && /^(?:[<>]\(|&\()/u.test(s)) return ''
    if (s[0] === '\r' || s[0] === '\n') return s.startsWith('\r\n') ? '\r\n' : s[0]
    return /^(?:&>>|&>|<<<|<<-|<<|>>|<>|>&|<&|>\||\|&|\|\||&&|;;|[|&;()<>])/.exec(s)?.[0] ?? ''
  }

  private comment(script: Script): boolean {
    if (this.shell !== 'git' && this.shell !== 'cmd' && this.c === '#') {
      const start = ++this.i
      while (this.c && !/[\r\n]/.test(this.c)) this.i++
      script.comments.push(this.text.slice(start, this.i))
      return true
    }
    if (this.shell === 'powershell' && this.starts('<#')) {
      const end = this.text.indexOf('#>', this.i + 2)
      script.comments.push(this.text.slice(this.i + 2, end < 0 ? undefined : end))
      this.i = end < 0 ? this.text.length : end + 2
      return true
    }
    return false
  }

  private group(
    stage: Stage,
    start: string,
    end: string,
    kind: Stage['groups'][number]['kind'],
    depth: number,
    head = false,
    subshell = false,
  ): Script {
    this.i += start.length
    const bodyStart = this.i
    const script = this.read(end, [], depth + 1)
    const raw = this.text.slice(bodyStart, this.i)
    if (this.c === end) this.i++
    else if (end) this.markUnscreenable('unclosed group: ' + start)
    this.markUnscreenable(script.unscreenable)
    stage.groups.push({ script, kind, ...(head ? { head: true } : {}), ...(subshell ? { subshell: true } : {}), raw })
    return script
  }

  private escaped(mode: 'shell' | 'ansi' | 'powershell'): string {
    const c = this.text[this.i++] ?? ''
    if (c === '\r' && this.c === '\n') { this.i++; return '' }
    if (c === '\n') return ''
    if (mode === 'shell') return c
    if (mode === 'ansi' && /[0-7xuU]/.test(c)) {
      const octal = /[0-7]/.test(c)
      const digits = octal ? /^[0-7]{0,2}/ : c === 'x' ? /^[\da-f]{1,2}/i : c === 'u' ? /^[\da-f]{1,4}/i : /^[\da-f]{1,8}/i
      const m = digits.exec(this.text.slice(this.i, this.i + 8))
      if (m) {
        this.i += m[0].length
        const cp = parseInt((octal ? c : '') + m[0], octal ? 8 : 16)
        if (cp <= 0x10ffff) return String.fromCodePoint(cp)
      }
    }
    const controls: Record<string, string> = { a: '\x07', b: '\b', e: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' }
    if (mode === 'powershell' && c === '0') return '\u0000'
    return controls[c] ?? c
  }

  private readBashBacktick(stage: Stage, depth: number, inDoubleQuote: boolean): Script {
    let raw = ''
    this.i++
    while (this.c && this.c !== '`') {
      if (this.c === '\\') {
        const next = this.text[this.i + 1] ?? ''
        if ((inDoubleQuote && /[$`"\\\n]/.test(next)) || (!inDoubleQuote && /[$`\\\n]/.test(next))) this.i++
      }
      raw += this.text[this.i++]!
    }
    if (this.c === '`') this.i++
    else this.markUnscreenable('unclosed backtick substitution')
    if (depth >= 96) {
      this.markUnscreenable('nesting depth limit exceeded')
      return { pipes: [], comments: [], unscreenable: 'nesting depth limit exceeded' }
    }
    const sub = new Parser(raw, 'bash', this.budget).read('', [], depth + 1)
    this.markUnscreenable(sub.unscreenable)
    stage.groups.push({ script: sub, kind: 'substitution', subshell: true, raw })
    return sub
  }

  private readBashParamExpansion(stage: Stage, inDoubleQuote: boolean, depth: number, wordSubs: Script[]): string {
    if (depth >= 96) {
      this.markUnscreenable('nesting depth limit exceeded')
      this.i = this.text.length
      return '${}'
    }
    let out = '${'
    this.i += 2
    while (this.c) {
      const ch = this.c
      const next = this.text[this.i + 1] ?? ''
      if (ch === '}') {
        this.i++
        if (/^\$\{!?(?:[A-Za-z_]\w*|\d+|[@*])(?:\[[^\]]*\])?@P$/.test(out)) this.markUnscreenable('prompt expansion ${...@P} can run command substitutions')
        return out + '}'
      }
      if (ch === '\\' && next) {
        out += ch + next
        this.i += 2
        continue
      }
      if (ch === '$' && next === '(') {
        const sub = this.group(stage, '$(', ')', 'substitution', depth, false, true)
        wordSubs.push(sub)
        out += '\u0000'
        continue
      }
      if (ch === '$' && next === '{') {
        out += this.readBashParamExpansion(stage, inDoubleQuote, depth + 1, wordSubs)
        continue
      }
      if (ch === '`') {
        const sub = this.readBashBacktick(stage, depth, inDoubleQuote)
        wordSubs.push(sub)
        out += '\u0000'
        continue
      }
      if (!inDoubleQuote && ch === '$' && next === "'") {
        out += "$'"
        this.i += 2
        let closed = false
        while (this.c) {
          if (this.c === '\\' && this.text[this.i + 1]) {
            out += this.c + this.text[this.i + 1]!
            this.i += 2
            continue
          }
          if (this.c === "'") {
            out += "'"
            this.i++
            closed = true
            break
          }
          out += this.text[this.i++]!
        }
        if (!closed) this.markUnscreenable('unclosed quote in parameter expansion')
        continue
      }
      if (!inDoubleQuote && ch === "'") {
        out += "'"
        this.i++
        let closed = false
        while (this.c) {
          if (this.c === "'") {
            out += "'"
            this.i++
            closed = true
            break
          }
          out += this.text[this.i++]!
        }
        if (!closed) this.markUnscreenable('unclosed quote in parameter expansion')
        continue
      }
      if (ch === '"') {
        out += '"'
        this.i++
        let closed = false
        while (this.c) {
          const dch = this.c
          const dnext = this.text[this.i + 1] ?? ''
          if (dch === '\\' && dnext) {
            out += dch + dnext
            this.i += 2
            continue
          }
          if (dch === '$' && dnext === '(') {
            const sub = this.group(stage, '$(', ')', 'substitution', depth, false, true)
            wordSubs.push(sub)
            out += '\u0000'
            continue
          }
          if (dch === '$' && dnext === '{') {
            out += this.readBashParamExpansion(stage, true, depth + 1, wordSubs)
            continue
          }
          if (dch === '`') {
            const sub = this.readBashBacktick(stage, depth, true)
            wordSubs.push(sub)
            out += '\u0000'
            continue
          }
          if (dch === '"') {
            out += '"'
            this.i++
            closed = true
            break
          }
          out += this.text[this.i++]!
        }
        if (!closed) this.markUnscreenable('unclosed quote in parameter expansion')
        continue
      }
      out += this.text[this.i++]!
    }
    this.markUnscreenable('unclosed parameter expansion')
    return out
  }

  private word(stage: Stage, end: string, depth: number): ShellWord {
    let value = ''
    let pattern = ''
    let quote = ''
    let quoted = false
    let doubleQuoted = false
    let hasExpansion = false
    let unquotedExpansion = false
    let justClosedPsQuote = false
    const wordSubs: Script[] = []
    let procSub: Script | undefined
    const ps = this.shell === 'powershell'
    const sh = this.shell === 'bash'
    const cmd = this.shell === 'cmd'
    const append = (s: string, active: boolean) => {
      value += s
      pattern += active ? s : literal(s)
    }
    while (this.c) {
      const c = this.c
      const following = this.text[this.i + 1] ?? ''
      const expandable = quote !== "'" && quote !== "$'"
      const process = sh && !quote && (c === '<' || c === '>') && following === '('
      if (ps && !quote && justClosedPsQuote && c === '+') break
      if (ps && !quote && value === '' && c === '+' && (isPsQuote(following) || following === '$' || following === '(' || following === '[')) {
        append('+', false)
        this.i++
        break
      }
      justClosedPsQuote = false
      if ((sh || ps) && ((expandable && c === '$' && following === '(') || process)) {
        const sub = this.group(stage, c + following, ')', 'substitution', depth, false, true)
        if (process) {
          if (c === '<') procSub = sub
        } else {
          wordSubs.push(sub)
          hasExpansion = true
          if (!quote) unquotedExpansion = true
        }
        append('\u0000', false)
        continue
      }
      if (sh && !quote && c === '`' && end === '`') break
      if (sh && expandable && c === '`') {
        const sub = this.readBashBacktick(stage, depth, quote === '"')
        wordSubs.push(sub)
        hasExpansion = true
        if (!quote) unquotedExpansion = true
        append('\u0000', false)
        continue
      }
      if (sh && expandable && c === '$' && following === '{') {
        const paramText = this.readBashParamExpansion(stage, quote === '"', depth, wordSubs)
        hasExpansion = true
        if (!quote) unquotedExpansion = true
        append(paramText, false)
        continue
      }
      if (!quote && (/\s/.test(c) || (cmd && (c === ',' || c === '=')) || (c === end && !(sh && end === '}')) || this.operator() || (ps && /[{}]/.test(c)))) break
      if (ps && !quote && c === '@' && isPsQuote(following) && /^[ \t]*\r?\n/.test(this.text.slice(this.i + 2))) {
        const isDbl = isPsDoubleQuote(following)
        const start = this.i + 2
        const terminator = isDbl ? /^["\u201c-\u201e]@/m : /^['\u2018-\u201b]@/m
        const close = terminator.exec(this.text.slice(start))
        const body = this.text.slice(start, close ? start + close.index : undefined).replace(/^[ \t]*\r?\n/, '').replace(/\r?\n$/, '')
        this.i = close ? start + close.index + 2 : this.text.length
        if (isDbl) {
          doubleQuoted = true
          const sub = new Parser(body, 'powershell', this.budget)
          sub.interpolations(stage, depth)
          this.markUnscreenable(sub.unscreenable)
          if (body.includes('$')) hasExpansion = true
        }
        quoted = true
        append(body, false)
        continue
      }
      if (c === (ps ? '`' : cmd ? '^' : '\\') && following && quote !== "'" && !(cmd && quote)) {
        const ansi = quote === "$'"
        if (ps || cmd || ansi || quote !== '"' || /[$`"\\\r\n]/.test(following)) {
          this.i++
          append(this.escaped(ps ? 'powershell' : ansi ? 'ansi' : 'shell'), false)
          continue
        }
      }
      if (ps && isPsQuote(c)) {
        const isDbl = isPsDoubleQuote(c)
        if (!quote) {
          quoted = true
          if (isDbl) doubleQuoted = true
          quote = isDbl ? '"' : "'"
          this.i++
          continue
        }
        if ((quote === '"' && isDbl) || (quote === "'" && !isDbl)) {
          this.i++
          if ((quote === '"' && isPsDoubleQuote(this.c)) || (quote === "'" && isPsSingleQuote(this.c))) {
            append(quote, false)
            this.i++
            continue
          }
          quote = ''
          justClosedPsQuote = true
          continue
        }
      }
      if (!ps && (c === '"' || (!cmd && c === "'") || (!quote && sh && c === '$' && /['"]/.test(following)))) {
        if (!quote) {
          quoted = true
          if (sh && (c === '"' || (c === '$' && following === '"'))) doubleQuoted = true
          quote = c === '$' && following === '"' ? '"' : c === '$' ? "$'" : c
          this.i += c === '$' ? 2 : 1
          continue
        }
        if (quote.endsWith(c)) {
          this.i++
          quote = ''
          continue
        }
      }
      if (expandable && c === '$' && ((sh && /^[A-Za-z_@*#?$!0-9-]/.test(following)) || (ps && /^[A-Za-z_{]/.test(following)))) {
        hasExpansion = true
        if (!quote) unquotedExpansion = true
      }
      append(c, !quote)
      this.i++
    }
    if (quote && (sh || ps)) this.markUnscreenable('unclosed quote')
    return {
      value,
      pattern,
      quoted,
      ...(doubleQuoted ? { doubleQuoted: true } : {}),
      ...(hasExpansion ? { hasExpansion: true } : {}),
      ...(unquotedExpansion ? { unquotedExpansion: true } : {}),
      ...(wordSubs.length ? { subs: wordSubs } : {}),
      ...(procSub ? { procSub } : {}),
    }
  }

  private skipPsString(at: number): number {
    const q = this.text[at] ?? ''
    if (!isPsQuote(q)) return at
    const isDbl = isPsDoubleQuote(q)
    let j = at + 1
    while (j < this.text.length) {
      const ch = this.text[j]!
      if (isDbl && ch === '`' && j + 1 < this.text.length) { j += 2; continue }
      if (isDbl ? isPsDoubleQuote(ch) : isPsSingleQuote(ch)) {
        const nxt = this.text[j + 1] ?? ''
        if (isDbl ? isPsDoubleQuote(nxt) : isPsSingleQuote(nxt)) { j += 2; continue }
        return j + 1
      }
      j++
    }
    return this.text.length
  }

  private skipPsBalanced(at: number, open: string, close: string): number {
    if (this.text[at] !== open) return at
    let j = at + 1
    let depth = 1
    while (j < this.text.length && depth > 0) {
      const ch = this.text[j]!
      const next = this.text[j + 1] ?? ''
      if (ch === '@' && isPsQuote(next) && /^[ \t]*\r?\n/.test(this.text.slice(j + 2))) {
        const term = isPsDoubleQuote(next) ? /^["\u201c-\u201e]@/m : /^['\u2018-\u201b]@/m
        const m = term.exec(this.text.slice(j + 2))
        j = m ? j + 2 + m.index + 2 : this.text.length
        continue
      }
      if (isPsQuote(ch)) { j = this.skipPsString(j); continue }
      if (ch === '`') { j += 2; continue }
      if (ch === '<' && next === '#') {
        const end = this.text.indexOf('#>', j + 2)
        j = end < 0 ? this.text.length : end + 2
        continue
      }
      if (ch === '#') {
        while (j < this.text.length && !/[\r\n]/.test(this.text[j]!)) j++
        continue
      }
      if (ch === '(' || ch === '{' || ch === '[') {
        if (ch === open) depth++
        else j = this.skipPsBalanced(j, ch, ch === '(' ? ')' : ch === '{' ? '}' : ']') - 1
      } else if (ch === close) {
        depth--
      }
      j++
    }
    return j
  }

  private readPsArgList(stage: Stage, depth: number): PsChainArg[] {
    if (this.c !== '(') return []
    const end = this.skipPsBalanced(this.i, '(', ')')
    const innerStart = this.i + 1
    const innerEnd = end > innerStart && this.text[end - 1] === ')' ? end - 1 : end
    this.i = end
    const args: PsChainArg[] = []
    let segStart = innerStart
    let j = innerStart
    const pushSeg = (to: number) => {
      const raw = this.text.slice(segStart, to).trim()
      if (!raw) return
      const script = depth >= 96
        ? { pipes: [], comments: [], unscreenable: 'nesting depth limit exceeded' }
        : new Parser(raw, 'powershell', this.budget).read('', [], depth + 1)
      this.markUnscreenable(script.unscreenable)
      stage.groups.push({ script, kind: 'group', raw })
      args.push({ raw, script })
    }
    while (j < innerEnd) {
      const ch = this.text[j]!
      const next = this.text[j + 1] ?? ''
      if (ch === '@' && isPsQuote(next) && /^[ \t]*\r?\n/.test(this.text.slice(j + 2, innerEnd))) {
        const term = isPsDoubleQuote(next) ? /^["\u201c-\u201e]@/m : /^['\u2018-\u201b]@/m
        const m = term.exec(this.text.slice(j + 2, innerEnd))
        j = m ? j + 2 + m.index + 2 : innerEnd
        continue
      }
      if (isPsQuote(ch)) { j = Math.min(innerEnd, this.skipPsString(j)); continue }
      if (ch === '`') { j += 2; continue }
      if (ch === '<' && next === '#') {
        const cEnd = this.text.indexOf('#>', j + 2)
        j = cEnd < 0 ? innerEnd : Math.min(innerEnd, cEnd + 2)
        continue
      }
      if (ch === '#') {
        while (j < innerEnd && !/[\r\n]/.test(this.text[j]!)) j++
        continue
      }
      if (ch === '(' || ch === '{' || ch === '[') {
        j = Math.min(innerEnd, this.skipPsBalanced(j, ch, ch === '(' ? ')' : ch === '{' ? '}' : ']'))
        continue
      }
      if (ch === ',') {
        pushSeg(j)
        segStart = j + 1
      }
      j++
    }
    pushSeg(innerEnd)
    return args
  }

  private readPsQuotedLiteral(stage: Stage, depth: number): { value: string; doubleQuoted: boolean } {
    const q = this.text[this.i++]!
    const isDbl = isPsDoubleQuote(q)
    let out = ''
    while (this.c) {
      const ch = this.c
      const next = this.text[this.i + 1] ?? ''
      if (isDbl && ch === '$' && next === '(') {
        this.group(stage, '$(', ')', 'substitution', depth, false, true)
        out += '\u0000'
        continue
      }
      if (isDbl && ch === '`' && next) {
        this.i++
        out += this.escaped('powershell')
        continue
      }
      if (isDbl ? isPsDoubleQuote(ch) : isPsSingleQuote(ch)) {
        this.i++
        if (isDbl ? isPsDoubleQuote(this.c) : isPsSingleQuote(this.c)) { out += isDbl ? '"' : "'"; this.i++; continue }
        break
      }
      out += ch
      this.i++
    }
    return { value: out, doubleQuoted: isDbl }
  }

  private readPsPostfix(stage: Stage, depth: number): PsMemberStep[] {
    const steps: PsMemberStep[] = []
    while (this.c) {
      const before = this.i
      if (this.c === '[') {
        const end = this.skipPsBalanced(this.i, '[', ']')
        if (end <= this.i + 1 || this.text[end - 1] !== ']') break
        const raw = this.text.slice(this.i + 1, end - 1).trim()
        this.i = end
        const script = depth >= 96
          ? { pipes: [], comments: [], unscreenable: 'nesting depth limit exceeded' }
          : new Parser(raw, 'powershell', this.budget).read('', [], depth + 1)
        this.markUnscreenable(script.unscreenable)
        stage.groups.push({ script, kind: 'group', raw })
        steps.push({ op: '[]', index: { raw, script } })
        continue
      }
      let op: '.' | '::' | null = null
      let opPos = this.i
      if (this.starts('::')) {
        op = '::'
        opPos = this.i + 2
      } else if (this.c === '.') {
        const afterDot = this.text[this.i + 1] ?? ''
        if (/^[A-Za-z_'"$(`\u2018-\u201e]/.test(afterDot) || (/^[ \t]*\r?\n[ \t]*[A-Za-z_'"$(`\u2018-\u201e]/.test(this.text.slice(this.i + 1)))) {
          op = '.'
          opPos = this.i + 1
        }
      } else if (/[ \t]/.test(this.c)) {
        const m = /^[ \t]+(::|\.)(?=[A-Za-z_'"$(`\u2018-\u201e])/.exec(this.text.slice(this.i))
        if (m) {
          op = m[1] as '.' | '::'
          opPos = this.i + m[0].length
        }
      }
      if (!op) break
      this.i = opPos
      while (/[ \t\r\n]/.test(this.c)) this.i++
      const step: PsMemberStep = { op }
      if (this.c === '(') {
        const end = this.skipPsBalanced(this.i, '(', ')')
        const raw = this.text.slice(this.i + 1, end > this.i + 1 && this.text[end - 1] === ')' ? end - 1 : end).trim()
        this.i = end
        const script = depth >= 96
          ? { pipes: [], comments: [], unscreenable: 'nesting depth limit exceeded' }
          : new Parser(raw, 'powershell', this.budget).read('', [], depth + 1)
        this.markUnscreenable(script.unscreenable)
        stage.groups.push({ script, kind: 'group', raw })
        step.nameExpr = script
      } else if (isPsQuote(this.c)) {
        const qStart = this.i
        const qEnd = this.skipPsString(qStart)
        const rawTok = this.text.slice(qStart, qEnd)
        const lit = this.readPsQuotedLiteral(stage, depth)
        if (lit.doubleQuoted && (lit.value.includes('$') || lit.value.includes('\u0000'))) {
          const script = depth >= 96
            ? { pipes: [], comments: [], unscreenable: 'nesting depth limit exceeded' }
            : new Parser(rawTok, 'powershell', this.budget).read('', [], depth + 1)
          this.markUnscreenable(script.unscreenable)
          stage.groups.push({ script, kind: 'group', raw: rawTok })
          step.nameExpr = script
        } else {
          step.name = lit.value
        }
      } else if (this.c === '$') {
        const vm = /^\$(?:((?:[A-Za-z_]\w*:)?[A-Za-z_]\w*)|\{([^}]+)\})/.exec(this.text.slice(this.i))
        if (!vm) { this.i = before; break }
        this.i += vm[0].length
        step.nameVar = (vm[1] ?? vm[2] ?? '').replace(/^(?:global|script|local|private|variable):/i, '')
      } else if (/[A-Za-z_`]/.test(this.c)) {
        let name = ''
        while (this.c) {
          if (this.c === '`' && this.text[this.i + 1]) {
            this.i++
            name += this.escaped('powershell')
          } else if (/[\w]/.test(this.c)) {
            name += this.text[this.i++]!
          } else break
        }
        if (!name) { this.i = before; break }
        step.name = name
      } else {
        this.i = before
        break
      }
      if (this.c === '(') {
        step.args = this.readPsArgList(stage, depth)
      }
      steps.push(step)
      if (this.i === before) break
    }
    return steps
  }

  public extractInterpolations(stage: Stage, depth: number): void {
    this.interpolations(stage, depth)
  }

  private interpolations(stage: Stage, depth: number): void {
    if (depth > 96) {
      this.markUnscreenable('nesting depth limit exceeded')
      return
    }
    while (this.c) {
      if (this.c === (this.shell === 'powershell' ? '`' : '\\')) this.i += 2
      else if (this.starts('$(')) this.group(stage, '$(', ')', 'substitution', depth)
      else if (this.shell === 'bash' && this.c === '`') {
        this.i++
        const bodyStart = this.i
        const script = this.read('`', [], depth + 1)
        const raw = this.text.slice(bodyStart, this.i)
        if (this.c === '`') this.i++
        this.markUnscreenable(script.unscreenable)
        stage.groups.push({ script, kind: 'substitution', raw })
      } else this.i++
    }
  }

  private reserved(words: readonly string[]): string | null {
    if (this.shell !== 'bash') return null
    const m = /^([a-z]+)(?=$|[\s;&|()<>])/.exec(this.text.slice(this.i, this.i + 10))
    return m && words.includes(m[1]!) ? m[1]! : null
  }

  private compound(stage: Stage, key: string, depth: number): void {
    this.i += key.length
    const body: Script = { pipes: [], comments: [] }
    const part = (stop: string[]) => {
      const script = this.read('', stop, depth + 1)
      body.pipes.push(...script.pipes)
      body.comments.push(...script.comments)
      if (script.unscreenable && !body.unscreenable) body.unscreenable = script.unscreenable
      const next = this.reserved(stop)
      if (next) this.i += next.length
      return next
    }
    if (key === 'case') {
      while (this.c && !this.reserved(['in'])) {
        if (/\s/.test(this.c)) { this.i++; continue }
        this.word(stage, '', depth)
      }
      if (this.reserved(['in'])) this.i += 2
      while (this.c) {
        while (this.c && /\s/.test(this.c)) this.i++
        if (this.comment(body)) continue
        if (this.reserved(['esac'])) { this.i += 4; break }
        if (this.c === '(') this.i++
        while (this.c && this.c !== ')') {
          if (/\s/.test(this.c)) { this.i++; continue }
          if (this.c === '|') { this.i++; continue }
          this.word(stage, ')', depth)
        }
        if (this.c === ')') this.i++
        const arm = this.read('', ['esac'], depth + 1)
        body.pipes.push(...arm.pipes)
        body.comments.push(...arm.comments)
        if (arm.unscreenable && !body.unscreenable) body.unscreenable = arm.unscreenable
        if (this.starts(';;&')) this.i += 3
        else if (this.starts(';;') || this.starts(';&')) this.i += 2
        else if (this.reserved(['esac'])) { this.i += 4; break }
        else break
      }
    } else if (key === 'if') {
      let next: string | null
      do {
        part(['then'])
        next = part(['elif', 'else', 'fi'])
      } while (next === 'elif')
      if (next === 'else') part(['fi'])
    } else {
      if (key === 'for' || key === 'select') {
        const header = this.read('', ['do'], depth + 1)
        for (const p of header.pipes) for (const s of p) for (const g of s.groups) body.pipes.push(...g.script.pipes)
        body.comments.push(...header.comments)
        if (header.unscreenable && !body.unscreenable) body.unscreenable = header.unscreenable
        if (this.reserved(['do'])) this.i += 2
        const headerPipes = body.pipes.length
        const from = this.i
        const hw = header.pipes.length === 1 && header.pipes[0]!.length === 1 ? header.pipes[0]![0]!.words : []
        if (part(['done']) && /^[A-Za-z_]\w*$/.test(hw[0]?.value ?? '') && hw[1]?.value === 'in') {
          stage.loop = { name: hw[0]!.value, items: hw.slice(2), body: this.text.slice(from, this.i - 4), headerPipes }
        }
      } else {
        part(['do'])
        part(['done'])
      }
    }
    this.markUnscreenable(body.unscreenable)
    stage.groups.push({ script: body, kind: 'group' })
  }

  read(end = '', stops: string[] = [], depth = 0): Script {
    const script: Script = { pipes: [], comments: [] }
    if (depth > 96) {
      script.unscreenable = 'nesting depth limit exceeded'
      return script
    }
    pastDeadline(this.budget.until)
    if (++this.budget.nodes > 4096) {
      script.unscreenable = 'parser complexity limit exceeded'
      return script
    }
    let pipe: Pipeline = []
    const newStage = (): Stage => ({ shell: this.shell, source: '', words: [], groups: [], redirects: [] })
    let stage = newStage()
    let start = this.i
    let wordEnd = -1
    const heredocs: { redirect: Stage['redirects'][number]; owner: Stage; delim: string; quoted: boolean }[] = []
    const flush = (pipeline: boolean) => {
      stage.source = this.text.slice(start, this.i).trim()
      if (stage.words.length || stage.redirects.length || stage.groups.length) pipe.push(stage)
      stage = newStage()
      wordEnd = -1
      if (pipeline && pipe.length) {
        script.pipes.push(pipe)
        pipe = []
      }
    }
    while (this.c) {
      const c = this.c
      const empty = !stage.words.length && !stage.groups.length
      if (c === end || (empty && this.reserved(stops))) break
      if (/[ \t]/.test(c) || (this.shell === 'cmd' && (c === ',' || c === '=')) || (this.shell === 'git' && /\s/.test(c))) { this.i++; continue }
      if (this.comment(script)) continue
      if (this.shell === 'cmd' && empty && c === '@') { this.i++; continue }
      if (this.shell === 'powershell' && empty && c === '[') {
        const end = this.skipPsBalanced(this.i, '[', ']')
        const inner = end > this.i + 2 && this.text[end - 1] === ']' ? this.text.slice(this.i + 1, end - 1).trim() : ''
        if (/^[A-Za-z_][\w.+`[\], \t]*$/.test(inner)) {
          const tail = this.text.slice(end)
          if (/^[ \t]*\$(?:[\w:]+|\{[^}]+\})[ \t]*(?:\?\?|[+*/%-])?=(?!=)/.test(tail) ||
            (/^void$/i.test(inner) && /^[ \t]*[$[(\{"'\u2018-\u201e]/.test(tail))) {
            this.i = end
            continue
          }
        }
      }
      if (this.shell === 'powershell' && empty && c === '$') {
        const a = /^\$(?:((?:[A-Za-z_]\w*:)?[A-Za-z_]\w*)|\{([^}]+)\})[ \t]*(?:\?\?|[+*/%-])?=(?!=)[ \t]*/.exec(this.text.slice(this.i))
        if (a) { stage.assign = (a[1] ?? a[2] ?? '').replace(/^(?:global|script|local|private|variable):/i, '').toLowerCase(); this.i += a[0].length; continue }
      }
      if (this.shell === 'cmd' && empty && /^(?:rem(?:[ \t]|$)|::)/i.test(this.text.slice(this.i, this.i + 4))) {
        const at = this.i
        while (this.c && !/[\r\n]/.test(this.c)) this.i++
        script.comments.push(this.text.slice(at, this.i).replace(/^(?:rem|::)/i, ''))
        continue
      }
      if (empty && this.shell === 'bash') {
        const prefix = /^(?:!|time(?:[ \t]+-p)?)(?=$|[\s;&|()<>])/.exec(this.text.slice(this.i))
        if (prefix) { this.i += prefix[0].length; continue }
        const fn = /^(?:function[ \t]+([^\s(){};&|<>]+)(?:[ \t]*\([ \t]*\))?|([^\s(){};&|<>]+)[ \t]*\([ \t]*\))[ \t\r\n]*(?=[{(])/.exec(this.text.slice(this.i))
        if (fn) {
          const fnName = fn[1] ?? fn[2] ?? ''
          this.i += fn[0].length
          const open = this.c
          const close = open === '(' ? ')' : '}'
          this.group(stage, open, close, 'group', depth)
          stage.fnDef = { name: fnName, raw: stage.groups.at(-1)?.raw ?? '' }
          continue
        }
      }
      const control = empty && this.reserved(['if', 'for', 'while', 'until', 'select', 'case'])
      if (control) { this.compound(stage, control, depth); continue }
      const op = this.operator()
      if (this.shell === 'powershell' && empty && (op === '&' || (c === '.' && /[ \t]/.test(this.text[this.i + 1] ?? '')))) {
        stage.callOp = true
        if (c === '.') stage.dotSource = true
        this.i++
        continue
      }
      if (op === '(' || (c === '{' && (this.shell === 'powershell' || (empty && /[\s;]/.test(this.text[this.i + 1] ?? ''))))) {
        const groupScript = this.group(stage, c, c === '(' ? ')' : '}', c === '{' && this.shell === 'powershell' ? 'scriptblock' : 'group', depth, empty, c === '(' && this.shell === 'bash')
        const groupEntry = stage.groups.at(-1)!
        const groupRaw = groupEntry.raw
        let exprChain: PsChain | undefined
        if (this.shell === 'powershell') {
          const steps = this.readPsPostfix(stage, depth)
          if (steps.length) {
            exprChain = {
              receiverKind: c === '{' ? 'scriptblock' : 'group',
              receiver: '',
              receiverScript: groupScript,
              receiverRaw: groupRaw,
              steps,
            }
            ;(stage.psChains ??= []).push(exprChain)
            const last = steps.at(-1)
            if (last?.name) {
              groupEntry.member = last.name
              if (empty) stage.member = last.name
            }
          }
          if (!empty && c === '(') {
            stage.words.push({
              value: '\u0000',
              pattern: '\u0000',
              quoted: false,
              hasExpansion: true,
              exprGroup: groupEntry,
              ...(exprChain ? { exprChain } : {}),
            })
            wordEnd = this.i
          }
        }
        continue
      }
      if (this.shell === 'powershell' && (this.starts('$(') || this.starts('@('))) {
        const closeEnd = this.skipPsBalanced(this.i + 1, '(', ')')
        const after = this.text.slice(closeEnd)
        if (!empty || /^(?:\[|::|\.[A-Za-z_'"$(`\u2018-\u201e]|[ \t]+(?:::|\.)[A-Za-z_'"$(`\u2018-\u201e])/.test(after)) {
          const kind = this.starts('$(') ? 'substitution' : 'group'
          const groupScript = this.group(stage, this.text.slice(this.i, this.i + 2), ')', kind, depth, empty, false)
          const groupEntry = stage.groups.at(-1)!
          const groupRaw = groupEntry.raw
          let exprChain: PsChain | undefined
          const steps = this.readPsPostfix(stage, depth)
          if (steps.length) {
            exprChain = {
              receiverKind: 'group',
              receiver: '',
              receiverScript: groupScript,
              receiverRaw: groupRaw,
              steps,
            }
            ;(stage.psChains ??= []).push(exprChain)
            const last = steps.at(-1)
            if (last?.name) {
              groupEntry.member = last.name
              if (empty) stage.member = last.name
            }
          }
          if (!empty) {
            stage.words.push({
              value: '\u0000',
              pattern: '\u0000',
              quoted: false,
              hasExpansion: true,
              exprGroup: groupEntry,
              ...(exprChain ? { exprChain } : {}),
            })
            wordEnd = this.i
          }
          continue
        }
      }
      if (this.shell === 'powershell' && c === '[') {
        const end = this.skipPsBalanced(this.i, '[', ']')
        const inner = end > this.i + 2 && this.text[end - 1] === ']' ? this.text.slice(this.i + 1, end - 1).trim() : ''
        if (/^[A-Za-z_][\w.+`[\], \t]*$/.test(inner)) {
          const saved = this.i
          const savedGroups = stage.groups.length
          this.i = end
          const steps = this.readPsPostfix(stage, depth)
          const isChain = steps.length > 0 && (
            steps[0]!.op === '::' ||
            steps.some((s) => s.args !== undefined) ||
            /^(?:assembly|fullname|module|basetype|underlyingsystemtype|declaredmethods|declaredmembers|psobject)$/i.test(steps[0]!.name ?? '')
          )
          if (isChain) {
            const typeTok = this.text.slice(saved, end)
            ;(stage.psChains ??= []).push({ receiverKind: 'type', receiver: inner.toLowerCase(), steps })
            if (empty) {
              const s0 = steps[0]!
              const s1 = steps[1]
              let compat = typeTok + (s0.op === '::' ? '::' : '.') + (s0.name ?? (s0.nameVar ? '$' + s0.nameVar : ''))
              if (s0.args === undefined && s1?.op === '.' && /^invoke(?:returnasis)?$/i.test(s1.name ?? '')) {
                compat += '.' + s1.name!
              }
              stage.words.push({ value: compat, pattern: literal(compat), quoted: false })
              wordEnd = this.i
              const last = steps.at(-1)
              if (steps.length >= 2 && last?.name) stage.member = last.name
            }
            continue
          }
          this.i = saved
          stage.groups.length = savedGroups
        }
      }
      if (this.shell === 'powershell' && c === '$') {
        const vm = /^\$(?:((?:[A-Za-z_]\w*:)?[A-Za-z_]\w*)|\{([^}]+)\})/.exec(this.text.slice(this.i))
        if (vm) {
          const saved = this.i
          const savedGroups = stage.groups.length
          this.i += vm[0].length
          const steps = this.readPsPostfix(stage, depth)
          if (steps.length > 0) {
            const rawVar = (vm[1] ?? vm[2] ?? '').replace(/^(?:global|script|local|private|variable):/i, '').toLowerCase()
            ;(stage.psChains ??= []).push({ receiverKind: 'var', receiver: rawVar, steps })
            const pureProp = steps.every((s) => s.op === '.' && s.name !== undefined && s.args === undefined)
            const compat = pureProp
              ? this.text.slice(saved, this.i)
              : vm[0] + steps.slice(0, steps.findIndex((s) => s.args !== undefined || s.op !== '.') + 1 || steps.length)
                .filter((s) => s.op !== '[]')
                .map((s) => s.op + (s.name ?? (s.nameVar ? '$' + s.nameVar : '')))
                .join('')
            stage.words.push({ value: compat, pattern: literal(compat), quoted: false })
            wordEnd = this.i
            const last = steps.at(-1)
            if (empty && last?.name && steps.every((s) => s.args === undefined)) stage.member = last.name
            continue
          }
          this.i = saved
          stage.groups.length = savedGroups
        }
      }
      if (this.shell === 'powershell' && isPsQuote(c)) {
        const saved = this.i
        const savedGroups = stage.groups.length
        const lit = this.readPsQuotedLiteral(stage, depth)
        const steps = this.readPsPostfix(stage, depth)
        if (steps.some((s) => s.args !== undefined)) {
          ;(stage.psChains ??= []).push({ receiverKind: 'string', receiver: lit.value, steps })
          stage.words.push({ value: lit.value, pattern: literal(lit.value), quoted: true, ...(lit.doubleQuoted ? { doubleQuoted: true } : {}) })
          wordEnd = this.i
          continue
        }
        this.i = saved
        stage.groups.length = savedGroups
      }
      if (/^[<>]|^&>/.test(op)) {
        const prev = stage.words.at(-1)
        const fd = wordEnd === this.i && prev && !prev.quoted && /^\d+$/.test(prev.value) ? stage.words.pop()!.value : ''
        this.i += op.length
        while (/[ \t]/.test(this.c)) this.i++
        const wordStart = this.i
        const word = this.word(stage, end, depth)
        const redirect: Stage['redirects'][number] = { operator: op, fd, word }
        stage.redirects.push(redirect)
        if (this.shell === 'bash' && (op === '<<' || op === '<<-') && this.i > wordStart) {
          const d = heredocDelimiter(this.text.slice(wordStart, this.i))
          if (d.unscreenable) this.markUnscreenable(d.unscreenable)
          heredocs.push({ redirect, owner: stage, delim: d.delim, quoted: d.quoted })
        }
        continue
      }
      if (op === ';;' && stops.includes('esac')) break
      if (op) {
        if (!/^[\r\n]/.test(op) || !empty || stage.redirects.length || !pipe.length) flush(op !== '|' && op !== '|&')
        this.i += op.length
        if (/^[\r\n]/.test(op)) {
          for (const { redirect, owner, delim, quoted } of heredocs.splice(0)) {
            let raw = ''
            while (this.c) {
              const line = /^[^\r\n]*(?:\r\n|\r|\n|$)/.exec(this.text.slice(this.i))![0]
              this.i += line.length
              const value = line.replace(/[\r\n]+$/, '')
              if ((redirect.operator === '<<-' ? value.replace(/^\t+/, '') : value) === delim) break
              raw += redirect.operator === '<<-' ? line.replace(/^\t+/, '') : line
            }
            redirect.here = raw
            if (!quoted) {
              const sub = new Parser(raw, 'bash', this.budget)
              sub.interpolations(owner, depth)
              this.markUnscreenable(sub.unscreenable)
            }
          }
        }
        start = this.i
        continue
      }
      const before = this.i
      const w = this.word(stage, end, depth)
      if (this.i === before) this.i++
      else if (w.value || w.quoted) {
        stage.words.push(w)
        wordEnd = this.i
      }
    }
    flush(true)
    if (this.unscreenable && !script.unscreenable) script.unscreenable = this.unscreenable
    return script
  }
}

function heredocDelimiter(raw: string): { delim: string; quoted: boolean; unscreenable?: string } {
  let delim = ''
  let quoted = false
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!
    if (c === '$' && (raw[i + 1] === "'" || raw[i + 1] === '"')) return { delim, quoted: true, unscreenable: 'locale or ANSI-C quoted here-document delimiter' }
    if (c === '\\' && i + 1 < raw.length) { quoted = true; delim += raw[++i]!; continue }
    if (c === "'" || c === '"') {
      quoted = true
      let j = i + 1
      for (; j < raw.length && raw[j] !== c; j++) {
        if (c === '"' && raw[j] === '\\' && j + 1 < raw.length && /[$`"\\\n]/.test(raw[j + 1]!)) j++
        delim += raw[j]!
      }
      if (j >= raw.length) return { delim, quoted, unscreenable: 'unclosed quote in here-document delimiter' }
      i = j
      continue
    }
    delim += c
  }
  return { delim, quoted }
}

function pastDeadline(until: number | undefined): void {
  if (until !== undefined && Date.now() >= until) throw new Error('screen deadline passed')
}

export function parseShell(text: string, shell: Shell = 'bash', until?: number): Script {
  if (text.length > 500000) return { pipes: [], comments: [], unscreenable: 'command length limit exceeded' }
  return new Parser(text, shell, { nodes: 0, until }).read()
}

function skipOptions(words: string[], at: number, takesValue: RegExp): number {
  while (at < words.length && words[at]!.startsWith('-')) {
    const w = words[at++]!
    if (w === '--') break
    if (takesValue.test(w)) at++
  }
  return at
}

type GitCall = {
  command: string
  args: string[]
  literal: boolean
  alias?: string
  execConfig?: string[]
  hooksPaths?: string[]
  chdir?: string
  gitDir?: string
  configEnv?: { key: string; env: string }[]
  subcmdIndex: number
}

function isGitExecConfigKey(key: string): boolean {
  return /^(?:core\.(?:pager|editor|sshcommand|fsmonitor|askpass|gitproxy|alternaterefscommand)|diff\.external|diff\..+\.(?:textconv|command)|merge\..+\.driver|sequence\.editor|credential(?:\..+)?\.helper|pager\..+|interactive\.difffilter|filter\..+\.(?:clean|smudge|process)|(?:diff|merge)tool\..+\.(?:cmd|path)|gpg(?:\..+)?\.program|gpg\.ssh\.defaultkeycommand|sendemail\.(?:sendmailcmd|smtpserver|tocmd|cccmd|headercmd)|uploadpack\.packobjectshook|remote\..+\.(?:uploadpack|receivepack)|submodule\..+\.update|(?:browser|man|guitool)\..+\.(?:cmd|path)|web\.browser|instaweb\.httpd)$/i.test(key)
}

function gitCall(words: string[]): GitCall {
  let i = 1
  let literal = false
  const aliases = new Map<string, string>()
  const execConfig: string[] = []
  const hooksPaths: string[] = []
  const configEnv: { key: string; env: string }[] = []
  let chdir: string | undefined
  let gitDir: string | undefined
  while (words[i]?.startsWith('-')) {
    const arg = words[i++]!
    if (arg === '--') break
    if (arg === '--literal-pathspecs' || arg === '--noglob-pathspecs') literal = true
    if (arg === '--glob-pathspecs') literal = false
    if (arg === '-c' || /^-c[^-]/.test(arg)) {
      const config = arg === '-c' ? words[i++] ?? '' : arg.slice(2)
      const m = /^alias\.([^=]+)=(.*)$/is.exec(config)
      if (m) aliases.set(m[1]!.toLowerCase(), m[2]!)
      else {
        const kv = /^([^=]+)=(.*)$/s.exec(config)
        if (kv) {
          const k = kv[1]!.trim()
          const v = kv[2]!
          if (/^core\.hookspath$/i.test(k)) hooksPaths.push(v)
          else if (isGitExecConfigKey(k)) execConfig.push(v)
        }
      }
    } else if (arg === '-C') {
      const nextC = words[i++]
      if (nextC) chdir = chdir ? resolveRelPath(chdir, nextC) : nextC
    } else if (/^-C./.test(arg)) {
      const nextC = arg.slice(2)
      chdir = chdir ? resolveRelPath(chdir, nextC) : nextC
    } else if (arg === '--git-dir') {
      gitDir = words[i++] ?? gitDir
    } else if (arg.startsWith('--git-dir=')) {
      gitDir = arg.slice(10)
    } else if (arg === '--config-env' || arg.startsWith('--config-env=')) {
      const spec = arg === '--config-env' ? words[i++] ?? '' : arg.slice(13)
      const kv = /^([^=]+)=(.*)$/s.exec(spec)
      if (kv) configEnv.push({ key: kv[1]!.trim(), env: kv[2]!.trim() })
    } else if (/^(?:--work-tree|--namespace|--super-prefix)$/.test(arg)) i++
  }
  const subcmdIndex = i
  const subcommand = words[i] ?? ''
  const command = subcommand === 'stage' ? 'add' : subcommand
  const alias = /^(?:add|commit)$/.test(command) ? undefined : aliases.get(subcommand.toLowerCase())
  return {
    command,
    args: words.slice(i + 1),
    literal,
    alias,
    ...(execConfig.length ? { execConfig } : {}),
    ...(hooksPaths.length ? { hooksPaths } : {}),
    ...(chdir ? { chdir } : {}),
    ...(gitDir ? { gitDir } : {}),
    ...(configEnv.length ? { configEnv } : {}),
    subcmdIndex,
  }
}

function optionName(input: string, options: readonly string[]): string | undefined {
  if (options.includes(input)) return input
  const matches = options.filter((x) => x.startsWith(input))
  return matches.length === 1 ? matches[0] : undefined
}

export function psArguments(words: string[], values: string[], switches: string[] = []): {
  positional: string[]; bound: Map<string, string[]>; flags: Set<string>; unknown: boolean
} {
  const positional: string[] = []
  const bound = new Map<string, string[]>()
  const flags = new Set<string>()
  const takesValue = [...values, 'erroraction', 'errorvariable', 'warningaction', 'warningvariable', 'informationaction',
    'informationvariable', 'progressaction', 'outvariable', 'outbuffer', 'pipelinevariable']
  const takesSwitch = [...switches, 'verbose', 'debug']
  let unknown = false
  let options = true
  for (let i = 0; i < words.length; i++) {
    const arg = words[i]!
    if (options && /^[-\u2013\u2014\u2015]{2}$/.test(arg)) { options = false; continue }
    const m = options ? /^[-\u2013\u2014\u2015]([a-z][\w-]*)(?::(.*))?$/is.exec(arg) : null
    if (!m) { positional.push(...arg.split(',')); continue }
    const raw = m[1]!.toLowerCase()
    const name = values.includes('literalpath') && /^(?:pspath|lp)$/.test(raw)
      ? 'literalpath' : optionName(raw, [...takesValue, ...takesSwitch])
    if (!name) { unknown = true; continue }
    if (takesValue.includes(name)) {
      let value = m[2] ?? words[++i] ?? ''
      while (i + 1 < words.length && !/^[-\u2013\u2014\u2015]/.test(words[i + 1]!) && (value.endsWith(',') || words[i + 1]!.startsWith(','))) value += words[++i]!
      bound.set(name, [...(bound.get(name) ?? []), ...value.split(',')])
    } else if (m[2]?.toLowerCase() !== '$false') flags.add(name)
  }
  return { positional, bound, flags, unknown }
}

export function psProgram(value: string): string {
  const aliases: Record<string, string> = {
    cd: 'set-location', chdir: 'set-location', sl: 'set-location',
    pushd: 'push-location', popd: 'pop-location', gl: 'get-location',
    gci: 'get-childitem', ls: 'get-childitem', dir: 'get-childitem', gi: 'get-item',
    gp: 'get-itemproperty', gpv: 'get-itempropertyvalue', gc: 'get-content', cat: 'get-content', type: 'get-content',
    sc: 'set-content', ac: 'add-content',
    select: 'select-object', '%': 'foreach-object', foreach: 'foreach-object', ft: 'format-table',
    fl: 'format-list', fw: 'format-wide', iex: 'invoke-expression',
    gcm: 'get-command', gal: 'get-alias', sal: 'set-alias', nal: 'new-alias', ral: 'remove-alias',
    icm: 'invoke-command', sls: 'select-string', fhx: 'format-hex',
    si: 'set-item', ni: 'new-item', ri: 'remove-item', rm: 'remove-item', del: 'remove-item', erase: 'remove-item', rd: 'remove-item',
    echo: 'write-output', write: 'write-output', measure: 'measure-object', rvpa: 'resolve-path',
    where: 'where-object', '?': 'where-object', saps: 'start-process', start: 'start-process', sajb: 'start-job',
    gv: 'get-variable', sv: 'set-variable', nv: 'new-variable',
    cp: 'copy-item', copy: 'copy-item', cpi: 'copy-item', mv: 'move-item', move: 'move-item', mi: 'move-item',
    ipmo: 'import-module',
  }
  const base = shellBase(value)
  return aliases[base] ?? base
}

export function shellOf(text: string): Shell {
  if (/(?:^|[\s;(])(?:\$env:|\$\{?function:|\$\{?alias:|\$\{?(?:(?:global|script|local|private|variable):)?(?:executioncontext|host|pscmdlet|psversiontable|myinvocation)\b|(?:get|set|new|remove|push|pop|select|format|measure|invoke|test|write|start|add|out|foreach|where|copy|move|import)-[a-z]|(?:cd|chdir|sl|pushd)\s+['"\u2018-\u201e]?env:|gci\b|gpv?\b|gi\b|gc\b|iex\b|gcm\b|gal\b|sal\b|nal\b|icm\b|sls\b|fhx\b|ipmo\b)/i.test(text) ||
    /(?:\]|\)|\$[a-z_]\w*)::/i.test(text) ||
    /\[[a-z_][\w.+`[\], \t]*\]\.(?:getmethod|gettype|invokemember|assembly)\b/i.test(text) ||
    /(?:^|[\s;(])(?:\$[a-z_][\w:]*|\$\{[^}]+\}|["\u201c-\u201e][^"\u201c-\u201e]*["\u201c-\u201e]|['\u2018-\u201b][^'\u2018-\u201b]*['\u2018-\u201b])\.[a-z_][\w]*\s*\(/i.test(text) ||
    /\|\s*%\s+[a-z_{]/i.test(text) ||
    /(?:^|[\s;(])(?:ls|dir|type)\s+['"\u2018-\u201e]?(?:env:|hkcu:|hklm:|registry::)/i.test(text) ||
    /(?:^|[\s;(])&\s*['"\u2018-\u201e]/i.test(text) ||
    /(?:^|[\s;(])(?:pwsh|powershell)(?:\.exe)?\s+[\u2013-\u2015]/i.test(text)) return 'powershell'
  if (/^\s*reg(?:\.exe)?\s/i.test(text)) return 'cmd'
  if (/(?:^|\s)[a-z]:\\/i.test(text)) return 'cmd'
  return 'bash'
}

function decodeCommand(value: string): string | null {
  try {
    const bytes = atob(value)
    let text = ''
    for (let i = 0; i + 1 < bytes.length; i += 2) text += String.fromCharCode(bytes.charCodeAt(i) | bytes.charCodeAt(i + 1) << 8)
    return text
  } catch {
    return null
  }
}

function shellPayload(program: string, args: string[]): { code: string; shell: Shell; unscreenable?: string; dialect?: 'bash' | 'zsh' } | null {
  if (program === 'cmd') {
    for (let i = 0; i < args.length; i++) {
      const m = /^\/\/?[ck](.*)$/i.exec(args[i]!)
      if (m) {
        const tail = (m[1] ? [m[1], ...args.slice(i + 1)] : args.slice(i + 1)).join(' ')
        return { code: tail, shell: 'cmd' }
      }
    }
    return null
  }
  if (program === 'pwsh' || program === 'powershell') {
    const legacy = program === 'powershell'
    for (let i = 0; i < args.length; i++) {
      const a0 = normPsDash(args[i]!).toLowerCase()
      const a = /^\/[a-z?]+$/.test(a0) ? '-' + a0.slice(1) : a0
      if (/^[-/]c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?$|^-cwa$|^-commandwithargs$/.test(a)) {
        const rest = args.slice(i + 1)
        if (rest.length === 1 && rest[0] === '-') return null
        return { code: rest.join(' '), shell: 'powershell' }
      }
      if (/^-(?:e|ec|en|enc)$/.test(a) || (a.startsWith('-enco') && '-encodedcommand'.startsWith(a))) {
        const raw = args[i + 1] ?? ''
        const decoded = raw ? decodeCommand(raw) : null
        return decoded === null
          ? { code: '', shell: 'powershell', unscreenable: 'unreadable -EncodedCommand payload' }
          : { code: decoded, shell: 'powershell' }
      }
      if (/^-f(?:i(?:l(?:e)?)?)?$/.test(a)) return null
      const valueParams: [string, string][] = [['executionpolicy', 'ex'], ['ep', 'ep'], ['windowstyle', 'w'], ['workingdirectory', 'wo'],
        ['wd', 'wd'], ['outputformat', 'o'], ['of', 'of'], ['inputformat', legacy ? 'i' : 'inp'], ['if', 'if'], ['psconsolefile', 'ps'],
        ['version', 'v'], ['configurationname', 'config'], ['configurationfile', 'configurationf'], ['custompipename', 'cus'],
        ['settingsfile', 'settings'], ['encodedarguments', 'encodeda'], ['ea', 'ea']]
      const name = a.slice(1)
      if (a.startsWith('-') && valueParams.some(([full, min]) => full.startsWith(name) && name.length >= min.length)) {
        if (i + 1 < args.length && !/^(?:[-\u2013\u2014\u2015]|\/[a-z?]+$)/i.test(args[i + 1]!)) i++
      } else if (!a.startsWith('-')) {
        if (a === '-') return null
        return { code: args.slice(i).join(' '), shell: 'powershell' }
      }
    }
  } else if (/^(?:bash|sh|zsh|dash|ksh|ash|csh|tcsh|fish)$/.test(program)) {
    const dialect: 'bash' | 'zsh' = program === 'zsh' || program === 'ksh' ? 'zsh' : 'bash'
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!
      if (a === '--' || !a.startsWith('-')) break
      if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(a)) return { code: args[i + 1] ?? '', shell: 'bash', dialect }
      if (/^(?:-O|-o|--rcfile|--init-file)$/.test(a)) i++
    }
  }
  return null
}

type FnDef = { raw?: string; script?: Script; shell: Shell; unscreened?: string }
type VarDef = {
  value?: string
  numValue?: boolean
  script?: Script
  raw?: string
  dynamic?: boolean
  glob?: string
  psObj?: boolean
  reflection?: boolean
  cmdWords?: string[]
  lower?: boolean
  upper?: boolean
  nameref?: string
}
type FileEntry = { content?: string; dynamic?: boolean }
type DirState = {
  path: string
  pattern?: string
  candidates?: string[]
  unknown?: boolean
}
type StageEnvEntry = { value: string; dynamic?: boolean }
type Scope = {
  aliases: Map<string, string>
  functions: Map<string, FnDef>
  vars: Map<string, VarDef>
  arrays: Map<string, string[]>
  files: Map<string, FileEntry>
  opaqueWrites: Set<string>
  gitAliases: Map<string, string>
  gitExecConfig: Map<string, string>
  gitHooksPaths: Set<string>
  npmConfig: Map<string, string>
  dir: DirState
  oldDir: DirState
  dirStack: DirState[]
  psDirStacks: Map<string, DirState[]>
  cdableVars: boolean
  cdSpell: boolean
  posixDialect?: 'bash' | 'zsh'
  expanding: Set<string>
  budget: { steps: number; until?: number; text?: string; handedOn?: number }
  stdin?: { code?: string; unscreenable?: string }
  lastpipe?: boolean
}

const PS_ENGINE_VARS = new Set([
  'executioncontext', 'host', 'pscmdlet', 'myinvocation', 'pssenderinfo', 'this', '_', 'psitem',
])
const PS_REFLECTION_TYPES = /^(?:system\.)?(?:type|activator|appdomain|reflection\.|codedom\.|csharp\.|runtime\.interopservices\.)/i
const PS_REFLECTION_MEMBERS = new Set([
  'gettype', 'getmethod', 'getmethods', 'getmember', 'getmembers', 'getconstructor', 'getconstructors',
  'getproperty', 'getproperties', 'getfield', 'getfields', 'assembly', 'psobject', 'psbase', 'pstypenames',
])
const PS_REFLECTION_EXEC = new Set([
  'invokemember', 'dynamicinvoke', 'createdelegate', 'createinstance', 'load', 'loadfrom', 'loadfile',
  'loadwithpartialname', 'compileassemblyfromsource', 'compileassemblyfromfile', 'compileassemblyfromdom',
])
const PS_NUM_RE = /^[+-]?(?:\d+(?:\.\d+)?(?:e[+-]?\d+)?|0x[\da-f]+)(?:u?l|d|f|m|kb|mb|gb|tb|pb)?$/i

function normPsVar(raw: string): string {
  return raw.replace(/^\$\{?|\}$/g, '').replace(/^(?:global|script|local|private|variable):/i, '').toLowerCase()
}

function psInterpolateStage(text: string): Script {
  const stage: Stage = { shell: 'powershell', source: text, words: [], redirects: [], groups: [] }
  const parser = new Parser(text, 'powershell')
  parser.extractInterpolations(stage, 0)
  const script: Script = { pipes: [], comments: [] }
  for (const g of stage.groups) {
    script.pipes.push(...g.script.pipes)
    script.comments.push(...g.script.comments)
    if (g.script.unscreenable && !script.unscreenable) script.unscreenable = g.script.unscreenable
  }
  return script
}

function cloneDirState(d: DirState): DirState {
  return {
    path: d.path,
    ...(d.pattern !== undefined ? { pattern: d.pattern } : {}),
    ...(d.candidates ? { candidates: [...d.candidates] } : {}),
    ...(d.unknown ? { unknown: true } : {}),
  }
}

function newScope(until?: number, text?: string): Scope {
  return {
    aliases: new Map(),
    functions: new Map(),
    vars: new Map(),
    arrays: new Map(),
    files: new Map(),
    opaqueWrites: new Set(),
    gitAliases: new Map(),
    gitExecConfig: new Map(),
    gitHooksPaths: new Set(),
    npmConfig: new Map(),
    dir: { path: '' },
    oldDir: { path: '', unknown: true },
    dirStack: [],
    psDirStacks: new Map(),
    cdableVars: false,
    cdSpell: false,
    expanding: new Set(),
    budget: { steps: 0, ...(until !== undefined ? { until } : {}), ...(text !== undefined ? { text } : {}) },
  }
}

function cloneSubshellScope(scope: Scope): Scope {
  const psDirStacks = new Map<string, DirState[]>()
  for (const [k, v] of scope.psDirStacks) psDirStacks.set(k, v.map(cloneDirState))
  return {
    aliases: new Map(scope.aliases),
    functions: new Map(scope.functions),
    vars: new Map(scope.vars),
    arrays: new Map(scope.arrays),
    files: scope.files,
    opaqueWrites: scope.opaqueWrites,
    gitAliases: scope.gitAliases,
    gitExecConfig: scope.gitExecConfig,
    gitHooksPaths: scope.gitHooksPaths,
    npmConfig: scope.npmConfig,
    dir: cloneDirState(scope.dir),
    oldDir: cloneDirState(scope.oldDir),
    dirStack: scope.dirStack.map(cloneDirState),
    psDirStacks,
    cdableVars: scope.cdableVars,
    cdSpell: scope.cdSpell,
    ...(scope.posixDialect ? { posixDialect: scope.posixDialect } : {}),
    expanding: new Set(scope.expanding),
    budget: scope.budget,
    ...(scope.stdin ? { stdin: scope.stdin } : {}),
    ...(scope.lastpipe ? { lastpipe: true } : {}),
  }
}

function unescapeC(text: string): string {
  let out = ''
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '\\' || i + 1 >= text.length) { out += text[i]!; continue }
    const n = text[++i]!
    const map: Record<string, string> = { n: '\n', r: '\r', t: '\t', v: '\v', f: '\f', b: '\b', a: '\x07', '\\': '\\' }
    if (map[n] !== undefined) { out += map[n]!; continue }
    if (n === 'x') {
      const m = /^[\da-f]{1,2}/i.exec(text.slice(i + 1))
      if (m) { out += String.fromCharCode(parseInt(m[0], 16)); i += m[0].length; continue }
    }
    if (n === 'u' || n === 'U') {
      const m = (n === 'u' ? /^[\da-f]{1,4}/i : /^[\da-f]{1,8}/i).exec(text.slice(i + 1))
      if (m) {
        const cp = parseInt(m[0], 16)
        if (cp <= 0x10ffff) { out += String.fromCodePoint(cp); i += m[0].length; continue }
      }
    }
    if (/[0-7]/.test(n)) {
      const m = /^[0-7]{0,2}/.exec(text.slice(i + 1))
      const digits = n + (m ? m[0] : '')
      out += String.fromCharCode(parseInt(digits, 8))
      i += m ? m[0].length : 0
      continue
    }
    out += '\\' + n
  }
  return out
}

function resolveSimpleVars(text: string, shell: Shell, scope: Scope): { value: string; dynamic: boolean } {
  if (!text.includes('$')) return { value: text, dynamic: false }
  let dynamic = false
  const replaced = text.replace(/\$\{([A-Za-z_][\w:]*)\}|\$([A-Za-z_][\w:]*)/g, (full, braced, bare) => {
    const rawName = (braced ?? bare ?? '') as string
    const key = shell === 'powershell' ? normPsVar(rawName) : rawName
    const entry = scope.vars.get(key)
    if (entry?.value !== undefined) return entry.value
    dynamic = true
    return full
  })
  return { value: replaced, dynamic }
}

type GlobTok = { k: '*' } | { k: '?' } | { k: 'c'; c: string } | { k: '['; neg: boolean; items: string[] }

function globTokens(pat: string): GlobTok[] | null {
  const out: GlobTok[] = []
  for (let i = 0; i < pat.length; i++) {
    const ch = pat[i]!
    if (ch === '\\' && i + 1 < pat.length) { out.push({ k: 'c', c: pat[++i]! }); continue }
    if (/[@!+*?]/.test(ch) && pat[i + 1] === '(') return null
    if (ch === '*') { if (out.at(-1)?.k !== '*') out.push({ k: '*' }); continue }
    if (ch === '?') { out.push({ k: '?' }); continue }
    if (ch === '[') {
      let j = i + 1
      const neg = pat[j] === '!' || pat[j] === '^'
      if (neg) j++
      const items: string[] = []
      let first = true
      for (; j < pat.length && (first || pat[j] !== ']'); j++) {
        first = false
        const cls = pat[j] === '[' && pat[j + 1] === ':' ? /^\[:([a-z]+):\]/.exec(pat.slice(j)) : null
        if (cls) { items.push(':' + cls[1]!); j += cls[0].length - 1; continue }
        let lo = pat[j]!
        if (lo === '\\' && j + 1 < pat.length) lo = pat[++j]!
        if (pat[j + 1] === '-' && j + 2 < pat.length && pat[j + 2] !== ']') {
          let hi = pat[j + 2]!
          j += 2
          if (hi === '\\' && j + 1 < pat.length) hi = pat[++j]!
          items.push(lo + '-' + hi)
        } else items.push(lo)
      }
      if (j < pat.length) { out.push({ k: '[', neg, items }); i = j; continue }
    }
    out.push({ k: 'c', c: ch })
  }
  return out
}

function globTokMatches(t: GlobTok, ch: string): boolean {
  if (t.k === '*' || t.k === '?') return true
  if (t.k === 'c') return t.c === ch
  const hit = t.items.some((it) => {
    if (it.length === 1) return it === ch
    if (it[0] === ':') {
      const named: Record<string, RegExp> = {
        alpha: /[a-z]/i, digit: /\d/, alnum: /[a-z\d]/i, upper: /[A-Z]/, lower: /[a-z]/, space: /\s/, blank: /[ \t]/,
        punct: /[!-\/:-@[-`{-~]/, xdigit: /[\da-f]/i, word: /\w/, cntrl: /[\x00-\x1f\x7f]/, print: /[ -~]/, graph: /[!-~]/,
      }
      return named[it.slice(1)]?.test(ch) ?? false
    }
    return it[0]! <= ch && ch <= it[2]!
  })
  return hit !== t.neg
}

function globFind(t: GlobTok[], s: string, from: number, anchored: boolean, longest: boolean, budget: { left: number }): [number, number] | undefined | null {
  const m = t.length
  let cur = new Array<number>(m + 1).fill(-1)
  let best: [number, number] | undefined
  for (let k = from; ; k++) {
    if ((!anchored || k === from) && (cur[0]! < 0)) cur[0] = k
    for (let j = 0; j < m; j++) {
      if (cur[j]! >= 0 && t[j]!.k === '*' && (cur[j + 1]! < 0 || cur[j]! < cur[j + 1]!)) cur[j + 1] = cur[j]!
    }
    const acc = cur[m]!
    if (acc >= 0 && (!best || acc < best[0])) best = [acc, k]
    else if (acc >= 0 && acc === best![0] && longest) best![1] = k
    if (best && (!longest || !cur.some((st, j) => j < m && st >= 0 && st <= best![0]))) return best
    if (k >= s.length || (anchored && cur.every((st) => st < 0))) return best
    budget.left -= m + 1
    if (budget.left < 0) return null
    const ch = s[k]!
    const next = new Array<number>(m + 1).fill(-1)
    for (let j = 0; j < m; j++) {
      const st = cur[j]!
      if (st < 0 || !globTokMatches(t[j]!, ch)) continue
      const to = t[j]!.k === '*' ? j : j + 1
      if (next[to]! < 0 || st < next[to]!) next[to] = st
    }
    cur = next
  }
}

function globReverse(t: GlobTok[]): GlobTok[] {
  return [...t].reverse()
}

function globQuote(s: string): string {
  return s.replace(/[\\*?[\]@!+]/g, '\\$&')
}

type QuotedPart = { text: string; kind: 'unquoted' | 'double' | 'literal' }

function bashQuotedParts(s: string, atomicParams: boolean): QuotedPart[] {
  const parts: QuotedPart[] = []
  const add = (text: string, kind: QuotedPart['kind']) => {
    const last = parts.at(-1)
    if (last && last.kind === kind) last.text += text
    else parts.push({ text, kind })
  }
  let q = ''
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!
    if (atomicParams && c === '$' && s[i + 1] === '{' && q !== "'") {
      const end = findBashParamEnd(s, i)
      if (end > i) { add(s.slice(i, end + 1), q ? 'double' : 'unquoted'); i = end; continue }
    }
    if (!q && c === '$' && s[i + 1] === "'") {
      let j = i + 2
      let text = ''
      for (; j < s.length && s[j] !== "'"; j++) {
        if (s[j] !== '\\' || j + 1 >= s.length) { text += s[j]!; continue }
        const n = s[j + 1]!
        if (n === "'" || n === '"' || n === '?') { text += n; j++; continue }
        if (n === 'e' || n === 'E') { text += '\x1b'; j++; continue }
        if (n === 'c' && j + 2 < s.length) { text += String.fromCharCode(s.charCodeAt(j + 2) & 0x1f); j += 2; continue }
        const esc = /^\\(?:x[\da-f]{1,2}|u[\da-f]{1,4}|U[\da-f]{1,8}|[0-7]{1,3}|[\s\S])/i.exec(s.slice(j))![0]
        text += unescapeC(esc)
        j += esc.length - 1
      }
      add(text, 'literal')
      i = j
      continue
    }
    if (!q && c === '$' && s[i + 1] === '"') { q = '"'; i++; continue }
    if (!q && (c === "'" || c === '"')) { q = c; continue }
    if (q && c === q) { q = ''; continue }
    if (q === "'") { add(c, 'literal'); continue }
    if (c === '\\' && i + 1 < s.length) {
      if (!q) { add(s[++i]!, 'literal'); continue }
      if (/[$`"\\}]/.test(s[i + 1]!)) { add(s[++i]!, 'double'); continue }
    }
    add(c, q ? 'double' : 'unquoted')
  }
  return parts
}

function stripOuterBashQuotes(s: string): string {
  return bashQuotedParts(s, false).map((p) => p.text).join('')
}

function findBashParamEnd(text: string, start: number): number {
  let i = start + 2
  let depth = 1
  while (i < text.length && depth > 0) {
    const c = text[i]!
    if (c === '\\' && i + 1 < text.length) { i += 2; continue }
    if (c === "'" || c === '"') {
      const q = c
      i++
      while (i < text.length && text[i] !== q) {
        if (q === '"' && text[i] === '\\' && i + 1 < text.length) i += 2
        else i++
      }
      if (i < text.length) i++
      continue
    }
    if (c === '$' && text[i + 1] === '{') { depth++; i += 2; continue }
    if (c === '}') { depth--; if (depth === 0) return i; }
    i++
  }
  return -1
}

function evalBashParamOp(inner: string, subs: Script[], subState: { idx: number }, scope: Scope, depth: number): { value: string; dynamic: boolean; hasDefaultBranch?: boolean } {
  if (depth > 32) return { value: '${' + inner + '}', dynamic: true }
  const resolveInner = (raw: string) => resolveBashText(stripOuterBashQuotes(raw), subs, scope, depth + 1, subState)
  const resolvePattern = (raw: string): { value: string; dynamic: boolean } => {
    let value = ''
    let dynamic = false
    for (const p of bashQuotedParts(raw, true)) {
      if (p.kind === 'literal') { value += globQuote(p.text); continue }
      const r = resolveBashText(p.text, subs, scope, depth + 1, subState)
      if (r.dynamic) dynamic = true
      value += p.kind === 'double' ? globQuote(r.value) : r.value
    }
    return { value, dynamic }
  }
  if (inner.startsWith('!') && /^[A-Za-z_]\w*$/.test(inner.slice(1))) {
    const ref = scope.vars.get(inner.slice(1))?.value
    if (ref !== undefined) {
      const target = scope.vars.get(ref)
      if (target?.value !== undefined) return { value: target.value, dynamic: false }
    }
    return { value: '${' + inner + '}', dynamic: true }
  }
  if (inner.startsWith('#') && /^[A-Za-z_]\w*$/.test(inner.slice(1))) {
    const v = scope.vars.get(inner.slice(1))?.value
    if (v !== undefined) return { value: String(v.length), dynamic: false }
    return { value: '${' + inner + '}', dynamic: true }
  }
  const arrM = /^([A-Za-z_]\w*)\[([^\]]+)\]$/.exec(inner)
  if (arrM) {
    const arr = scope.arrays.get(arrM[1]!)
    const idxStr = arrM[2]!
    if (arr) {
      if (idxStr === '@' || idxStr === '*') return { value: arr.join(' '), dynamic: false }
      const n = Number(idxStr)
      if (Number.isInteger(n)) {
        const at = n < 0 ? arr.length + n : n
        return { value: arr[at] ?? '', dynamic: false }
      }
    }
    return { value: '${' + inner + '}', dynamic: true }
  }
  const nm = /^([A-Za-z_]\w*)(.*)$/s.exec(inner)
  if (!nm) return { value: '${' + inner + '}', dynamic: true }
  const name = nm[1]!
  const rest = nm[2]!
  const entry = scope.vars.get(name)
  if (!rest) {
    if (entry?.value !== undefined) return { value: entry.value, dynamic: false }
    return { value: '${' + inner + '}', dynamic: true }
  }
  const defM = /^(:?[-=+?])(.*)$/s.exec(rest)
  if (defM) {
    const op = defM[1]!
    const wordRes = resolveInner(defM[2]!)
    if (op === ':-' || op === ':=') {
      if (entry?.value !== undefined && entry.value !== '') return { value: entry.value, dynamic: false }
      if (entry?.value === '') {
        if (op === ':=' && !wordRes.dynamic) scope.vars.set(name, { value: wordRes.value })
        return wordRes
      }
      return { value: wordRes.value, dynamic: true, hasDefaultBranch: true }
    }
    if (op === '-' || op === '=') {
      if (entry?.value !== undefined) return { value: entry.value, dynamic: false }
      return { value: wordRes.value, dynamic: true, hasDefaultBranch: true }
    }
    if (op === ':+' || op === '+') {
      if (entry?.value !== undefined) {
        if (op === ':+' && entry.value === '') return { value: '', dynamic: false }
        return wordRes
      }
      return { value: wordRes.value, dynamic: true, hasDefaultBranch: true }
    }
    if (op === ':?' || op === '?') {
      if (entry?.value !== undefined && (op === '?' || entry.value !== '')) return { value: entry.value, dynamic: false }
      return { value: '${' + inner + '}', dynamic: true }
    }
  }
  if (rest.startsWith('/')) {
    if (entry?.value === undefined) return { value: '${' + inner + '}', dynamic: true }
    let mode = ''
    let body = rest.slice(1)
    if (body.startsWith('/') || body.startsWith('#') || body.startsWith('%')) {
      mode = body[0]!
      body = body.slice(1)
    }
    let sep = -1
    for (let i = 0; i < body.length; i++) {
      if (body[i] === '\\' && i + 1 < body.length) { i++; continue }
      if (body[i] === '/') { sep = i; break }
    }
    const patRes = resolvePattern(sep < 0 ? body : body.slice(0, sep))
    let repDynamic = false
    const repParts = bashQuotedParts(sep < 0 ? '' : body.slice(sep + 1), true).map((p) => {
      if (p.kind === 'literal') return { text: p.text, amp: false }
      const r = resolveBashText(p.text, subs, scope, depth + 1, subState)
      if (r.dynamic) repDynamic = true
      return { text: r.value, amp: p.kind === 'unquoted' && scope.posixDialect !== 'zsh' }
    })
    const tokens = patRes.dynamic || repDynamic ? null : globTokens(patRes.value)
    if (!tokens) return { value: '${' + inner + '}', dynamic: true }
    const replace = (matched: string) => repParts.map((p) => p.amp ? p.text.replace(/\\&|&/g, (a) => a === '&' ? matched : '&') : p.text).join('')
    const v = entry.value
    if (!tokens.length) {
      if (mode === '#') return { value: replace('') + v, dynamic: false }
      if (mode === '%') return { value: v + replace(''), dynamic: false }
      return { value: v, dynamic: false }
    }
    const budget = { left: 4000000 }
    if (mode === '%') {
      const rv = v.split('').reverse().join('')
      const hit = globFind(globReverse(tokens), rv, 0, true, true, budget)
      if (hit === null) return { value: '${' + inner + '}', dynamic: true }
      if (!hit) return { value: v, dynamic: false }
      const at = v.length - hit[1]
      return { value: v.slice(0, at) + replace(v.slice(at)), dynamic: false }
    }
    let out = ''
    let pos = 0
    while (pos <= v.length) {
      const hit = globFind(tokens, v, pos, mode === '#', true, budget)
      if (hit === null) return { value: '${' + inner + '}', dynamic: true }
      if (!hit) break
      out += v.slice(pos, hit[0]) + replace(v.slice(hit[0], hit[1]))
      pos = hit[1]
      if (hit[1] === hit[0]) { out += v[pos] ?? ''; pos++ }
      if (mode !== '/') break
    }
    return { value: out + v.slice(pos), dynamic: false }
  }
  const stripM = /^(##|#|%%|%)(.*)$/s.exec(rest)
  if (stripM) {
    if (entry?.value === undefined) return { value: '${' + inner + '}', dynamic: true }
    const op = stripM[1]!
    const patRes = resolvePattern(stripM[2]!)
    const tokens = patRes.dynamic ? null : globTokens(patRes.value)
    if (!tokens) return { value: '${' + inner + '}', dynamic: true }
    const v = entry.value
    const suffix = op[0] === '%'
    const hit = globFind(suffix ? globReverse(tokens) : tokens, suffix ? v.split('').reverse().join('') : v, 0, true, op.length === 2, { left: 4000000 })
    if (hit === null) return { value: '${' + inner + '}', dynamic: true }
    if (!hit) return { value: v, dynamic: false }
    return { value: suffix ? v.slice(0, v.length - hit[1]) : v.slice(hit[1]), dynamic: false }
  }
  if (rest.startsWith(':')) {
    if (entry?.value === undefined) return { value: '${' + inner + '}', dynamic: true }
    const parts = rest.slice(1).split(':')
    const off = Number(parts[0]!.trim())
    const len = parts.length > 1 ? Number(parts[1]!.trim()) : undefined
    if (!Number.isInteger(off) || (len !== undefined && !Number.isInteger(len))) {
      return { value: '${' + inner + '}', dynamic: true }
    }
    const v = entry.value
    const start = off < 0 ? Math.max(0, v.length + off) : Math.min(v.length, off)
    if (len === undefined) return { value: v.slice(start), dynamic: false }
    const end = len < 0 ? Math.max(start, v.length + len) : Math.min(v.length, start + len)
    return { value: v.slice(start, end), dynamic: false }
  }
  const caseM = /^(\^\^|\^|,,|,)(.*)$/s.exec(rest)
  if (caseM) {
    if (entry?.value === undefined) return { value: '${' + inner + '}', dynamic: true }
    const op = caseM[1]!
    const v = entry.value
    const patRes = resolvePattern(caseM[2]!)
    const tokens = patRes.dynamic ? null : globTokens(patRes.value || '?')
    if (!tokens) return { value: '${' + inner + '}', dynamic: true }
    const budget = { left: 4000000 }
    let out = ''
    for (let i = 0; i < v.length; i++) {
      const ch = v[i]!
      if (op.length === 1 && i > 0) { out += ch; continue }
      const hit = globFind(tokens, ch, 0, true, true, budget)
      if (hit === null) return { value: '${' + inner + '}', dynamic: true }
      out += hit && hit[1] === 1 ? (op[0] === '^' ? ch.toUpperCase() : ch.toLowerCase()) : ch
    }
    return { value: out, dynamic: false }
  }
  if (rest.startsWith('@') && rest.length === 2) {
    if (entry?.value === undefined) return { value: '${' + inner + '}', dynamic: true }
    const v = entry.value
    const t = rest[1]!
    if (t === 'L') return { value: v.toLowerCase(), dynamic: false }
    if (t === 'U') return { value: v.toUpperCase(), dynamic: false }
    if (t === 'u') return { value: v ? v[0]!.toUpperCase() + v.slice(1) : '', dynamic: false }
    if (t === 'E') return { value: unescapeC(v), dynamic: false }
    if (t === 'Q') {
      if (/[\x00-\x1f\x7f]/.test(v)) return { value: '${' + inner + '}', dynamic: true }
      return { value: "'" + v.replace(/'/g, "'\\''") + "'", dynamic: false }
    }
  }
  return { value: '${' + inner + '}', dynamic: true }
}

function resolveBashText(
  text: string,
  subs: Script[] | undefined,
  scope: Scope,
  depth = 0,
  subState = { idx: 0 },
): { value: string; dynamic: boolean; hasDefaultBranch?: boolean } {
  if (depth > 32) return { value: text, dynamic: true }
  const subList = subs ?? []
  let out = ''
  let dynamic = false
  let hasDefaultBranch = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    if (c === '\u0000') {
      const sub = subList[subState.idx++]
      const val = sub ? staticScriptStdout(sub, scope) : null
      if (val !== null) out += val.replace(/\r?\n+$/, '')
      else { dynamic = true; out += '\u0000' }
      continue
    }
    if (c === '$' && text[i + 1] === '{') {
      const end = findBashParamEnd(text, i)
      if (end < 0) { dynamic = true; out += text.slice(i); break }
      const inner = text.slice(i + 2, end)
      const res = evalBashParamOp(inner, subList, subState, scope, depth + 1)
      out += res.value
      if (res.dynamic) dynamic = true
      if (res.hasDefaultBranch) hasDefaultBranch = true
      i = end
      continue
    }
    if (c === '$') {
      const bm = /^([A-Za-z_]\w*)/.exec(text.slice(i + 1))
      if (bm) {
        const entry = scope.vars.get(bm[1]!)
        if (entry?.value !== undefined) out += entry.value
        else { dynamic = true; out += '$' + bm[1]! }
        i += bm[1]!.length
        continue
      }
      if (/^[@*#?$!0-9-]/.test(text[i + 1] ?? '')) {
        dynamic = true
        out += '$' + text[++i]!
        continue
      }
    }
    out += c
  }
  return { value: out, dynamic, ...(hasDefaultBranch ? { hasDefaultBranch: true } : {}) }
}

function splitBashWords(value: string, scope: Scope): string[] {
  const ifs = scope.vars.get('IFS')?.value
  if (ifs === undefined) return value.trim() ? value.trim().split(/[ \t\n]+/) : []
  if (ifs === '') return value ? [value] : []
  const escaped = ifs.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&')
  const parts = value.split(new RegExp('[' + escaped + ']+')).filter(Boolean)
  return parts
}

function decodeBase64Bytes(b64: string): number[] | null {
  try {
    const raw = atob(b64.replace(/\s+/g, ''))
    const out: number[] = []
    for (let i = 0; i < raw.length; i++) out.push(raw.charCodeAt(i))
    return out
  } catch {
    return null
  }
}

function decodeBytesWithEncoding(bytes: number[], enc: string): string | null {
  const low = enc.toLowerCase()
  if (low === 'unicode' || low === 'utf16' || low === 'utf-16') {
    let s = ''
    for (let i = 0; i + 1 < bytes.length; i += 2) s += String.fromCharCode(bytes[i]! | (bytes[i + 1]! << 8))
    return s
  }
  if (low === 'bigendianunicode') {
    let s = ''
    for (let i = 0; i + 1 < bytes.length; i += 2) s += String.fromCharCode((bytes[i]! << 8) | bytes[i + 1]!)
    return s
  }
  if (low === 'utf8' || low === 'ascii' || low === 'default' || low === 'latin1' || low === 'utf7') {
    try {
      return new TextDecoder('utf-8').decode(new Uint8Array(bytes))
    } catch {
      return bytes.map((b) => String.fromCharCode(b)).join('')
    }
  }
  return null
}

function evalPsBytes(script: Script, scope: Scope): number[] | null {
  if (script.unscreenable || script.pipes.length !== 1 || script.pipes[0]!.length !== 1) return null
  const st = script.pipes[0]![0]!
  if (!st.words.length && !st.psChains?.length && st.groups.length === 1) {
    return evalPsBytes(st.groups[0]!.script, scope)
  }
  if (st.psChains?.length === 1) {
    const ch = st.psChains[0]!
    if (ch.receiverKind === 'type' && /^(?:system\.)?convert$/i.test(ch.receiver) &&
      ch.steps.length === 1 && ch.steps[0]!.name?.toLowerCase() === 'frombase64string' && ch.steps[0]!.args?.length === 1) {
      const b64 = evalPsScript(ch.steps[0]!.args[0]!.script, scope)
      if (b64 !== null) return decodeBase64Bytes(b64)
    }
  }
  const raw = st.source.replace(/^\[(?:system\.)?(?:byte|char)\[\]\]\s*/i, '').trim()
  if (/^\(?\s*(?:0x[\da-f]+|\d+)(?:\s*,\s*(?:0x[\da-f]+|\d+))*\s*\)?$/i.test(raw)) {
    const nums = raw.replace(/[()]/g, '').split(',').map((n) => Number(n.trim()))
    if (nums.every((n) => Number.isInteger(n) && n >= 0 && n <= 0x10ffff)) return nums
  }
  return null
}

function evalPsChain(ch: PsChain, scope: Scope): string | null {
  if (ch.receiverKind === 'type' && /^(?:system\.)?text\.encoding$/i.test(ch.receiver)) {
    if (ch.steps.length === 2 && ch.steps[1]!.name?.toLowerCase() === 'getstring' && ch.steps[1]!.args?.length === 1) {
      const enc = ch.steps[0]!.name ?? ''
      const bytes = evalPsBytes(ch.steps[1]!.args[0]!.script, scope)
      if (bytes !== null) return decodeBytesWithEncoding(bytes, enc)
    }
  }
  if (ch.receiverKind === 'type' && /^(?:system\.)?string$/i.test(ch.receiver) && ch.steps.length === 1) {
    const fn = ch.steps[0]!.name?.toLowerCase()
    const args = ch.steps[0]!.args ?? []
    if (fn === 'concat' && args.length > 0) {
      const vals = args.map((a) => evalPsScript(a.script, scope))
      if (vals.every((v) => v !== null)) return vals.join('')
    }
    if (fn === 'format' && args.length >= 2) {
      const fmt = evalPsScript(args[0]!.script, scope)
      const rest = args.slice(1).map((a) => evalPsScript(a.script, scope))
      if (fmt !== null && rest.every((v) => v !== null)) return psFormat(fmt, rest as string[])
      return null
    }
  }
  let val: string | null = null
  if (ch.receiverKind === 'string') val = ch.receiver
  else if (ch.receiverKind === 'group' && ch.receiverScript) val = evalPsScript(ch.receiverScript, scope)
  else if (ch.receiverKind === 'var') {
    const entry = scope.vars.get(ch.receiver)
    if (entry?.value !== undefined && !entry.psObj) val = entry.value
  }
  if (val === null) return null
  for (const step of ch.steps) {
    const fn = step.name?.toLowerCase()
    if (!fn || step.args === undefined) return null
    if (fn === 'tolower' || fn === 'tolowerinvariant') { val = val.toLowerCase(); continue }
    if (fn === 'toupper' || fn === 'toupperinvariant') { val = val.toUpperCase(); continue }
    if (fn === 'trim') { val = val.trim(); continue }
    if (fn === 'replace' && step.args.length === 2) {
      const a = evalPsScript(step.args[0]!.script, scope)
      const b = evalPsScript(step.args[1]!.script, scope)
      if (a === null || b === null) return null
      val = val.split(a).join(b)
      continue
    }
    if (fn === 'substring' && (step.args.length === 1 || step.args.length === 2)) {
      const n0 = Number(step.args[0]!.raw.trim())
      const n1 = step.args.length === 2 ? Number(step.args[1]!.raw.trim()) : undefined
      if (!Number.isInteger(n0) || (n1 !== undefined && !Number.isInteger(n1))) return null
      val = n1 === undefined ? val.slice(n0) : val.slice(n0, n0 + n1)
      continue
    }
    return null
  }
  return val
}

function evalPsWord(w: ShellWord, scope: Scope): string | null {
  if (w.exprChain) return evalPsChain(w.exprChain, scope)
  if (w.exprGroup) return evalPsScript(w.exprGroup.script, scope)
  if (w.value.includes('\u0000')) {
    if (!w.subs?.length) return null
    let out = ''
    let si = 0
    for (const ch of w.value) {
      if (ch !== '\u0000') { out += ch; continue }
      const sub = w.subs[si++]
      const val = sub ? evalPsScript(sub, scope) : null
      if (val === null) return null
      out += val
    }
    if (w.doubleQuoted && out.includes('$')) {
      const res = resolveSimpleVars(out, 'powershell', scope)
      return res.dynamic ? null : res.value
    }
    return out
  }
  const charM = /^\[(?:system\.)?char\](0x[\da-f]+|\d+)$/i.exec(w.value)
  if (!w.quoted && charM) {
    const code = Number(charM[1]!)
    if (Number.isInteger(code) && code >= 0 && code <= 0x10ffff) return String.fromCodePoint(code)
  }
  if (!w.quoted && w.value.startsWith('$')) {
    const res = resolveSimpleVars(w.value, 'powershell', scope)
    return res.dynamic ? null : res.value
  }
  if (w.doubleQuoted && w.value.includes('$')) {
    const res = resolveSimpleVars(w.value, 'powershell', scope)
    return res.dynamic ? null : res.value
  }
  return w.quoted ? w.value : null
}

function psKnownDirWord(w: ShellWord, scope: Scope): string | null {
  if (w.exprGroup || w.exprChain || w.subs?.length || w.value.includes('\u0000')) return null
  if (w.quoted && !w.doubleQuoted) return null
  const m = /^\$(?:\{((?:env:)?[A-Za-z_]\w*)\}|((?:env:)?[A-Za-z_]\w*))((?:[\\/][^$`:'"{}()\u0000\u2018-\u201e]*)?)$/i.exec(w.value)
  if (!m) return null
  const key = normPsVar(m[1] ?? m[2]!)
  if (scope.vars.has(key)) return null
  const rest = m[3]!
  if (key === 'home' || key === 'env:userprofile' || key === 'env:home') return '~' + rest
  if (key === 'pwd') return '.' + rest
  if (key === 'psscriptroot') return rest || '.'
  return null
}

function evalPsList(stage: Stage, scope: Scope): string[] | null {
  const raw = stage.source.trim()
  const bytes = evalPsBytes({ pipes: [[stage]], comments: [] }, scope)
  if (bytes !== null) {
    const cast = /^\[(?:system\.)?(byte|char)\[\]\]/i.exec(raw)?.[1]?.toLowerCase()
    if (cast === 'char') return bytes.map((b) => String.fromCodePoint(b))
    if (cast === 'byte' && bytes.some((b) => b > 255)) return null
    return bytes.map((b) => String(b))
  }
  if (raw.includes(',')) return psItems(raw, scope)
  const one = evalPsExpr(stage, scope)
  return one !== null ? [one] : null
}

function psTopMask(text: string): boolean[] | null {
  const top: boolean[] = new Array<boolean>(text.length).fill(false)
  const sq = (c: string | undefined) => c !== undefined && /['\u2018-\u201b]/.test(c)
  const dq = (c: string | undefined) => c !== undefined && /["\u201c-\u201e]/.test(c)
  let depth = 0
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    if (c === '`') { i++; continue }
    if (sq(c) || dq(c)) {
      const single = sq(c)
      let j = i + 1
      for (; j < text.length; j++) {
        const d = text[j]!
        if (!single && d === '`') { j++; continue }
        if (!single && d === '$' && text[j + 1] === '(') return null
        if (single ? sq(d) : dq(d)) {
          if (single ? sq(text[j + 1]) : dq(text[j + 1])) { j++; continue }
          break
        }
      }
      if (j >= text.length) return null
      i = j
      continue
    }
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') { if (--depth < 0) return null }
    else if (depth === 0) top[i] = true
  }
  return depth === 0 ? top : null
}

function psItems(text: string, scope: Scope): string[] | null {
  const top = psTopMask(text)
  if (!top) return null
  const parts: string[] = []
  let start = 0
  for (let i = 0; i <= text.length; i++) {
    if (i === text.length || (text[i] === ',' && top[i])) {
      parts.push(text.slice(start, i).trim())
      start = i + 1
    }
  }
  if (parts.some((p) => !p)) return null
  const vals: string[] = []
  for (const p of parts) {
    if (p.startsWith('(') && p.endsWith(')')) {
      const inner = p.slice(1, -1)
      const innerTop = psTopMask(inner)
      if (!innerTop) return null
      if ([...inner].some((ch, k) => ch === ',' && innerTop[k])) {
        if (parts.length !== 1) return null
        return psItems(inner, scope)
      }
    }
    const s = parseShell(p, 'powershell')
    if (s.unscreenable || s.pipes.length !== 1 || s.pipes[0]!.length !== 1) return null
    const st = s.pipes[0]![0]!
    if (st.assign || st.words.length > 1 || (st.psChains?.length ?? 0) > 1) return null
    const w0 = st.words[0]
    if (w0 && !w0.quoted && w0.value.startsWith('$') && scope.vars.get(normPsVar(w0.value))?.numValue) return null
    const v = evalPsExpr(st, scope)
    if (v === null) return null
    vals.push(v)
  }
  return vals
}

function psOperands(stage: Stage, op: RegExp, scope: Scope): string[] | null {
  const src = stage.source
  const top = psTopMask(src)
  if (!top) return null
  for (let i = 1; i < src.length; i++) {
    if (!top[i] || !/[-\u2013\u2014\u2015]/.test(src[i]!) || !/\s/.test(src[i - 1]!)) continue
    const tok = /^[-\u2013\u2014\u2015][a-z]+/i.exec(src.slice(i))?.[0] ?? ''
    if (op.test(normPsDash(tok))) return psItems(src.slice(i + tok.length), scope)
  }
  return null
}

function psFormat(fmt: string, vals: string[]): string | null {
  let out = ''
  for (let i = 0; i < fmt.length; i++) {
    const c = fmt[i]!
    if (c === '{') {
      const m = /^\{(\d+)\}/.exec(fmt.slice(i, i + 12))
      const v = m ? vals[Number(m[1])] : undefined
      if (v === undefined) return null
      out += v
      i += m![0].length - 1
      continue
    }
    if (c === '}') return null
    out += c
  }
  return out
}

function psRegexReplace(target: string, pat: string, rep: string, caseSensitive: boolean): string | null {
  if (['\\', '{', '}', '(?', '-[', '[]', '[^]'].some((t) => pat.includes(t)) || rep.includes('$')) return null
  if (/[\r\n\u2028\u2029]/.test(target)) return null
  if (!caseSensitive && /[^\x00-\x7f]/.test(target + pat)) return null
  try {
    return target.replace(new RegExp(pat, caseSensitive ? 'g' : 'gi'), () => rep)
  } catch {
    return null
  }
}

function evalPsExpr(stage: Stage, scope: Scope): string | null {
  if (stage.psChains?.length === 1 && stage.words.length <= 1 && !stage.words[0]?.exprGroup) {
    const chVal = evalPsChain(stage.psChains[0]!, scope)
    if (chVal !== null) return chVal
    return null
  }
  if (stage.psChains?.length) return null
  if (stage.words.length === 0 && stage.groups.length === 1) {
    const inner = stage.groups[0]!.script
    if (inner.pipes.length === 1 && inner.pipes[0]!.length === 1) return evalPsExpr(inner.pipes[0]![0]!, scope)
    return null
  }
  if (!stage.words.length) return null
  const first = stage.words[0]!
  const prog = psProgram(first.value)
  if (prog === 'write-output') {
    const parts: string[] = []
    for (const w of stage.words.slice(1)) {
      const v = evalPsWord(w, scope)
      if (v !== null) { parts.push(v); continue }
      if (w.exprChain || w.exprGroup || w.quoted || w.value.includes('\u0000') || w.value.includes('$')) return null
      parts.push(w.value)
    }
    return parts.join('\n')
  }
  if (stage.words.length === 1) return evalPsWord(first, scope)
  if (stage.words.length === 2 && normPsDash(first.value).toLowerCase() === '-join' && stage.words[1]!.exprGroup) {
    const inner = stage.words[1]!.exprGroup.script.pipes[0]?.[0]
    if (inner) {
      const list = evalPsList(inner, scope)
      if (list !== null) return list.join('')
    }
  }
  if (stage.words.length === 3 && normPsDash(stage.words[1]!.value).toLowerCase() === '-join') {
    const sep = evalPsWord(stage.words[2]!, scope)
    const leftGroup = stage.words[0]!.exprGroup
    if (sep !== null && leftGroup?.script.pipes[0]?.[0]) {
      const list = evalPsList(leftGroup.script.pipes[0]![0]!, scope)
      if (list !== null) return list.join(sep)
    }
  }
  if (stage.words.length >= 3 && normPsDash(stage.words[1]!.value).toLowerCase() === '-f') {
    const fmt = evalPsWord(first, scope)
    const vals = fmt !== null ? psOperands(stage, /^-f$/i, scope) : null
    return fmt !== null && vals !== null ? psFormat(fmt, vals) : null
  }
  if (stage.words.length >= 3 && /^-[ic]?replace$/i.test(normPsDash(stage.words[1]!.value))) {
    const opName = normPsDash(stage.words[1]!.value).toLowerCase()
    const target = evalPsWord(first, scope)
    const items = target !== null ? psOperands(stage, /^-[ic]?replace$/i, scope) : null
    if (target === null || items === null || items.length < 1 || items.length > 2) return null
    return psRegexReplace(target, items[0]!, items[1] ?? '', opName === '-creplace')
  }
  if (stage.words.length === 2 && !first.quoted && /^\[(?:system\.)?char\]$/i.test(first.value)) {
    const code = Number(stage.words[1]!.value)
    if (Number.isInteger(code) && code >= 0 && code <= 0x10ffff) return String.fromCodePoint(code)
  }
  if (stage.words.length >= 3 && stage.words.length % 2 === 1 &&
    stage.words.every((w, idx) => idx % 2 === 1 ? w.value === '+' : true)) {
    let out = ''
    for (let i = 0; i < stage.words.length; i += 2) {
      const val = evalPsWord(stage.words[i]!, scope)
      if (val === null) return null
      out += val
    }
    return out
  }
  return null
}

function evalPsScript(script: Script, scope: Scope): string | null {
  if (script.unscreenable || script.pipes.length !== 1 || script.pipes[0]!.length !== 1) return null
  return evalPsExpr(script.pipes[0]![0]!, scope)
}

type PsArgClass =
  | { kind: 'non-text'; numText?: string }
  | { kind: 'scriptblock'; raw: string }
  | { kind: 'text'; value: string }
  | { kind: 'dynamic' }

const PS_OPERATOR = /^-(?:[ci]?(?:eq|ne|gt|ge|lt|le|like|notlike|match|notmatch|contains|notcontains|in|notin|replace|split)|join|and|or|xor|is|isnot)$/i
const PS_ENCODING = /^\[(?:system\.)?text\.(?:ascii|unicode|utf8|utf32)encoding\]::new\(\s*(?:\$(?:true|false)\s*(?:,\s*\$(?:true|false)\s*){0,2})?\)$/i

function classifyPsArg(arg: PsChainArg, scope: Scope): PsArgClass {
  const raw = arg.raw.trim()
  if (!raw || raw === '@()') return { kind: 'non-text' }
  if (PS_ENCODING.test(raw)) return { kind: 'non-text' }
  const s = arg.script
  if (s.unscreenable || s.pipes.length !== 1 || s.pipes[0]!.length !== 1) return { kind: 'dynamic' }
  const st = s.pipes[0]![0]!
  if (!st.words.length && !st.psChains?.length && st.groups.length === 1) {
    const g = st.groups[0]!
    if (g.kind === 'scriptblock') return { kind: 'scriptblock', raw: g.raw ?? '' }
    if (g.kind === 'group') return classifyPsArg({ raw: g.raw ?? '', script: g.script }, scope)
    return { kind: 'dynamic' }
  }
  if (!st.psChains?.length && !st.groups.length && st.words.length === 1) {
    const w = st.words[0]!
    if (!w.quoted && PS_NUM_RE.test(w.value)) return { kind: 'non-text', numText: w.value }
    if (!w.quoted && /^\$(?:true|false|null)$/i.test(w.value)) return { kind: 'non-text' }
    if (!w.quoted && /^\$(?:[A-Za-z_][\w:]*|\{[^}]+\})$/.test(w.value)) {
      const entry = scope.vars.get(normPsVar(w.value))
      if (entry?.raw !== undefined) return { kind: 'scriptblock', raw: entry.raw }
      if (entry?.numValue) return { kind: 'non-text', numText: entry.value }
      if (entry?.value !== undefined && !entry.psObj) return { kind: 'text', value: entry.value }
      return { kind: 'dynamic' }
    }
  }
  const bytes = evalPsBytes(s, scope)
  if (bytes !== null) return { kind: 'text', value: bytes.map((b) => String.fromCharCode(b)).join('') }
  if (st.psChains?.length === 1 && !st.groups.length && st.words.length <= 1) {
    const ch = st.psChains[0]!
    const chVal = evalPsChain(ch, scope)
    if (chVal !== null) return { kind: 'text', value: chVal }
    if (ch.receiverKind === 'type' && ch.steps.length === 1 &&
      ch.steps[0]!.args === undefined && ch.steps[0]!.name !== undefined && ch.steps[0]!.op === '::' &&
      psConstantType(ch.receiver)) {
      return { kind: 'non-text' }
    }
    return { kind: 'dynamic' }
  }
  const val = evalPsExpr(st, scope)
  if (val !== null) return { kind: 'text', value: val }
  return { kind: 'dynamic' }
}

function psConstantType(receiver: string): boolean {
  const name = receiver.toLowerCase().replace(/^system\./, '')
  return /^(?:text\.encoding|io\.(?:filemode|fileaccess|fileshare|fileoptions|fileattributes|searchoption|seekorigin|compression\.compressionlevel)|stringcomparison|stringsplitoptions|text\.regularexpressions\.regexoptions|environmentvariabletarget|consolecolor|midpointrounding|u?int(?:16|32|64)|s?byte|double|single|decimal|math|char|timespan|guid|net\.securityprotocoltype|net\.httpstatuscode)$/.test(name)
}

function staticStageInput(pipe: Pipeline, upTo: number, scope: Scope): string | null {
  const s = pipe[upTo]!
  for (const r of s.redirects) {
    if (r.here !== undefined) return r.here
    if (r.operator === '<<<' && r.word) {
      const res = resolveBashText(r.word.value, r.word.subs, scope)
      return res.dynamic ? null : res.value
    }
  }
  return upTo > 0 ? staticStdout(pipe, upTo - 1, scope) : null
}

function staticStdout(pipe: Pipeline, upTo: number, scope: Scope): string | null {
  if (upTo < 0 || upTo >= pipe.length) return null
  const s = pipe[upTo]!
  if (s.shell === 'powershell' && s.words.length && (s.words[0]!.quoted || s.words[0]!.value.startsWith('$') || s.words[0]!.exprGroup)) {
    const val = evalPsExpr(s, scope)
    if (val !== null) return val
  }
  if (s.shell === 'powershell' && !s.words.length && s.groups.length === 1) {
    const g = s.groups[0]!.script
    if (g.pipes.length === 1) return staticStdout(g.pipes[0]!, g.pipes[0]!.length - 1, scope)
    return null
  }
  const w = s.words.map((x) => x.value)
  const prog = s.shell === 'powershell' ? psProgram(w[0] ?? '') : shellBase(w[0] ?? '')
  const args = s.words.slice(1)
  const wordText = (x: ShellWord): string | null => {
    if (s.shell === 'powershell') {
      const pv = evalPsWord(x, scope)
      if (pv !== null) return pv
      if (x.value.includes('\u0000')) return null
      if ((!x.quoted || x.doubleQuoted) && x.value.includes('$')) {
        const res = resolveSimpleVars(x.value, 'powershell', scope)
        return res.dynamic ? null : res.value
      }
      return x.value
    }
    if (x.hasExpansion || x.value.includes('\u0000')) {
      const res = resolveBashText(x.value, x.subs, scope)
      return res.dynamic ? null : res.value
    }
    return x.value
  }
  if (prog === 'echo' || prog === 'write-output') {
    if (s.shell === 'powershell') {
      const parts: string[] = []
      for (const a of args) {
        const t = wordText(a)
        if (t === null) return null
        parts.push(t)
      }
      return parts.join('\n')
    }
    let idx = 0
    let newline = true
    if (s.shell === 'bash') {
      while (idx < args.length && /^-[neE]+$/.test(args[idx]!.value)) {
        const f = args[idx++]!.value
        if (/[eE]/.test(f)) return null
        newline = false
      }
    }
    const parts: string[] = []
    for (; idx < args.length; idx++) {
      const t = wordText(args[idx]!)
      if (t === null || (s.shell === 'bash' && t.includes('\\'))) return null
      parts.push(t)
    }
    return parts.join(' ') + (newline ? '\n' : '')
  }
  if (prog === 'printf' && args.length >= 1) {
    let start = 0
    if (args[0]!.value === '--') start = 1
    else if (args[0]!.value === '-v' && args.length >= 3) return null
    if (start >= args.length) return null
    const fmt = wordText(args[start]!)
    if (fmt === null) return null
    const rest: string[] = []
    for (const a of args.slice(start + 1)) {
      const t = wordText(a)
      if (t === null) return null
      rest.push(t)
    }
    return formatPrintf(fmt, rest)
  }
  if (prog === 'cat') {
    for (const r of s.redirects) {
      if (r.here !== undefined) return r.here
      if (r.operator === '<<<' && r.word) return wordText(r.word)
    }
    if (args.every((a) => a.value === '-') && upTo > 0) return staticStdout(pipe, upTo - 1, scope)
    return null
  }
  if (prog === 'tee') {
    return staticStageInput(pipe, upTo, scope)
  }
  if (prog === 'rev' && args.length === 0) {
    const prev = staticStageInput(pipe, upTo, scope)
    return prev === null ? null : prev.split('\n').map((line) => [...line].reverse().join('')).join('\n')
  }
  if (prog === 'base64' && args.some((a) => /^(?:-d|--decode|-D)$/.test(a.value))) {
    const prev = staticStageInput(pipe, upTo, scope)
    if (prev === null) return null
    try { return atob(prev.replace(/\s+/g, '')) } catch { return null }
  }
  if (prog === 'xxd' && args.some((a) => /^-[a-z]*r/.test(a.value)) && args.some((a) => /^-[a-z]*p/.test(a.value))) {
    const prev = staticStageInput(pipe, upTo, scope)
    if (prev === null) return null
    const hex = prev.replace(/\s+/g, '')
    if (!/^(?:[\da-f]{2})+$/i.test(hex)) return null
    let out = ''
    for (let i = 0; i < hex.length; i += 2) out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16))
    return out
  }
  if (prog === 'tr') {
    const prev = staticStageInput(pipe, upTo, scope)
    if (prev === null) return null
    if (args.some((a) => a.value === '--')) return null
    const opts = args.filter((a) => a.value.length > 1 && a.value.startsWith('-')).map((a) => a.value)
    const ops = args.filter((a) => !(a.value.length > 1 && a.value.startsWith('-'))).map((a) => wordText(a))
    if (ops.some((x) => x === null)) return null
    const sets: string[] = []
    for (const op of ops) {
      const set = trExpandSet(op!)
      if (set === null) return null
      sets.push(set)
    }
    if (opts.length === 1 && opts[0] === '-d' && sets.length === 1) {
      const del = new Set(sets[0]!)
      return [...prev].filter((ch) => !del.has(ch)).join('')
    }
    if (!opts.length && sets.length === 2) {
      const [from, to] = sets as [string, string]
      if (!from.length || !to.length || new Set(from).size !== from.length) return null
      const map = new Map<string, string>()
      for (let i = 0; i < from.length; i++) map.set(from[i]!, to[Math.min(i, to.length - 1)]!)
      return [...prev].map((ch) => map.get(ch) ?? ch).join('')
    }
  }
  return null
}

function trExpandSet(text: string): string | null {
  if (text.includes('[')) return null
  const simple: Record<string, string> = { '\\': '\\', a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' }
  const atoms: { ch: string; esc: boolean }[] = []
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    if (c !== '\\') { atoms.push({ ch: c, esc: false }); continue }
    const n = text[i + 1]
    if (n === undefined) return null
    if (simple[n] !== undefined) { atoms.push({ ch: simple[n]!, esc: true }); i++; continue }
    const m = /^[0-7]{1,3}/.exec(text.slice(i + 1))
    if (m) { atoms.push({ ch: String.fromCharCode(parseInt(m[0], 8)), esc: true }); i += m[0].length; continue }
    if (n === '-') { atoms.push({ ch: '-', esc: true }); i++; continue }
    return null
  }
  let out = ''
  for (let i = 0; i < atoms.length; i++) {
    const a = atoms[i]!
    const dash = atoms[i + 1]
    const b = atoms[i + 2]
    if (dash && !dash.esc && dash.ch === '-' && b) {
      const lo = a.ch.charCodeAt(0)
      const hi = b.ch.charCodeAt(0)
      if (lo > hi || hi > 0x7f) return null
      for (let c = lo; c <= hi; c++) out += String.fromCharCode(c)
      i += 2
    } else out += a.ch
    if (out.length > 4096) return null
  }
  return /^[\x00-\x7f]*$/.test(out) ? out : null
}

function formatPrintf(fmt: string, rest: string[]): string | null {
  let out = ''
  let ai = 0
  const formatOnce = (): boolean => {
    for (let i = 0; i < fmt.length; i++) {
      const ch = fmt[i]!
      if (ch === '\\') {
        const next = fmt[i + 1]
        if (next !== undefined) {
          if (next === 'x') {
            const m = /^\\x[\da-f]{1,2}/i.exec(fmt.slice(i))
            if (m) { out += unescapeC(m[0]); i += m[0].length - 1; continue }
          }
          if (next === 'u' || next === 'U') {
            const m = (next === 'u' ? /^\\u[\da-f]{1,4}/i : /^\\U[\da-f]{1,8}/i).exec(fmt.slice(i))
            if (m) { out += unescapeC(m[0]); i += m[0].length - 1; continue }
          }
          if (/[0-7]/.test(next)) {
            const m = /^\\[0-7]{1,3}/.exec(fmt.slice(i))
            if (m) { out += unescapeC(m[0]); i += m[0].length - 1; continue }
          }
          out += unescapeC(fmt.slice(i, i + 2))
          i++
          continue
        }
      }
      if (ch === '%') {
        const next = fmt[++i]
        if (next === '%') { out += '%'; continue }
        if (next === 's') { out += rest[ai++] ?? ''; continue }
        if (next === 'b') {
          const b = printfB(rest[ai++] ?? '')
          if (b === null) return false
          out += b
          continue
        }
        if (next === 'c') { out += (rest[ai++] ?? '')[0] ?? ''; continue }
        if (next === 'd' || next === 'i' || next === 'x') {
          const n = rest[ai++] ?? '0'
          if (!/^[+-]?(?:0|[1-9]\d{0,14})$/.test(n) || (next === 'x' && n.startsWith('-'))) return false
          out += next === 'x' ? Number(n).toString(16) : String(Number(n))
          continue
        }
        return false
      }
      out += ch
    }
    return true
  }
  if (!formatOnce()) return null
  while (ai < rest.length && ai > 0) {
    const before = ai
    if (!formatOnce() || ai === before) break
  }
  return out
}

function printfB(arg: string): string | null {
  const simple: Record<string, string> = { '\\': '\\', a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' }
  let out = ''
  for (let i = 0; i < arg.length; i++) {
    if (arg[i] !== '\\') { out += arg[i]!; continue }
    const n = arg[i + 1]
    if (n === undefined) return null
    if (simple[n] !== undefined) { out += simple[n]!; i++; continue }
    if (n === '0') {
      const m = /^[0-7]{0,3}/.exec(arg.slice(i + 2))![0]
      const code = m ? parseInt(m, 8) : 0
      if (code === 0 || code > 0xff) return null
      out += String.fromCharCode(code)
      i += 1 + m.length
      continue
    }
    return null
  }
  return out
}

function staticScriptStdout(script: Script, scope: Scope): string | null {
  if (script.unscreenable || !script.pipes.length) return null
  const out: string[] = []
  for (const pipe of script.pipes) {
    const txt = staticStdout(pipe, pipe.length - 1, scope)
    if (txt === null) return null
    out.push(txt)
  }
  return out.join('\n')
}

function unwrap(stage: Stage): void {
  let i = 0
  const words = stage.words.map((w) => w.value)
  while (words[i] !== undefined) {
    const a = words[i]!
    const prog = shellBase(a)
    const next = words[i + 1] ?? ''
    if (stage.shell === 'cmd' && a.startsWith('@') && a.length > 1) {
      stage.words[i] = { ...stage.words[i]!, value: a.replace(/^@+/, ''), pattern: stage.words[i]!.pattern.replace(/^@+/, '') }
      words[i] = stage.words[i]!.value
      continue
    }
    if (stage.shell === 'bash' && assignment(a)) {
      if (words.slice(i).every(assignment)) break
      const eq = a.indexOf('=')
      ;(stage.envAssigns ??= []).push({ name: a.slice(0, eq), value: a.slice(eq + 1), dynamic: stage.words[i]!.hasExpansion || a.includes('\u0000') })
      i++
      continue
    }
    if ((stage.shell === 'powershell' && /^\$[\w:]+=$/.test(a)) ||
      /^(?:!|builtin|call|npx|bunx|uvx|linux32|linux64|busybox)$/.test(prog)) {
      if (/^(?:npx|bunx|uvx)$/.test(prog)) (stage.wrappers ??= []).push(prog)
      i++
      if (next === '--') i++
    } else if (/^(?:nohup|setsid|caffeinate|eatmydata|rlwrap|unbuffer|chronic|ifne|winpty|pty|proxychains|proxychains4|torsocks|gsudo|pkexec)$/.test(prog)) {
      i = skipOptions(words, i + 1, /^(?:-[fHuPpS]|--user|--file|--prompt)$/)
    } else if (prog === 'exec' || prog === 'time') {
      i = skipOptions(words, i + 1, prog === 'exec' ? /^-a$/ : /^(?:-o|-f|--output|--format)$/)
    } else if (prog === 'command' && next !== '-v' && next !== '-V') {
      i = skipOptions(words, i + 1, /^$/)
    } else if (/^(?:sudo|doas|runuser)$/.test(prog)) {
      for (let k = i + 1; k < words.length && words[k]!.startsWith('-'); k++) {
        const opt = words[k]!
        if (opt === '--') break
        if ((opt === '-D' || opt === '--chdir') && words[k + 1]) { stage.cwd = words[++k]!; continue }
        if (opt.startsWith('--chdir=')) { stage.cwd = opt.slice(8); continue }
        if (/^(?:-[ugpChrtUion]|--user|--group|--close-from|--host|--prompt|--role|--type)$/.test(opt)) k++
      }
      i = skipOptions(words, i + 1, /^(?:-[ugpCDhrtUion]|--user|--group|--chdir|--close-from|--host|--prompt|--role|--type)$/)
    } else if (prog === 'nice') {
      i = skipOptions(words, i + 1, /^(?:-n|--adjustment)$/)
    } else if (prog === 'stdbuf') {
      i = skipOptions(words, i + 1, /^(?:-[ioe]|--input|--output|--error)$/)
    } else if (prog === 'ionice') {
      i = skipOptions(words, i + 1, /^(?:-[cnpPgu]|--class|--classdata|--pid|--pgid|--uid)$/)
    } else if (/^(?:unshare|nsenter)$/.test(prog)) {
      for (let k = i + 1; k < words.length && words[k]!.startsWith('-'); k++) {
        const opt = words[k]!
        if (opt === '--') break
        if (opt === '--wd' && words[k + 1]) { stage.cwd = words[++k]!; continue }
        if (opt.startsWith('--wd=')) { stage.cwd = opt.slice(5); continue }
        if (/^(?:-[tmuinpCUSGrwR]|--target|--root|--map-user|--map-group|--setuid|--setgid)$/.test(opt)) k++
      }
      i = skipOptions(words, i + 1, /^(?:-[tmuinpCUSGrwR]|--target|--wd|--root|--map-user|--map-group|--setuid|--setgid)$/)
    } else if (/^(?:strace|ltrace)$/.test(prog)) {
      i = skipOptions(words, i + 1, /^(?:-[eopsSuPIabEO]|--output|--trace|--string-limit)$/)
    } else if (/^(?:timeout|gtimeout)$/.test(prog)) {
      const afterOpts = skipOptions(words, i + 1, /^(?:-[ks]|--kill-after|--signal)$/)
      if (afterOpts + 1 < words.length) { i = afterOpts + 1; if (words[i] === '--') i++ }
      else break
    } else if (/^(?:chroot|faketime|setarch)$/.test(prog)) {
      const afterOpts = skipOptions(words, i + 1, /^(?:--userspec|--groups)$/)
      if (afterOpts + 1 < words.length) {
        if (prog === 'chroot') stage.cwd = words[afterOpts]!
        i = afterOpts + 1
        if (words[i] === '--') i++
      } else break
    } else if (/^(?:taskset|chrt)$/.test(prog)) {
      const slice = words.slice(i + 1)
      if (slice.some((x) => x === '-p' || x === '--pid')) break
      const afterOpts = skipOptions(words, i + 1, /^(?:-c|--cpu-list)$/)
      if (afterOpts + 1 < words.length) { i = afterOpts + 1; if (words[i] === '--') i++ }
      else break
    } else if (prog === 'flock') {
      const slice = words.slice(i + 1)
      if (slice.some((x) => x === '-c' || x === '--command')) break
      const afterOpts = skipOptions(words, i + 1, /^(?:-w|--timeout|-E|--conflict-exit-code)$/)
      if (afterOpts + 1 < words.length) { i = afterOpts + 1; if (words[i] === '--') i++ }
      else break
    } else if (/^(?:prlimit|xvfb-run|firejail|bwrap|systemd-run|arch)$/.test(prog)) {
      const afterOpts = skipOptions(words, i + 1, /^(?:-[paeunm]|--pid|--output|--property|--unit|--setenv|--ro-bind|--bind|--tmpfs|--dir|--server-args)$/)
      if (afterOpts < words.length) i = afterOpts
      else break
    } else if (stage.shell === 'cmd' && prog === 'start') {
      let j = i + 1
      while (j < words.length && /^\/[a-z]/i.test(words[j]!)) {
        if (/^\/d$/i.test(words[j]!)) { stage.cwd = words[++j] ?? stage.cwd }
        j++
      }
      if (j < words.length && stage.words[j]?.quoted && words[j] === '') j++
      if (j < words.length) i = j
      else break
    } else if (/^(?:poetry|pipx|uv)$/.test(prog) && next === 'run') {
      ;(stage.wrappers ??= []).push(prog)
      const afterOpts = skipOptions(words, i + 2, /^(?:--with|--python|-p|--directory|--project)$/)
      if (afterOpts < words.length && !words.slice(i + 2, afterOpts).some((w) => /^(?:-m|--module(?:=|$))/.test(w))) i = afterOpts
      else break
    } else if (prog === 'conda' && next === 'run') {
      ;(stage.wrappers ??= []).push(prog)
      const afterOpts = skipOptions(words, i + 2, /^(?:-n|--name|-p|--prefix|--cwd)$/)
      if (afterOpts < words.length) i = afterOpts
      else break
    } else if (prog === 'env') {
      let j = i + 1
      for (; j < words.length; j++) {
        const arg = words[j]!
        if (arg === '-C' || arg === '--chdir') { stage.cwd = words[++j] ?? stage.cwd; continue }
        if (arg.startsWith('--chdir=')) { stage.cwd = arg.slice(8); continue }
        if (/^-C.+/.test(arg)) { stage.cwd = arg.slice(2); continue }
        if (/^(?:-u|--unset|--argv0)$/.test(arg)) j++
        else if (/^(?:-S|--split-string)(?:=|$)|^-S./.test(arg)) break
        else if (assignment(arg)) {
          const eq = arg.indexOf('=')
          ;(stage.envAssigns ??= []).push({ name: arg.slice(0, eq), value: arg.slice(eq + 1), dynamic: stage.words[j]!.hasExpansion || arg.includes('\u0000') })
          continue
        }
        else if (arg === '--' || arg.startsWith('-')) continue
        else break
      }
      if (j >= words.length || /^(?:-S|--split-string)/.test(words[j]!)) break
      i = j
    } else break
  }
  stage.words = stage.words.slice(i)
}

function substituteFnArgs(raw: string, shell: Shell, callArgs: string[]): string {
  if (shell === 'bash') {
    const joined = callArgs.join(' ')
    return raw
      .replace(/\$\{([1-9])\}|\$([1-9])/g, (_, b, n) => callArgs[Number(b ?? n) - 1] ?? '')
      .replace(/["']?\$[@*]["']?|\$\{[@*]\}/g, joined)
  }
  let body = raw
  const pm = /^\s*param\s*\(([^)]*)\)/i.exec(body)
  if (pm) {
    body = body.slice(pm[0].length)
    const names = [...pm[1]!.matchAll(/\$([a-z_]\w*)/gi)].map((m) => m[1]!.toLowerCase())
    names.forEach((name, idx) => {
      const val = callArgs[idx] ?? ''
      body = body.replace(new RegExp('\\$' + name + '(?![\\w:])', 'gi'), val)
    })
  }
  body = body.replace(/\$args\[(\d+)\]/gi, (_, idx) => callArgs[Number(idx)] ?? '')
  body = body.replace(/\$args(?![\w\[])/gi, callArgs.join(' '))
  return body
}

function resolveHeadCommand(head: Stage['groups'][number], scope: Scope): { cmd?: string; raw?: string; dynamic?: boolean } {
  const s = head.script
  if (head.kind === 'scriptblock') return { raw: head.raw ?? '' }
  if (s.unscreenable) return { dynamic: true }
  if (s.pipes.length !== 1 || s.pipes[0]!.length !== 1) return { dynamic: true }
  const st = s.pipes[0]![0]!
  const w = st.words.map((x) => x.value)
  const prog = psProgram(w[0] ?? '')
  const args = w.slice(1)
  if (prog === 'get-command' || prog === 'get-alias') {
    const b = psArguments(args, ['name', 'module', 'commandtype', 'syntax', 'scope'], ['all'])
    const target = b.bound.get('name')?.[0] ?? b.positional[0]
    if (!target || /[$*?[\u0000]/.test(target)) return { dynamic: true }
    return { cmd: target }
  }
  if (prog === 'get-item') {
    const b = psArguments(args, ['path', 'literalpath'], ['force'])
    const p = b.bound.get('literalpath')?.[0] ?? b.bound.get('path')?.[0] ?? b.positional[0] ?? ''
    const m = /^(?:alias|function):[\\/]*(.+)$/i.exec(p)
    if (m) return { cmd: m[1]! }
    return { dynamic: true }
  }
  if (st.psChains?.length === 1) {
    const ch = st.psChains[0]!
    const last = ch.steps.at(-1)
    const lastName = last?.name?.toLowerCase()
    if (last?.args?.length === 1 && (lastName === 'create' || lastName === 'newscriptblock')) {
      const val = evalPsScript(last.args[0]!.script, scope)
      if (val !== null) return { raw: val }
      return { dynamic: true }
    }
    if (last?.args && (lastName === 'getcommand' || lastName === 'getcmdlet')) {
      const c = last.args[0] ? evalPsScript(last.args[0].script, scope) : null
      if (c !== null && !/[$*?[\u0000]/.test(c)) return { cmd: c }
      return { dynamic: true }
    }
    return { dynamic: true }
  }
  const str = evalPsExpr(st, scope)
  if (str !== null) return { cmd: str }
  return { dynamic: true }
}

function bashWriteThrough(name: string, scope: Scope, depth = 0): boolean {
  const ref = scope.vars.get(name)?.nameref
  if (ref === undefined) return false
  if (ref && depth < 8) {
    bashWriteThrough(ref, scope, depth + 1)
    const prevRef = scope.vars.get(ref)?.nameref
    scope.vars.set(ref, { dynamic: true, ...(prevRef !== undefined ? { nameref: prevRef } : {}) })
    scope.arrays.delete(ref)
  } else {
    for (const [k, v] of scope.vars) if (v.nameref === undefined && !k.includes(':')) scope.vars.set(k, { dynamic: true })
    scope.arrays.clear()
  }
  if (ref === 'OLDPWD' || !ref) scope.oldDir = { path: '', unknown: true }
  return true
}

function recordDefinitions(stage: Stage, scope: Scope, attach: (script: Script) => void, fail: (reason: string) => void): void {
  const shell = stage.shell
  if (stage.fnDef) {
    const key = shell === 'powershell' ? stage.fnDef.name.toLowerCase() : stage.fnDef.name
    scope.functions.set(key, { raw: stage.fnDef.raw, shell })
  }
  const w = stage.words.map((x) => x.value)
  if (shell === 'cmd') {
    const prog = shellBase(w[0] ?? '')
    if (prog === 'set' && w.length >= 2) {
      let rest = w.slice(1)
      if (/^\/[ap]$/i.test(rest[0] ?? '')) rest = rest.slice(1)
      const joined = rest.join(' ')
      const eq = joined.indexOf('=')
      if (eq > 0) {
        const name = joined.slice(0, eq).trim().toLowerCase()
        const val = joined.slice(eq + 1)
        scope.vars.set(name, { value: val })
      }
    }
    return
  }
  if (shell === 'bash') {
    if (stage.words.length && w.every(assignment)) {
      for (const word of stage.words) {
        const append = /^[A-Za-z_][A-Za-z0-9_]*\+=/.test(word.value)
        const eq = word.value.indexOf('=')
        const name = append ? word.value.slice(0, eq - 1) : word.value.slice(0, eq)
        const val = word.value.slice(eq + 1)
        if (bashWriteThrough(name, scope)) continue
        if (val === '' && stage.words.length === 1 && stage.groups.length === 1 && stage.groups[0]!.kind === 'group') {
          const items = stage.groups[0]!.script.pipes.flatMap((p) => p.flatMap((st) => st.words.map((sw) => sw.value)))
          if (append) scope.arrays.set(name, [...(scope.arrays.get(name) ?? []), ...items])
          else scope.arrays.set(name, items)
          if (items.length) scope.vars.set(name, { value: items[0]! })
          continue
        }
        const resolved = resolveBashText(val, word.subs, scope)
        if (resolved.dynamic) {
          scope.vars.set(name, { dynamic: true })
          if (name === 'OLDPWD') scope.oldDir = { path: '', unknown: true }
        } else {
          const prev = scope.vars.get(name)
          let nextVal = append ? (prev?.value ?? '') + resolved.value : resolved.value
          if (prev?.lower) nextVal = nextVal.toLowerCase()
          if (prev?.upper) nextVal = nextVal.toUpperCase()
          scope.vars.set(name, { ...prev, value: nextVal, dynamic: false })
          if (name === 'OLDPWD') scope.oldDir = nextVal ? { path: normalizePath(nextVal) } : { path: '', unknown: true }
        }
      }
      return
    }
    const prog = shellBase(w[0] ?? '')
    if (prog === 'alias') {
      for (const arg of w.slice(1)) {
        if (arg.startsWith('-')) continue
        const eq = arg.indexOf('=')
        if (eq > 0) scope.aliases.set(arg.slice(0, eq), arg.slice(eq + 1))
      }
    } else if (prog === 'unalias') {
      if (w.slice(1).includes('-a')) scope.aliases.clear()
      else for (const arg of w.slice(1)) if (!arg.startsWith('-')) scope.aliases.delete(arg)
    } else if (prog === 'unset') {
      let fnOnly = false
      let varOnly = false
      let refSelf = false
      for (const arg of w.slice(1)) {
        if (/^-[fvn]+$/.test(arg)) {
          if (arg.includes('f')) fnOnly = true
          if (arg.includes('v')) varOnly = true
          if (arg.includes('n')) refSelf = true
          continue
        }
        if (arg.startsWith('-')) continue
        if (!varOnly) scope.functions.delete(arg)
        if (fnOnly && !varOnly) continue
        if (!refSelf && bashWriteThrough(arg, scope)) continue
        scope.vars.delete(arg)
        scope.arrays.delete(arg)
        if (arg === 'OLDPWD') scope.oldDir = { path: '', unknown: true }
      }
    } else if (prog === 'printf' && w[1] === '-v' && w[2] && w[3] !== undefined) {
      const target = w[2]!
      if (bashWriteThrough(target, scope)) return
      const fmtRes = resolveBashText(w[3]!, stage.words[3]?.subs, scope)
      const argRes = stage.words.slice(4).map((sw) => resolveBashText(sw.value, sw.subs, scope))
      if (!fmtRes.dynamic && argRes.every((r) => !r.dynamic)) {
        const formatted = formatPrintf(fmtRes.value, argRes.map((r) => r.value))
        scope.vars.set(target, formatted !== null ? { value: formatted } : { dynamic: true })
        if (target === 'OLDPWD') scope.oldDir = formatted ? { path: normalizePath(formatted) } : { path: '', unknown: true }
      } else {
        scope.vars.set(target, { dynamic: true })
        if (target === 'OLDPWD') scope.oldDir = { path: '', unknown: true }
      }
    } else if (/^(?:export|declare|typeset|local|readonly)$/.test(prog)) {
      let lower = false
      let upper = false
      let opaque = false
      for (let idx = 1; idx < stage.words.length; idx++) {
        const sw = stage.words[idx]!
        const arg = sw.value
        if (arg.startsWith('-')) {
          if (arg.includes('l')) lower = true
          if (arg.includes('u')) upper = true
          if (prog !== 'export' && prog !== 'readonly' && /[ni]/.test(arg)) opaque = true
          continue
        }
        if (opaque) {
          const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(arg)?.[0]
          if (name) {
            const eqAt = arg.indexOf('=')
            const target = eqAt > 0 ? resolveBashText(arg.slice(eqAt + 1), sw.subs, scope) : null
            const isRef = /n/.test(stage.words.slice(1, idx).filter((x) => x.value.startsWith('-')).map((x) => x.value).join(''))
            const known = target && !target.dynamic && /^[A-Za-z_][A-Za-z0-9_]*$/.test(target.value) ? target.value : ''
            scope.vars.set(name, { dynamic: true, ...(isRef ? { nameref: known } : {}) })
            scope.arrays.delete(name)
            if (isRef) bashWriteThrough(name, scope)
            if (name === 'OLDPWD') scope.oldDir = { path: '', unknown: true }
          }
          continue
        }
        if (bashWriteThrough(/^[A-Za-z_][A-Za-z0-9_]*/.exec(arg)?.[0] ?? '', scope)) continue
        const append = /^[A-Za-z_][A-Za-z0-9_]*\+=/.test(arg)
        const eq = arg.indexOf('=')
        if (eq > 0) {
          const name = append ? arg.slice(0, eq - 1) : arg.slice(0, eq)
          const val = arg.slice(eq + 1)
          const resolved = resolveBashText(val, sw.subs, scope)
          if (resolved.dynamic) {
            scope.vars.set(name, { dynamic: true, ...(lower ? { lower: true } : {}), ...(upper ? { upper: true } : {}) })
            if (name === 'OLDPWD') scope.oldDir = { path: '', unknown: true }
          } else {
            const prev = scope.vars.get(name)
            let nextVal = append ? (prev?.value ?? '') + resolved.value : resolved.value
            if (lower || prev?.lower) nextVal = nextVal.toLowerCase()
            if (upper || prev?.upper) nextVal = nextVal.toUpperCase()
            scope.vars.set(name, { value: nextVal, ...(lower || prev?.lower ? { lower: true } : {}), ...(upper || prev?.upper ? { upper: true } : {}) })
            if (name === 'OLDPWD') scope.oldDir = nextVal ? { path: normalizePath(nextVal) } : { path: '', unknown: true }
          }
        }
      }
    }
    return
  }
  if (shell === 'powershell') {
    if (stage.assign) {
      const fnMatch = /^function:[\\/]*(.+)$/i.exec(stage.assign)
      const aliasMatch = /^alias:[\\/]*(.+)$/i.exec(stage.assign)
      const sb = stage.groups.find((g) => g.kind === 'scriptblock')
      const exprVal = !sb ? evalPsExpr(stage, scope) : null
      if (fnMatch) {
        const name = fnMatch[1]!.toLowerCase()
        if (sb) {
          scope.functions.set(name, { raw: sb.raw ?? '', script: sb.script, shell: 'powershell' })
        } else if (exprVal !== null) {
          const parsed = parseShell(exprVal, 'powershell')
          scope.functions.set(name, { raw: exprVal, script: parsed, shell: 'powershell' })
          attach(parsed)
        } else {
          fail('dynamic function: definition')
        }
        return
      }
      if (aliasMatch) {
        const name = aliasMatch[1]!.toLowerCase()
        if (exprVal !== null) scope.aliases.set(name, exprVal)
        else fail('dynamic alias: definition')
        return
      }
      if (sb && !stage.psChains?.length) {
        scope.vars.set(stage.assign, { script: sb.script, raw: sb.raw ?? '' })
      } else if (stage.words.length === 1 && !stage.words[0]!.quoted && !stage.psChains?.length && !stage.groups.length && PS_NUM_RE.test(stage.words[0]!.value)) {
        scope.vars.set(stage.assign, { value: stage.words[0]!.value, numValue: true })
      } else if (stage.words.length === 1 && /^\[(?:system\.)?type\]/i.test(stage.words[0]!.value)) {
        scope.vars.set(stage.assign, { dynamic: true, psObj: true, reflection: true })
      } else if (exprVal !== null) {
        scope.vars.set(stage.assign, { value: exprVal })
      } else if (stage.psChains?.length) {
        const ch = stage.psChains[0]!
        const last = ch.steps.at(-1)
        const lastName = last?.name?.toLowerCase()
        const isRefl = (ch.receiverKind === 'type' && PS_REFLECTION_TYPES.test(ch.receiver)) ||
          (ch.receiverKind === 'var' && scope.vars.get(ch.receiver)?.reflection === true) ||
          ch.steps.some((step) => step.name !== undefined && PS_REFLECTION_MEMBERS.has(step.name.toLowerCase()))
        if (last?.args?.length === 1 && (lastName === 'create' || lastName === 'newscriptblock')) {
          const val = evalPsScript(last.args[0]!.script, scope)
          if (val !== null) {
            const parsed = parseShell(val, 'powershell')
            scope.vars.set(stage.assign, { script: parsed, raw: val, psObj: true })
            attach(parsed)
          } else {
            scope.vars.set(stage.assign, { dynamic: true, psObj: true })
          }
        } else if (last?.args && (lastName === 'getcommand' || lastName === 'getcmdlet')) {
          const c = last.args[0] ? evalPsScript(last.args[0].script, scope) : null
          scope.vars.set(stage.assign, c !== null ? { value: c, psObj: true, cmdWords: [c] } : { dynamic: true, psObj: true })
        } else {
          scope.vars.set(stage.assign, { dynamic: true, psObj: true, ...(isRefl ? { reflection: true } : {}) })
        }
      } else {
        const prog = psProgram(w[0] ?? '')
        if (prog === 'get-command' || prog === 'get-alias') {
          const b = psArguments(w.slice(1), ['name', 'module', 'commandtype'], ['all'])
          const target = b.bound.get('name')?.[0] ?? b.positional[0]
          scope.vars.set(stage.assign, target ? { value: target } : { dynamic: true, psObj: true })
        } else if (stage.words.length === 1 && !stage.words[0]!.quoted && stage.words[0]!.value.startsWith('$')) {
          const srcKey = normPsVar(stage.words[0]!.value)
          const srcEntry = scope.vars.get(srcKey)
          if (srcEntry) scope.vars.set(stage.assign, { ...srcEntry })
          else scope.vars.set(stage.assign, { dynamic: true, psObj: true })
        } else {
          scope.vars.set(stage.assign, { dynamic: true, psObj: true })
        }
      }
    }
    const prog = psProgram(w[0] ?? '')
    const args = w.slice(1)
    if (prog === 'set-alias' || prog === 'new-alias') {
      const b = psArguments(args, ['name', 'value', 'description', 'option', 'scope'], ['force', 'passthru'])
      const name = (b.bound.get('name')?.[0] ?? b.positional[0] ?? '').toLowerCase()
      const value = b.bound.get('value')?.[0] ?? b.positional[1] ?? ''
      if (name && value) scope.aliases.set(name, value)
    } else if (prog === 'remove-alias') {
      const b = psArguments(args, ['name', 'scope'], ['force'])
      const name = (b.bound.get('name')?.[0] ?? b.positional[0] ?? '').toLowerCase()
      if (name) scope.aliases.delete(name)
    } else if (prog === 'set-item' || prog === 'new-item') {
      const b = psArguments(args, ['path', 'literalpath', 'value', 'itemtype', 'name', 'credential'], ['force', 'passthru'])
      const path = b.bound.get('literalpath')?.[0] ?? b.bound.get('path')?.[0] ?? b.positional[0] ?? ''
      const aliasM = /^alias:[\\/]*(.+)$/i.exec(path)
      const fnM = /^function:[\\/]*(.+)$/i.exec(path)
      const envM = /^env:[\\/]*(.+)$/i.exec(path)
      if (aliasM) {
        const val = b.bound.get('value')?.[0] ?? b.positional[1] ?? ''
        if (val) scope.aliases.set(aliasM[1]!.toLowerCase(), val)
      } else if (envM) {
        const val = b.bound.get('value')?.[0] ?? (b.bound.has('path') || b.bound.has('literalpath') ? b.positional[0] : b.positional[1])
        if (val !== undefined) scope.vars.set('env:' + envM[1]!.toLowerCase(), { value: val })
        else scope.vars.set('env:' + envM[1]!.toLowerCase(), { dynamic: true })
      } else if (fnM) {
        const name = fnM[1]!.toLowerCase()
        const sb = stage.groups.find((g) => g.kind === 'scriptblock')
        const val = b.bound.get('value')?.[0] ?? b.positional[1]
        if (sb) {
          scope.functions.set(name, { raw: sb.raw ?? '', script: sb.script, shell: 'powershell' })
        } else if (val) {
          const parsed = parseShell(val, 'powershell')
          scope.functions.set(name, { raw: val, script: parsed, shell: 'powershell' })
          attach(parsed)
        } else {
          fail('dynamic function: item')
        }
      }
    } else if (prog === 'set-variable' || prog === 'new-variable') {
      const b = psArguments(args, ['name', 'value', 'description', 'option', 'scope', 'visibility'], ['force', 'passthru'])
      const name = (b.bound.get('name')?.[0] ?? b.positional[0] ?? '').toLowerCase()
      const val = b.bound.get('value')?.[0] ?? b.positional[1]
      const sb = stage.groups.find((g) => g.kind === 'scriptblock')
      if (name) {
        if (sb) scope.vars.set(name, { script: sb.script, raw: sb.raw ?? '' })
        else if (val !== undefined) scope.vars.set(name, { value: val })
      }
    } else if ((prog === 'class' || prog === 'enum') && args[0]) {
      if (psConstantType(args[0]!.split(':')[0]!.trim())) fail('script type shadows a .NET type: ' + args[0])
    } else if ((prog === 'function' || prog === 'filter') && args[0]) {
      const name = args[0]!.replace(/^(?:global|script|local|private):/i, '').toLowerCase()
      const sbIdx = stage.groups.findIndex((g) => g.kind === 'scriptblock')
      const sb = sbIdx >= 0 ? stage.groups[sbIdx] : undefined
      const paramGroup = sbIdx > 0 && stage.groups[sbIdx - 1]?.kind === 'group' ? stage.groups[sbIdx - 1] : undefined
      if (sb) {
        const raw = (paramGroup?.raw ? `param(${paramGroup.raw})\n` : '') + (sb.raw ?? '')
        scope.functions.set(name, { raw, script: sb.script, shell: 'powershell' })
      }
    }
  }
}

function fileKey(rawPath: string, cwd: string | undefined): string {
  return normalizePath(resolveRelPath(cwd, rawPath))
}

function lookupWrittenFile(rawPath: string, cwd: string | undefined, scope: Scope): FileEntry | undefined {
  if (!scope.files.size || !rawPath) return undefined
  const key = fileKey(rawPath, cwd)
  const direct = scope.files.get(key)
  if (direct) return direct
  const low = key.toLowerCase()
  for (const [k, v] of scope.files) if (k.toLowerCase() === low) return v
  return undefined
}

function parseGitConfigText(content: string, cwd: string | undefined, scope: Scope): string[] {
  const includes: string[] = []
  let section = ''
  for (const rawLine of content.split(/\r?\n/)) {
    let line = rawLine.trim()
    if (!line || line.startsWith('#') || line.startsWith(';')) continue
    const secM = /^\[([a-zA-Z0-9-]+)(?:\s+"([^"]*)")?\]/.exec(line)
    if (secM) {
      section = secM[2] !== undefined ? `${secM[1]!.toLowerCase()}.${secM[2]!}` : secM[1]!.toLowerCase()
      line = line.slice(secM[0].length).trim()
      if (!line || line.startsWith('#') || line.startsWith(';')) continue
    }
    const kv = /^([a-zA-Z0-9-]+)\s*=\s*(.*)$/.exec(line)
    if (!kv || !section) continue
    const k = kv[1]!.toLowerCase()
    const fullKey = `${section}.${k}`
    let val = kv[2]!.trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1)
    if (section === 'alias') {
      scope.gitAliases.set(kv[1]!, val)
    } else if (fullKey === 'core.hookspath') {
      scope.gitHooksPaths.add(resolveRelPath(cwd, val))
    } else if ((section === 'include' || section.startsWith('includeif.')) && k === 'path') {
      if (val) includes.push(val)
    } else if (isGitExecConfigKey(fullKey)) {
      scope.gitExecConfig.set(fullKey, val)
    }
  }
  return includes
}

function recordFileWrite(rawPath: string, cwd: string | undefined, content: string | null, append: boolean, scope: Scope): void {
  if (!rawPath || rawPath === '/dev/null' || /^nul$/i.test(rawPath) || /^&\d+$/.test(rawPath)) return
  const key = fileKey(rawPath, cwd)
  const prev = scope.files.get(key)
  let entry: FileEntry
  if (append) {
    if (content === null || prev?.dynamic) entry = { dynamic: true }
    else entry = { content: (prev?.content ?? '') + content }
  } else {
    entry = content === null ? { dynamic: true } : { content }
  }
  scope.files.set(key, entry)
  if (!entry.dynamic) {
    const low = key.toLowerCase()
    for (const ok of [...scope.opaqueWrites]) if (ok.toLowerCase() === low) scope.opaqueWrites.delete(ok)
  }
  if ((key === '.git/config' || key.endsWith('/.git/config')) && entry.content !== undefined) {
    parseGitConfigText(entry.content, cwd, scope)
  }
}

function hasOpaqueWrite(rawPath: string, cwd: string | undefined, scope: Scope): boolean {
  if (!scope.opaqueWrites.size || !rawPath) return false
  const key = fileKey(rawPath, cwd)
  if (scope.opaqueWrites.has(key)) return true
  const low = key.toLowerCase()
  for (const ok of scope.opaqueWrites) if (ok.toLowerCase() === low) return true
  return false
}

function recordFileWrites(
  stage: Stage,
  effProgram: string,
  effWords: ShellWord[],
  unresolvedIndices: Set<number>,
  pipe: Pipeline,
  pipeIndex: number,
  stageEnv: Map<string, StageEnvEntry>,
  scope: Scope,
): void {
  const args = effWords.slice(1).map((x) => x.value)
  const cwds = [...new Set([stage.cwd, ...(stage.cwdCandidates ?? [])])]
  const recordAt = (target: string, content: string | null, append: boolean) => {
    const seen = new Set<string>()
    for (const c of cwds) {
      const k = fileKey(target, c)
      if (seen.has(k)) continue
      seen.add(k)
      recordFileWrite(target, c, content, append, scope)
    }
    const base = target.split(/[\\/]/).pop() ?? ''
    if (stage.cwdUnknown && !isAbsPath(target) && !target.startsWith('~') &&
      /^(?:applypatch-msg|pre-applypatch|post-applypatch|pre-commit|pre-merge-commit|prepare-commit-msg|commit-msg|post-commit|pre-rebase|post-checkout|post-merge|pre-push|pre-receive|update|proc-receive|post-receive|post-update|reference-transaction|push-to-checkout|pre-auto-gc|post-rewrite|sendemail-validate|fsmonitor-watchman|p4-changelist|p4-prepare-changelist|p4-post-changelist|p4-pre-submit|post-index-change)$/.test(base)) {
      recordFileWrite('/?unknown-cwd?/.git/hooks/' + base, undefined, content, append, scope)
    }
  }
  const recordOpaqueTarget = (target: string) => {
    if (!target || target === '-' || target === '/dev/null' || /^nul$/i.test(target)) return
    for (const c of cwds) {
      const fk = fileKey(target, c)
      if (!fk) continue
      scope.opaqueWrites.add(fk)
      if (classifyStartupFile(fk, stageEnv, scope.gitHooksPaths) !== null) recordFileWrite(target, c, null, false, scope)
    }
    if (stage.cwdUnknown) recordAt(target, null, false)
  }
  for (const r of stage.redirects) {
    if (!/^(?:>|>>|>\||&>|&>>)$/.test(r.operator) || !r.word) continue
    const append = r.operator === '>>' || r.operator === '&>>'
    const content = staticStdout(pipe, pipeIndex, scope)
    recordAt(r.word.value, content, append)
  }
  if (effProgram === 'tee') {
    const append = args.some((a) => /^-[a-zA-Z]*a/.test(a) || a === '--append')
    const content = staticStageInput(pipe, pipeIndex, scope)
    let opts = true
    for (const a of args) {
      if (opts && a === '--') { opts = false; continue }
      if (!a || a === '-' || (opts && a.startsWith('-'))) continue
      recordAt(a, content, append)
    }
  }
  if (stage.shell === 'powershell' && /^(?:set-content|add-content|out-file|new-item|set-item)$/.test(effProgram)) {
    const b = psArguments(
      args,
      ['path', 'literalpath', 'filepath', 'value', 'inputobject', 'encoding', 'itemtype', 'name', 'target', 'credential'],
      ['append', 'force', 'nonewline', 'noclobber', 'passthru'],
    )
    const explicitPath = b.bound.has('path') || b.bound.has('literalpath') || b.bound.has('filepath')
    const targets = [...(b.bound.get('literalpath') ?? []), ...(b.bound.get('path') ?? []), ...(b.bound.get('filepath') ?? [])]
    if (!targets.length && b.positional[0]) targets.push(b.positional[0]!)
    const names = effProgram === 'new-item' ? (b.bound.get('name') ?? []) : []
    const combinedTargets: string[] = []
    if (names.length) {
      if (targets.length) {
        for (const t of targets) {
          const baseDir = t.replace(/[\\/]+$/, '')
          for (const n of names) combinedTargets.push(baseDir ? baseDir + '/' + n : n)
        }
      } else {
        combinedTargets.push(...names)
      }
    } else {
      combinedTargets.push(...targets)
    }
    const fsTargets = combinedTargets.filter((t) => !/^(?:alias|function|env|variable):/i.test(t))
    if (fsTargets.length) {
      const itemType = (b.bound.get('itemtype')?.[0] ?? '').toLowerCase()
      const isLink = /link|junction/.test(itemType) || b.bound.has('target')
      const hasUnresValue = [...unresolvedIndices].some((idx) => idx > 0 && !targets.includes(effWords[idx]?.value ?? ''))
      let content: string | null = null
      if (isLink) content = null
      else if (b.bound.has('value')) content = (b.bound.get('value') ?? []).join('\n')
      else if (b.bound.has('inputobject')) content = (b.bound.get('inputobject') ?? []).join('\n')
      else if (explicitPath && b.positional.length >= 1) content = b.positional.join('\n')
      else if (!explicitPath && b.positional.length >= 2) content = b.positional.slice(1).join('\n')
      else if (pipeIndex > 0) content = staticStdout(pipe, pipeIndex - 1, scope)
      else if (/^(?:new-item|set-item)$/.test(effProgram)) content = ''
      if (content !== null && (content.includes('\u0000') || hasUnresValue)) content = null
      const append = effProgram === 'add-content' || b.flags.has('append')
      for (const t of fsTargets) recordAt(t, content, append)
    }
  }
  if (stage.shell === 'powershell' && stage.psChains?.length) {
    for (const ch of stage.psChains) {
      if (ch.receiverKind === 'type' && /^(?:system\.)?io\.file$/i.test(ch.receiver)) {
        for (const step of ch.steps) {
          const fn = step.name?.toLowerCase()
          if ((fn === 'writealltext' || fn === 'appendalltext' || fn === 'writealllines' || fn === 'appendalllines' || fn === 'writeallbytes') &&
            (step.resolvedArgs?.length ?? 0) >= 2) {
            recordAt(step.resolvedArgs![0]!, step.resolvedArgs![1]!, fn === 'appendalltext' || fn === 'appendalllines')
          }
        }
      }
    }
  }
  if (/^(?:cp|mv|ln)$/.test(effProgram)) {
    let targetDir: string | undefined
    const nonOpts: string[] = []
    let opts = true
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!
      if (opts && a === '--') { opts = false; continue }
      if (opts && (a === '-t' || a === '--target-directory') && args[i + 1]) { targetDir = args[++i]!; continue }
      if (opts && a.startsWith('--target-directory=')) { targetDir = a.slice(19); continue }
      if (opts && /^-t.+/.test(a)) { targetDir = a.slice(2); continue }
      if (opts && (a === '-S' || a === '--suffix' || a === '--backup') && args[i + 1]) { i++; continue }
      if (opts && a.startsWith('-')) continue
      nonOpts.push(a)
    }
    if (targetDir && nonOpts.length >= 1) {
      for (const s of nonOpts) {
        const base = s.split(/[\\/]/).pop() ?? ''
        if (!base) continue
        const dst = targetDir.replace(/[\\/]+$/, '') + '/' + base
        const src = lookupWrittenFile(s, stage.cwd, scope)
        if (src) recordAt(dst, src.dynamic ? null : (src.content ?? ''), false)
        else recordOpaqueTarget(dst)
      }
    } else if (effProgram === 'ln' && nonOpts.length === 1) {
      const s = nonOpts[0]!
      const base = s.split(/[\\/]/).pop() ?? ''
      if (base) {
        const src = lookupWrittenFile(s, stage.cwd, scope)
        if (src) recordAt(base, src.dynamic ? null : (src.content ?? ''), false)
        else recordOpaqueTarget(base)
      }
    } else if (nonOpts.length >= 2) {
      const dst = nonOpts.at(-1)!
      const srcs = nonOpts.slice(0, -1)
      const dstIsDir = /[\\/]$/.test(dst) || srcs.length > 1
      if (dstIsDir) {
        const dirBase = dst.replace(/[\\/]+$/, '')
        for (const s of srcs) {
          const base = s.split(/[\\/]/).pop() ?? ''
          if (!base) continue
          const fullDst = dirBase ? dirBase + '/' + base : base
          const src = lookupWrittenFile(s, stage.cwd, scope)
          if (src) recordAt(fullDst, src.dynamic ? null : (src.content ?? ''), false)
          else recordOpaqueTarget(fullDst)
        }
      } else {
        const srcPath = srcs[0]!
        const src = lookupWrittenFile(srcPath, stage.cwd, scope)
        if (src) {
          recordAt(dst, src.dynamic ? null : (src.content ?? ''), false)
        } else {
          recordOpaqueTarget(dst)
        }
      }
    }
  } else if (stage.shell === 'powershell' && /^(?:copy-item|move-item)$/.test(effProgram)) {
    const b = psArguments(args, ['path', 'literalpath', 'destination', 'filter', 'include', 'exclude', 'credential'], ['force', 'recurse', 'passthru', 'container'])
    const srcPath = b.bound.get('literalpath')?.[0] ?? b.bound.get('path')?.[0] ?? b.positional[0]
    const dst = b.bound.get('destination')?.[0] ?? (b.bound.has('path') || b.bound.has('literalpath') ? b.positional[0] : b.positional[1])
    if (dst) {
      const src = srcPath ? lookupWrittenFile(srcPath, stage.cwd, scope) : undefined
      if (src) recordAt(dst, src.dynamic ? null : (src.content ?? ''), false)
      else {
        recordOpaqueTarget(dst)
        if (/[\\/]$/.test(dst) && srcPath) {
          const base = srcPath.split(/[\\/]/).pop() ?? ''
          if (base) recordOpaqueTarget(dst + base)
        }
      }
    }
  }
  if (effProgram === 'curl') {
    let remoteName = false
    let outputDir = ''
    const urls: string[] = []
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!
      if (a === '--') { urls.push(...args.slice(i + 1)); break }
      if ((a === '-o' || a === '--output' || /^-[a-zA-Z]*o$/.test(a)) && args[i + 1]) recordOpaqueTarget(args[++i]!)
      else if (a.startsWith('--output=')) recordOpaqueTarget(a.slice(9))
      else if (/^-o.+/.test(a)) recordOpaqueTarget(a.slice(2))
      else if (a === '--output-dir' && args[i + 1]) outputDir = args[++i]!
      else if (a.startsWith('--output-dir=')) outputDir = a.slice(13)
      else if (a === '--remote-name' || /^-[a-zA-Z]*O[a-zA-Z]*$/.test(a)) remoteName = true
      else if (/^https?:\/\//i.test(a)) urls.push(a)
    }
    if (remoteName) {
      for (const u of urls) {
        const base = u.replace(/[?#].*$/, '').split('/').pop() ?? ''
        if (base) recordOpaqueTarget(outputDir ? outputDir.replace(/[\\/]+$/, '') + '/' + base : base)
      }
    }
  } else if (effProgram === 'wget') {
    let dirPrefix = ''
    const urls: string[] = []
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!
      if (a === '--') { urls.push(...args.slice(i + 1)); break }
      if ((a === '-O' || a === '--output-document' || /^-[a-zA-Z]*O$/.test(a)) && args[i + 1]) recordOpaqueTarget(args[++i]!)
      else if (a.startsWith('--output-document=')) recordOpaqueTarget(a.slice(18))
      else if (/^-O.+/.test(a)) recordOpaqueTarget(a.slice(2))
      else if ((a === '-P' || a === '--directory-prefix') && args[i + 1]) dirPrefix = args[++i]!
      else if (a.startsWith('--directory-prefix=')) dirPrefix = a.slice(19)
      else if (/^-P.+/.test(a)) dirPrefix = a.slice(2)
      else if (/^https?:\/\//i.test(a)) urls.push(a)
    }
    if (dirPrefix) {
      for (const u of urls) {
        const base = u.replace(/[?#].*$/, '').split('/').pop() ?? ''
        if (base) recordOpaqueTarget(dirPrefix.replace(/[\\/]+$/, '') + '/' + base)
      }
    }
  }
  if (effProgram === 'sed' && args.some((a) => /^-i|^--in-place/.test(a))) {
    const ops = readerFileOperands('bash', 'sed', effWords)
    for (const op of ops) recordAt(op.value, null, false)
  }
  if (effProgram === 'dd') {
    const ofArg = args.find((a) => a.startsWith('of='))
    if (ofArg) {
      const content = staticStageInput(pipe, pipeIndex, scope)
      recordAt(ofArg.slice(3), content, false)
    }
  }
}

function extractMakeRecipes(content: string): string {
  const rawLines = content.split(/\r?\n/)
  const joined: string[] = []
  for (let i = 0; i < rawLines.length; i++) {
    let line = rawLines[i]!
    while (line.endsWith('\\') && i + 1 < rawLines.length) {
      line = line.slice(0, -1) + ' ' + rawLines[++i]!.replace(/^\t/, '')
    }
    joined.push(line)
  }
  const cmds: string[] = []
  for (const line of joined) {
    for (const m of line.matchAll(/\$\(\s*shell\s+([^)]+)\)/g)) cmds.push(m[1]!.trim())
    if (line.startsWith('\t')) {
      const recipe = line.replace(/^\t+/, '').replace(/^[@+-]+/, '').trim()
      if (recipe) cmds.push(recipe)
    } else if (/^[^#\s][^:=]*:(?!=)/.test(line) && line.includes(';')) {
      const semi = line.indexOf(';')
      const recipe = line.slice(semi + 1).replace(/^[@+-]+/, '').trim()
      if (recipe) cmds.push(recipe)
    }
  }
  return cmds.join('\n')
}

function buildStageEnv(stage: Stage, scope: Scope): Map<string, StageEnvEntry> {
  const stageEnv = new Map<string, StageEnvEntry>()
  for (const [k, v] of scope.vars) {
    const entry: StageEnvEntry = v.value !== undefined ? { value: v.value, dynamic: v.dynamic } : { value: '', dynamic: true }
    if (v.value === undefined && !v.dynamic) continue
    stageEnv.set(k, entry)
    if (stage.shell === 'powershell' && k.startsWith('env:')) {
      const bare = k.slice(4)
      stageEnv.set(bare.toUpperCase(), entry)
      stageEnv.set(bare.toLowerCase(), entry)
    } else if (stage.shell === 'cmd') {
      stageEnv.set(k.toUpperCase(), entry)
    }
  }
  for (const ea of stage.envAssigns ?? []) {
    const res = resolveBashText(ea.value, undefined, scope)
    stageEnv.set(ea.name, { value: res.value, dynamic: ea.dynamic || res.dynamic })
  }
  return stageEnv
}

function getEnvCaseInsensitive(stageEnv: Map<string, StageEnvEntry>, name: string): StageEnvEntry | undefined {
  const exact = stageEnv.get(name)
  if (exact) return exact
  const low = name.toLowerCase()
  for (const [k, v] of stageEnv) if (k.toLowerCase() === low) return v
  return undefined
}

function hasActiveGlob(pattern: string): boolean {
  return /[*?[{]/.test(pattern.replace(/\\./g, ''))
}

function joinDirState(base: DirState, rel: string, relPattern?: string): DirState {
  if (!rel) return cloneDirState(base)
  const path = base.unknown ? '' : resolveRelPath(base.path, rel)
  const candidates = base.candidates?.map((c) => resolveRelPath(c, rel))
  let pattern: string | undefined
  if (base.pattern || (relPattern && hasActiveGlob(relPattern))) {
    const basePat = base.pattern ?? (base.path ? literal(base.path) : '')
    pattern = resolveRelPath(basePat, relPattern ?? literal(rel))
  }
  return {
    path,
    ...(pattern ? { pattern } : {}),
    ...(candidates?.length ? { candidates } : {}),
    ...(base.unknown ? { unknown: true } : {}),
  }
}

function resolveTildePath(
  raw: string,
  quoted: boolean,
  shell: Shell,
  stageEnv: Map<string, StageEnvEntry>,
  scope: Scope,
  oldDirOverride?: DirState,
): DirState | null {
  if (!raw.startsWith('~')) return null
  if (quoted && shell !== 'powershell') return null
  if (raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\')) {
    const rest = raw.length > 2 ? raw.slice(2) : ''
    const home = stageEnv.get('HOME')
    if (home) {
      if (home.dynamic) return { path: '', unknown: true }
      const base = home.value ? normalizePath(home.value) : '~'
      return { path: rest ? resolveRelPath(base, rest) : base }
    }
    return { path: normalizePath(raw) }
  }
  if (shell === 'powershell') return null
  if (raw === '~-' || raw.startsWith('~-/') || raw.startsWith('~-\\')) {
    const rest = raw.length > 3 ? raw.slice(3) : ''
    const oldDir = oldDirOverride ?? scope.oldDir
    if (oldDir.unknown) return { path: '', unknown: true }
    return joinDirState(oldDir, rest)
  }
  if (raw === '~+' || raw.startsWith('~+/') || raw.startsWith('~+\\')) {
    const rest = raw.length > 3 ? raw.slice(3) : ''
    if (scope.dir.unknown) return { path: '', unknown: true }
    return joinDirState(scope.dir, rest)
  }
  const stackM = /^~([+-]?\d+)(?:$|[\\/](.*))/.exec(raw)
  if (stackM) {
    const idxTok = stackM[1]!
    const rest = stackM[2] ?? ''
    if (idxTok.startsWith('-')) return { path: '', unknown: true }
    const n = Number(idxTok)
    const fullStack: DirState[] = [scope.dir, ...[...scope.dirStack].reverse()]
    if (Number.isInteger(n) && n >= 0 && n < fullStack.length && !fullStack[n]!.unknown) {
      return joinDirState(fullStack[n]!, rest)
    }
    return { path: '', unknown: true }
  }
  if (/^~[A-Za-z_][A-Za-z0-9_.-]*(?:$|[\\/])/.test(raw)) {
    return { path: '', unknown: true }
  }
  return null
}

function resolveDir(
  base: DirState,
  targetWord: ShellWord,
  unresolved: boolean,
  shell: Shell,
  stageEnv: Map<string, StageEnvEntry>,
  scope: Scope,
  useCdpath: boolean,
  oldDirOverride?: DirState,
): DirState {
  if (unresolved) return { path: '', unknown: true }
  const raw = targetWord.value
  const tilde = resolveTildePath(raw, targetWord.quoted, shell, stageEnv, scope, oldDirOverride)
  if (tilde) {
    if (!tilde.unknown && (!targetWord.quoted || shell === 'powershell') && hasActiveGlob(targetWord.pattern)) {
      const home = stageEnv.get('HOME')
      const pat = (raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\')) && home && !home.dynamic && home.value
        ? normalizePath(literal(home.value) + targetWord.pattern.slice(1))
        : normalizePath(targetWord.pattern)
      return { ...tilde, pattern: pat }
    }
    return tilde
  }
  if (isAbsPath(raw)) {
    const activeGlob = (!targetWord.quoted || shell === 'powershell') && hasActiveGlob(targetWord.pattern)
    return {
      path: normalizePath(raw),
      ...(activeGlob ? { pattern: normalizePath(targetWord.pattern) } : {}),
    }
  }
  const cands = new Set<string>()
  let unknown = !!base.unknown
  let capped = false
  const addCand = (p: string): boolean => {
    pastDeadline(scope.budget.until)
    if (++scope.budget.steps > 4096) {
      unknown = true
      capped = true
      cands.clear()
      return false
    }
    if (p) cands.add(p)
    if (cands.size > 32) {
      unknown = true
      capped = true
      cands.clear()
      return false
    }
    return true
  }
  if (useCdpath && shell === 'bash' && !/^\.\.?(?:$|[\\/])/.test(raw)) {
    const cdpathEnv = stageEnv.get('CDPATH')
    const cdpathArr = !cdpathEnv ? scope.arrays.get('cdpath') : undefined
    if (cdpathEnv?.dynamic) {
      unknown = true
    } else if (cdpathEnv || cdpathArr?.length) {
      const entries = cdpathEnv ? cdpathEnv.value.split(':') : cdpathArr!
      for (const entry of entries) {
        if (entry === '' || entry === '.') {
          if (base.unknown) unknown = true
          else if (!addCand(resolveRelPath(base.path, raw))) break
          continue
        }
        const t = resolveTildePath(entry, false, 'bash', stageEnv, scope, oldDirOverride)
        if (t) {
          if (t.unknown) unknown = true
          else {
            if (!addCand(resolveRelPath(t.path, raw))) break
            for (const tc of t.candidates ?? []) {
              if (!addCand(resolveRelPath(tc, raw))) break
            }
            if (capped) break
          }
        } else if (isAbsPath(entry)) {
          if (!addCand(resolveRelPath(entry, raw))) break
        } else if (base.unknown) {
          unknown = true
        } else {
          if (!addCand(resolveRelPath(resolveRelPath(base.path, entry), raw))) break
          for (const bc of base.candidates ?? []) {
            if (!addCand(resolveRelPath(resolveRelPath(bc, entry), raw))) break
          }
          if (capped) break
        }
      }
    }
    if (!capped && scope.cdableVars && /^[A-Za-z_]\w*$/.test(raw)) {
      const v = stageEnv.get(raw)
      if (v && !v.dynamic && v.value) addCand(normalizePath(v.value))
      else unknown = true
    }
  }
  if (scope.cdSpell && useCdpath) unknown = true
  const path = unknown ? '' : resolveRelPath(base.path, raw)
  if (!capped) {
    for (const bc of base.candidates ?? []) {
      if (!addCand(resolveRelPath(bc, raw))) break
    }
  }
  cands.delete(path)
  let pattern: string | undefined
  const targetGlob = (!targetWord.quoted || shell === 'powershell') && hasActiveGlob(targetWord.pattern)
  if (base.pattern || targetGlob) {
    const basePat = base.pattern ?? (base.path ? literal(base.path) : '')
    pattern = resolveRelPath(basePat, targetGlob ? targetWord.pattern : literal(raw))
  }
  return {
    path,
    ...(pattern ? { pattern } : {}),
    ...(cands.size ? { candidates: [...cands] } : {}),
    ...(unknown ? { unknown: true } : {}),
  }
}

function applyDirToStage(stage: Stage, dir: DirState): void {
  if (dir.path) stage.cwd = dir.path
  else delete stage.cwd
  if (dir.pattern) stage.cwdPattern = dir.pattern
  if (dir.candidates?.length) stage.cwdCandidates = [...dir.candidates]
  if (dir.unknown) stage.cwdUnknown = true
}

function stageOldDirOverride(stage: Stage, scope: Scope): DirState | undefined {
  const oldOverride = stage.envAssigns?.find((ea) => ea.name === 'OLDPWD')
  if (!oldOverride) return undefined
  if (oldOverride.dynamic) return { path: '', unknown: true }
  const res = resolveBashText(oldOverride.value, undefined, scope)
  return res.dynamic ? { path: '', unknown: true } : { path: normalizePath(res.value) }
}

function rotateDirStack(scope: Scope, sign: '+' | '-', n: number, keepPrevCandidate = false): void {
  if (sign === '-' && scope.dirStack.length === 0) {
    scope.oldDir = cloneDirState(scope.dir)
    scope.dir = { path: '', unknown: true }
    return
  }
  const prev = cloneDirState(scope.dir)
  const full = [prev, ...[...scope.dirStack].reverse()]
  const idx = sign === '+' ? n : full.length - 1 - n
  if (idx >= 0 && idx < full.length) {
    if (idx === 0) return
    const rotated = [...full.slice(idx), ...full.slice(0, idx)]
    scope.oldDir = prev
    const next = cloneDirState(rotated[0]!)
    if (keepPrevCandidate && prev.path && prev.path !== next.path) {
      const merged = new Set<string>([...(next.candidates ?? []), prev.path, ...(prev.candidates ?? [])])
      merged.delete(next.path)
      if (merged.size > 32) { next.unknown = true; delete next.candidates }
      else if (merged.size) next.candidates = [...merged]
    }
    scope.dir = next
    scope.dirStack = rotated.slice(1).reverse()
  } else {
    scope.oldDir = prev
    scope.dir = { path: '', unknown: true }
  }
}

function updateCwd(
  effProgram: string,
  effWords: ShellWord[],
  unresolvedIndices: Set<number>,
  stage: Stage,
  pipe: Pipeline,
  stageEnv: Map<string, StageEnvEntry>,
  scope: Scope,
  oldDirOverride?: DirState,
): void {
  const effArgs = effWords.slice(1).map((x) => x.value)

  if (stage.shell === 'bash') {
    if (pipe.length > 1) return
    if (effProgram === 'shopt') {
      const enable = effArgs.includes('-s')
      const disable = effArgs.includes('-u')
      if (enable || disable) {
        if (effArgs.includes('cdable_vars')) scope.cdableVars = enable
        if (effArgs.includes('cdspell')) scope.cdSpell = enable
      }
      return
    }
    if (effProgram === 'setopt' || effProgram === 'unsetopt') {
      const enable = effProgram === 'setopt'
      for (const a of effArgs) {
        const norm = a.toLowerCase().replace(/_/g, '')
        if (norm === 'cdablevars') scope.cdableVars = enable
        if (norm === 'nocdablevars') scope.cdableVars = !enable
        if (norm === 'cdspell') scope.cdSpell = enable
      }
      return
    }
    if (effProgram === 'cd') {
      let i = 0
      let sawDashDash = false
      while (i < effArgs.length && /^-[LPe@]+$/.test(effArgs[i]!)) i++
      if (effArgs[i] === '--') { sawDashDash = true; i++ }
      const targetIdx = i + 1
      const targetWord = effWords[targetIdx]
      const secondWord = effWords[targetIdx + 1]
      const prev = cloneDirState(scope.dir)
      if (!targetWord) {
        const home = stageEnv.get('HOME')
        scope.oldDir = prev
        if (home) scope.dir = home.dynamic ? { path: '', unknown: true } : { path: home.value ? normalizePath(home.value) : '~' }
        else scope.dir = { path: '~' }
      } else if (targetWord.value === '-' && !secondWord) {
        const dest = oldDirOverride ?? cloneDirState(scope.oldDir)
        scope.oldDir = prev
        scope.dir = dest
      } else if (!sawDashDash && !secondWord && /^([+-])(\d+)$/.test(targetWord.value) &&
        !(scope.posixDialect === 'bash' && targetWord.value.startsWith('+'))) {
        const m = /^([+-])(\d+)$/.exec(targetWord.value)!
        if (scope.posixDialect === 'zsh') rotateDirStack(scope, m[1] as '+' | '-', Number(m[2]!))
        else if (scope.posixDialect !== 'bash') {
          rotateDirStack(scope, m[1] as '+' | '-', Number(m[2]!), true)
          if (m[1] === '+' && !prev.unknown) {
            const named = resolveDir(prev, targetWord, unresolvedIndices.has(targetIdx), 'bash', stageEnv, scope, true, oldDirOverride)
            const merged = new Set<string>([...(scope.dir.candidates ?? []), ...(named.path ? [named.path] : []), ...(named.candidates ?? [])])
            merged.delete(scope.dir.path)
            if (named.unknown || scope.dir.unknown || merged.size > 32) scope.dir = { path: '', unknown: true }
            else if (merged.size) scope.dir = { ...scope.dir, candidates: [...merged] }
          }
        }
      } else if (secondWord) {
        if (scope.posixDialect === 'zsh') {
          if (unresolvedIndices.has(targetIdx) || unresolvedIndices.has(targetIdx + 1) || prev.unknown) {
            scope.oldDir = prev
            scope.dir = { path: '', unknown: true }
          } else if (isAbsPath(prev.path) && prev.path.includes(targetWord.value)) {
            const nextPath = normalizePath(prev.path.replace(targetWord.value, secondWord.value))
            const nextCands = prev.candidates?.filter((c) => c.includes(targetWord.value)).map((c) => normalizePath(c.replace(targetWord.value, secondWord.value)))
            scope.oldDir = prev
            scope.dir = { path: nextPath, ...(nextCands?.length ? { candidates: nextCands.slice(0, 32) } : {}) }
          }
        }
      } else {
        const nextDir = resolveDir(prev, targetWord, unresolvedIndices.has(targetIdx), 'bash', stageEnv, scope, true, oldDirOverride)
        scope.oldDir = prev
        scope.dir = nextDir
      }
    } else if (effProgram === 'pushd') {
      let i = 0
      let noCd = false
      while (i < effArgs.length) {
        const a = effArgs[i]!
        if (a === '--') { i++; break }
        if (a === '-n') { noCd = true; i++; continue }
        if (/^-[a-zA-Z]+$/.test(a)) { if (a.includes('n')) noCd = true; i++; continue }
        break
      }
      const targetIdx = i + 1
      const targetWord = effWords[targetIdx]
      if (!targetWord) {
        if (!noCd) {
          if (scope.dirStack.length > 0) {
            const top = scope.dirStack.pop()!
            scope.dirStack.push(cloneDirState(scope.dir))
            scope.oldDir = cloneDirState(scope.dir)
            scope.dir = top
          } else {
            scope.oldDir = cloneDirState(scope.dir)
            scope.dir = { path: '', unknown: true }
          }
        }
      } else if (/^([+-])(\d+)$/.test(targetWord.value)) {
        const m = /^([+-])(\d+)$/.exec(targetWord.value)!
        if (!noCd) rotateDirStack(scope, m[1] as '+' | '-', Number(m[2]!))
      } else if (targetWord.value === '-') {
        const nextDir = oldDirOverride ?? cloneDirState(scope.oldDir)
        if (noCd) {
          scope.dirStack.push(nextDir)
        } else {
          scope.dirStack.push(cloneDirState(scope.dir))
          scope.oldDir = cloneDirState(scope.dir)
          scope.dir = nextDir
        }
      } else {
        const nextDir = resolveDir(scope.dir, targetWord, unresolvedIndices.has(targetIdx), 'bash', stageEnv, scope, true, oldDirOverride)
        if (noCd) {
          scope.dirStack.push(nextDir)
        } else {
          scope.dirStack.push(cloneDirState(scope.dir))
          scope.oldDir = cloneDirState(scope.dir)
          scope.dir = nextDir
        }
      }
    } else if (effProgram === 'popd') {
      let i = 0
      let noCd = false
      while (i < effArgs.length) {
        const a = effArgs[i]!
        if (a === '--') { i++; break }
        if (a === '-n') { noCd = true; i++; continue }
        if (/^-[a-zA-Z]+$/.test(a)) { if (a.includes('n')) noCd = true; i++; continue }
        break
      }
      const idxArg = effArgs[i]
      const m = idxArg ? /^([+-])(\d+)$/.exec(idxArg) : null
      const listLen = scope.dirStack.length + 1
      const idx = !idxArg ? 0 : m ? (m[1] === '+' ? Number(m[2]) : listLen - 1 - Number(m[2])) : -1
      if (idxArg && !m) {
        scope.oldDir = cloneDirState(scope.dir)
        scope.dir = { path: '', unknown: true }
      } else if (idx === 0) {
        if (noCd) {
          scope.dir = { path: '', unknown: true }
        } else {
          scope.oldDir = cloneDirState(scope.dir)
          if (scope.dirStack.length > 0) scope.dir = scope.dirStack.pop()!
          else scope.dir = { path: '', unknown: true }
        }
      } else if (idx > 0 && idx < listLen) {
        scope.dirStack.splice(scope.dirStack.length - idx, 1)
      }
    }
  } else if (stage.shell === 'powershell' && /^(?:set|push|pop)-location$/.test(effProgram)) {
    const b = psArguments(effArgs, ['path', 'literalpath', 'stackname'], ['passthru'])
    const stackName = (b.bound.get('stackname')?.[0] ?? '').toLowerCase()
    const stack = scope.psDirStacks.get(stackName) ?? []
    const path = b.bound.get('literalpath')?.[0] ?? b.bound.get('path')?.[0] ?? b.positional[0]
    if (effProgram === 'push-location') {
      stack.push(cloneDirState(scope.dir))
      scope.psDirStacks.set(stackName, stack)
    }
    if (effProgram === 'pop-location') {
      scope.oldDir = cloneDirState(scope.dir)
      const popped = stack.pop()
      scope.dir = popped ?? { path: '', unknown: true }
    } else if (path !== undefined) {
      const pathIdx = effWords.findIndex((ew, idx) => idx > 0 && ew.value === path)
      const pathUnres = pathIdx > 0 && unresolvedIndices.has(pathIdx)
      if (path === '-') {
        const dest = cloneDirState(scope.oldDir)
        scope.oldDir = cloneDirState(scope.dir)
        scope.dir = dest
      } else if (path === '+') {
        scope.oldDir = cloneDirState(scope.dir)
        scope.dir = { path: '', unknown: true }
      } else if (/^(?:env:|(?:microsoft\.powershell\.core\\)?environment::)/i.test(path)) {
        scope.oldDir = cloneDirState(scope.dir)
        scope.dir = { path: '' }
      } else {
        const prev = cloneDirState(scope.dir)
        const pw = pathIdx > 0 ? effWords[pathIdx]! : shellWord(path)
        const nextDir = resolveDir(prev, pw, pathUnres, 'powershell', stageEnv, scope, false)
        scope.oldDir = prev
        scope.dir = nextDir
      }
    }
  } else if (stage.shell === 'cmd') {
    if (effProgram === 'cd' || effProgram === 'chdir') {
      const restIdx: number[] = []
      for (let k = 1; k < effWords.length; k++) if (!/^\/d$/i.test(effWords[k]!.value)) restIdx.push(k)
      if (restIdx.length) {
        const unres = restIdx.some((k) => unresolvedIndices.has(k))
        const joined = restIdx.map((k) => effWords[k]!.value).join(' ')
        scope.oldDir = cloneDirState(scope.dir)
        scope.dir = resolveDir(scope.dir, shellWord(joined), unres, 'cmd', stageEnv, scope, false)
      }
    } else if (effProgram === 'pushd' && effArgs.length) {
      const unres = effWords.slice(1).some((_, k) => unresolvedIndices.has(k + 1))
      scope.dirStack.push(cloneDirState(scope.dir))
      scope.oldDir = cloneDirState(scope.dir)
      scope.dir = resolveDir(scope.dir, shellWord(effArgs.join(' ')), unres, 'cmd', stageEnv, scope, false)
    } else if (effProgram === 'popd') {
      scope.oldDir = cloneDirState(scope.dir)
      scope.dir = scope.dirStack.length > 0 ? scope.dirStack.pop()! : { path: '', unknown: true }
    }
  }
}

export type GlobAtom = { accepts: (c: string) => boolean; many?: boolean }

function globClass(pattern: string, start: number): { atom: GlobAtom; end: number } | null {
  const classes: Record<string, RegExp> = {
    alnum: /[\p{L}\p{N}]/u, alpha: /\p{L}/u, blank: /[ \t]/, cntrl: /[\x00-\x1f\x7f]/,
    digit: /[0-9]/, graph: /[!-~]/, lower: /[a-z]/, print: /[ -~]/, punct: /[!-/:-@[-~]/,
    space: /\s/, upper: /[A-Z]/, xdigit: /[0-9a-f]/i, word: /\w/,
  }
  const tests: ((c: string) => boolean)[] = []
  let i = start + 1
  const invert = pattern[i] === '!' || pattern[i] === '^'
  if (invert) i++
  for (; i < pattern.length; i++) {
    if (pattern[i] === ']' && tests.length) {
      return { atom: { accepts: (c) => tests.some((test) => test(c)) !== invert }, end: i }
    }
    if (pattern.startsWith('[:', i)) {
      const m = /^\[:([a-z]+):\]/.exec(pattern.slice(i))
      const cls = m && classes[m[1]!]
      if (m && cls) { tests.push((c) => cls.test(c)); i += m[0].length - 1; continue }
    }
    const char = pattern[i] === '\\' && i + 1 < pattern.length ? pattern[++i]! : pattern[i]!
    const low = char.toLowerCase()
    const hi = pattern[i + 1] === '-' && pattern[i + 2] !== ']' ? pattern[i + 2]?.toLowerCase() : undefined
    if (hi) {
      tests.push((c) => c.toLowerCase() >= low && c.toLowerCase() <= hi)
      i += 2
    } else tests.push((c) => c.toLowerCase() === low)
  }
  return null
}

function globAtoms(pattern: string): GlobAtom[] {
  const atoms: GlobAtom[] = []
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!
    if (c === '*' || c === '?') atoms.push({ accepts: () => true, many: c === '*' })
    else {
      const group = c === '[' ? globClass(pattern, i) : null
      if (group) { atoms.push(group.atom); i = group.end; continue }
      const char = (c === '\\' && i + 1 < pattern.length ? pattern[++i]! : c).toLowerCase()
      atoms.push({ accepts: (ch) => ch.toLowerCase() === char })
    }
  }
  return atoms
}

export function globMeets(pattern: string, target: string, banned: readonly string[] = [], suffix?: GlobAtom[]): boolean {
  const left = globAtoms(pattern)
  const right = [...globAtoms(target), ...(suffix ?? [])]
  const alphabet = new Set<string>([...pattern, ...target, ...Array.from({ length: 95 }, (_, i) => String.fromCharCode(i + 32))])
  for (const c of [...alphabet]) {
    const cp = c.codePointAt(0)!
    if (cp > 33) alphabet.add(String.fromCodePoint(cp - 1))
    if (cp < 0x10ffff) alphabet.add(String.fromCodePoint(cp + 1))
  }
  alphabet.delete('/')
  alphabet.delete('\u0000')
  const prefixes = ['', ...banned.flatMap((s) => Array.from({ length: s.length }, (_, i) => s.slice(0, s.length - i)))]
    .sort((a, b) => b.length - a.length)
  const todo: [number, number, string][] = [[0, 0, '']]
  const seen = new Set<string>()
  for (const [i, j, tail] of todo) {
    const key = `${i}:${j}:${tail}`
    if (seen.has(key)) continue
    seen.add(key)
    if (seen.size > 10000) return true
    const a = left[i]
    const b = right[j]
    if (!a && !b && !banned.includes(tail)) return true
    if (a?.many) todo.push([i + 1, j, tail])
    if (b?.many) todo.push([i, j + 1, tail])
    if (!a || !b) continue
    const tails = new Set<string>()
    for (const c of alphabet) {
      if (!a.accepts(c) || !b.accepts(c)) continue
      tails.add(prefixes.find((p) => (tail + c.toLowerCase()).endsWith(p)) ?? '')
      if (!banned.length) break
    }
    for (const t of tails) todo.push([a.many ? i : i + 1, b.many ? j : j + 1, t])
  }
  return false
}

function* braceRange(text: string): Generator<string> {
  const m = /^(-?\d+|[a-zA-Z])\.\.(-?\d+|[a-zA-Z])(?:\.\.(-?\d+))?$/.exec(text)
  if (!m) return
  const letters = /^[a-zA-Z]$/.test(m[1]!)
  if (letters !== /^[a-zA-Z]$/.test(m[2]!)) return
  const start = letters ? m[1]!.charCodeAt(0) : Number(m[1])
  const end = letters ? m[2]!.charCodeAt(0) : Number(m[2])
  const step = Math.max(1, Math.abs(Number(m[3] ?? 1)))
  if (![start, end, step].every(Number.isSafeInteger)) return
  const dir = start <= end ? 1 : -1
  const width = !letters && m.slice(1, 3).some((s) => /^-?0\d/.test(s!)) ? Math.max(m[1]!.length, m[2]!.length) : 0
  for (let n = start; dir * (end - n) >= 0; n += dir * step) {
    if (letters) yield String.fromCharCode(n)
    else yield n < 0 ? '-' + String(-n).padStart(width - 1, '0') : String(n).padStart(width, '0')
  }
}

export function widenBraces(pattern: string): { broader: string; slashInBraces: boolean } {
  let broader = pattern
  let slashInBraces = false
  while (/\{[^{}]*\}/.test(broader)) {
    if (/\{[^{}]*\/[^{}]*\}/.test(broader)) slashInBraces = true
    broader = broader.replace(/\{[^{}]*\}/g, '*')
  }
  return { broader, slashInBraces }
}

export function* bracePaths(pattern: string, depth = 0): Generator<string> {
  if (depth >= 16) {
    yield widenBraces(pattern).broader
    return
  }
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] === '\\') { i++; continue }
    if (pattern[i] !== '{') continue
    if (pattern.indexOf('}', i + 1) < 0) break
    let nesting = 1
    let from = i + 1
    const parts: string[] = []
    for (let j = i + 1; j < pattern.length; j++) {
      if (pattern[j] === '\\') { j++; continue }
      if (pattern[j] === '{') nesting++
      if (pattern[j] === '}') nesting--
      if (!nesting) {
        const tail = pattern.slice(from, j)
        let expanded = false
        for (const part of parts.length ? [...parts, tail] : braceRange(tail)) {
          expanded = true
          yield* bracePaths(pattern.slice(0, i) + part + pattern.slice(j + 1), depth + 1)
        }
        if (expanded) return
        break
      }
      if (pattern[j] === ',' && nesting === 1) {
        parts.push(pattern.slice(from, j))
        from = j + 1
      }
    }
  }
  yield pattern
}

export function matchesExpandedWord(
  w: ShellWord,
  providerGlob: boolean,
  matchLiteral: (path: string) => boolean,
  matchGlob: (pattern: string, dotGlob: boolean) => boolean,
): boolean {
  if (matchLiteral(w.value)) return true
  const pattern = providerGlob ? w.value.replace(/\\/g, '/') : w.pattern
  if (!/[{*?[]/.test(pattern.replace(/\\./g, ''))) return false
  let variants = 0
  for (const p of bracePaths(pattern)) {
    const syntax = p.replace(/\\./g, '')
    if (/[*?[]/.test(syntax) ? matchGlob(p, providerGlob) : matchLiteral(p.replace(/\\(.)/g, '$1'))) return true
    if (++variants >= 1024) {
      const wide = widenBraces(pattern)
      return wide.slashInBraces || matchGlob(wide.broader, true)
    }
  }
  return false
}

function expandBraceWords(w: ShellWord): ShellWord[] {
  if (!w.pattern.replace(/\\./g, '').includes('{')) return [w]
  const out: ShellWord[] = []
  for (const p of bracePaths(w.pattern)) {
    out.push({ value: p.replace(/\\(.)/g, '$1'), pattern: p, quoted: false })
    if (out.length > 64) {
      const broader = widenBraces(w.pattern).broader
      return [w, { value: broader, pattern: broader, quoted: false }]
    }
  }
  return out.length > 1 ? out : [w]
}

export function patternReadOperands(name: string, args: ShellWord[]): ShellWord[] {
  const paths: ShellWord[] = []
  const fileOptValues: ShellWord[] = []
  let options = true
  let patternOption = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    const a = arg.value
    if (options && a === '--') { options = false; continue }
    if (!options || a === '-' || !a.startsWith('-')) {
      paths.push(...expandBraceWords(arg))
      continue
    }
    if (a.startsWith('--')) {
      const [option, value] = a.split('=', 2)
      if (/^(?:--regexp|--expression|--file)$/.test(option!)) patternOption = true
      else if (option!.length > 3 && ['--regexp', '--expression'].some((o) => o.startsWith(option!))) patternOption = true
      else if (/awk$/.test(name) && value !== undefined && option!.length > 3 && '--source'.startsWith(option!)) patternOption = true
      if (option === '--file') {
        if (value !== undefined) {
          const eq = arg.pattern.indexOf('=')
          fileOptValues.push({ value, pattern: eq >= 0 ? arg.pattern.slice(eq + 1) : value, quoted: arg.quoted })
        } else if (args[i + 1]) fileOptValues.push(args[++i]!)
        continue
      }
      if (value === undefined && /^(?:--regexp|--expression|--glob|--iglob|--include|--exclude|--exclude-dir|--exclude-from|--type|--type-not|--max-count|--max-depth|--context|--before-context|--after-context|--field-separator|--assign|--encoding|--sort|--sortr)$/.test(option!)) {
        if (args[i + 1]) {
          const exp = expandBraceWords(args[++i]!)
          if (exp.length > 1) paths.push(...exp.slice(1))
        }
      }
      continue
    }
    const values = /^(?:awk|gawk|mawk|nawk)$/.test(name) ? /[Ffv]/ : name === 'sed' ? /[efl]/ : name === 'rg' ? /[efgTtmABCdjE]/ : /[efdDmABC]/
    for (let j = 1; j < a.length; j++) {
      const flag = a[j]!
      if (flag === 'e' && /awk$/.test(name) && j < a.length - 1) { patternOption = true; break }
      if (!values.test(flag)) continue
      if (flag === 'e' || flag === 'f') patternOption = true
      if (flag === 'f') {
        if (j === a.length - 1 && args[i + 1]) fileOptValues.push(args[++i]!)
        else if (j < a.length - 1) {
          const rest = a.slice(j + 1)
          fileOptValues.push({ value: rest, pattern: arg.pattern.slice(arg.pattern.indexOf(flag) + 1), quoted: arg.quoted })
        }
        break
      }
      if (j === a.length - 1 && args[i + 1]) {
        const exp = expandBraceWords(args[++i]!)
        if (exp.length > 1) paths.push(...exp.slice(1))
      }
      break
    }
  }
  return [...fileOptValues, ...(patternOption ? paths : paths.slice(1))]
}

export function gitGrepOperands(args: ShellWord[]): ShellWord[] {
  const sep = args.findIndex((w) => w.value === '--')
  const before = sep < 0 ? args : args.slice(0, sep)
  const patterns = new Set<ShellWord>()
  const drop = (w: ShellWord | undefined): boolean => {
    if (!w || (!w.quoted && hasActiveGlob(w.pattern)) || w.hasExpansion || w.procSub || w.value.includes('\u0000')) return false
    patterns.add(w)
    return true
  }
  let named = false
  let i = 0
  for (; i < before.length; i++) {
    const a = before[i]!.value
    if (/^[()]$/.test(a) || /^-\d+$/.test(a)) continue
    if (!a.startsWith('-') || a === '-') break
    if (/^--(?:text|ignore-case|word-regexp|invert-match|full-name|extended-regexp|basic-regexp|perl-regexp|fixed-strings|line-number|column|files-with-matches|name-only|files-without-match|null|only-matching|count|colou?r(?:=\w+)?|no-colou?r|break|heading|show-function|function-context|quiet|cached|untracked|no-index|exclude-standard|no-exclude-standard|recurse-submodules|textconv|no-textconv|all-match|and|or|not|(?:max-depth|max-count|threads|context|after-context|before-context)=\d+)$/.test(a)) continue
    if (/^--(?:max-depth|max-count|threads|context|after-context|before-context)$/.test(a)) { i++; continue }
    const cluster = /^-([aIiwvhHEGPFnlLczpWqro]*)(?:([ABCm])(\d*)|(e)(.*))?$/s.exec(a)
    if (!cluster) return args
    if (cluster[2] && !cluster[3]) i++
    if (!cluster[4]) continue
    named = true
    if (cluster[5]) patterns.add(before[i]!)
    else if (!drop(before[++i])) return args
  }
  const rest = before.slice(i)
  if (!named && (!rest.length || rest.some((w) => /^-./.test(w.value)) || !drop(rest[0]))) return args
  return args.filter((w) => !patterns.has(w))
}

export function canonicalProcPath(path: string): string {
  const abs = /^[\\/]/.test(path)
  const out: string[] = []
  const pid = /^(?:\d+|self|thread-self|\$\$)$/i
  for (const part of path.split(/[\\/]+/)) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (out.length && out.at(-1) !== '..') out.pop()
      else if (!abs) out.push('..')
      continue
    }
    out.push(part)
    if (!abs || !/^proc$/i.test(out[0] ?? '') || !pid.test(out[1] ?? '')) continue
    if (out.length === 3 && /^root$/i.test(out[2]!)) out.length = 0
    else if (out.length === 5 && /^task$/i.test(out[2]!) && pid.test(out[3]!) && /^root$/i.test(out[4]!)) out.length = 0
  }
  return (abs ? '/' : '') + out.join('/')
}

function secretReadTarget(path: string): string {
  const norm = canonicalProcPath(path)
  return /^\/proc\/[^/]+\/(?:task\/[^/]+\/)?cwd\/(?:.*\/)?environ$/i.test(norm) ? '/proc/self/environ' : norm
}

export function winSegment(part: string): string {
  return /^\.+$/.test(part) ? part : part.replace(/[. ]+$/, '') || part
}

const CREDENTIAL = new RegExp('credential|secret|token|passw|pgpass|netrc|npmrc|pypirc|kube(?!rnetes)|gcloud|(?<!mon|don|tur|hoc|joc)key(?!board|word|frame|note|stroke)|' +
  'auth(?!or(?!i[sz]))|\\.(?:pem|p12|pfx|ppk|jks|kdbx|gpg|asc|ovpn|tfvars|tfstate)\\b|(?:^|/)(?:id_|hosts\\.ya?ml$|shadow$|service.?account|ntuser)|' +
  '\\.(?:ssh|gnupg|aws|azure|docker|password-store)(?:/|$)|_history', 'i')
const HOME_ROOT = /^(?:~|\/HOME|\/root|(?:[A-Za-z]:)?(?:\/.*)?\/(?:[Uu]sers|USERS|home)\/[^/]+)(?=\/|$)/

export function credentialLike(path: string): boolean {
  const p = path.replace(/^.*::/, '').replace(/[\\/]+(?:\.[\\/]+)*/g, '/').replace(/(?<=.)\/\.?$/, '')
  if (CREDENTIAL.test(p) || /^(?:\/|[a-z]:(?:\/?|[^/].*)|c:\/(?:local)?appdata(?:\/.*)?|c:\/codex)$/i.test(p) || /^(?:~|\/|[a-z]:).*\/\.\.(?:\/|$)|(?:^|\/)\.\.\/\.\.(?:\/|$)/i.test(p)) return true
  const home = HOME_ROOT.exec(p)
  return !!home && /^(?:$|\/[._](?!(?:agent-services(?:\/codex)?$|(?:agent-services|agents|claude|codex)\/))|\/appdata(?!\/local\/temp\/)|\/library(?:\/|$))/i.test(p.slice(home[0].length))
}

let wide = false
export function screenWidely<T>(run: () => T): T {
  wide = true
  try { return run() } finally { wide = false }
}
export function wideSecret(path: string): boolean {
  return wide && (credentialLike(path) || /\.agent-services(?:[\\/]codex)?[\\/]*$/i.test(path))
}
export function wideGlob(pattern: string): boolean {
  return wide && (/[*?]/.test(pattern) || !/\w\(|\]::/.test(pattern)) && (!new RegExp(`\\.${SOURCE}$`, 'i').test(pattern) || credentialLike(pattern.replace(/[*?]/g, '')))
}

function isSecretLiteralPath(path: string): boolean {
  if (wideSecret(path)) return true
  const norm = canonicalProcPath(path)
  if (/^(?:\/)?proc\/(?:\d+|self|thread-self|\$\$)\/(?:task\/(?:\d+|self)\/)?environ$/i.test(norm)) return true
  const viaCwd = /^\/proc\/(?:\d+|self|thread-self|\$\$)\/(?:task\/(?:\d+|self)\/)?cwd\/(.+)$/i.exec(norm)
  if (viaCwd && /(?:^|\/)environ$/i.test(viaCwd[1]!)) return true
  const parts = norm.toLowerCase().split(/\/+/).map(winSegment)
  const name = parts.at(-1) ?? ''
  return parts.includes('.agent_secrets') ||
    ((/^\.env(?:\..+)?$/.test(name) || /.\.env$/.test(name)) && !/\.(?:example|sample|template|dist|defaults?)$/.test(name)) ||
    /^id_(?:rsa|ed25519|ecdsa|dsa)(?:_[\w-]*)?$/.test(name)
}

function literalUnknownCwdSecret(raw: string): boolean {
  if (!raw || raw === '-' || raw === '/dev/null' || isAbsPath(raw)) return false
  const norm = raw.replace(/\\/g, '/').replace(/\/+$/, '')
  const name = norm.toLowerCase().split(/\/+/).pop() ?? ''
  return name === 'environ'
}

function globUnknownCwdSecret(pattern: string): boolean {
  const clean = pattern.replace(/\/+$/, '')
  if (!clean || isAbsPath(clean)) return false
  const last = clean.split(/\/+/).pop() ?? ''
  return !!last && globMeets(last, 'environ')
}

function isUnknownCwdSecretWord(w: ShellWord, providerGlob = false): boolean {
  return matchesExpandedWord(w, providerGlob, literalUnknownCwdSecret, globUnknownCwdSecret)
}

function isUnknownCwdSecretPath(raw: string, pattern?: string, quoted = true, isPs = false): boolean {
  const pat = pattern ?? (quoted ? literal(raw) : raw)
  return isUnknownCwdSecretWord({ value: raw, pattern: pat, quoted }, isPs)
}

export function isMetadataOnly(stage: Stage, name: string, args: ShellWord[]): boolean {
  if (!name) return true
  if (stage.shell === 'powershell') {
    return /^(?:get-childitem|get-item|test-path|resolve-path|split-path|join-path|remove-item|write-output|write-host|set-location|push-location|pop-location|measure-object|set-alias|new-alias|remove-alias|get-alias|get-command|set-variable|new-variable|get-variable|remove-variable|new-item|set-item|function|filter)$/.test(name)
  }
  if (name === 'find') return !args.some((w) => /^-(?:exec|ok)(?:dir)?$/.test(w.value))
  if (name === 'git') {
    return /^(?:check-ignore|check-attr|ls-files|status|branch|tag|remote|rev-parse|symbolic-ref|commit|rm|reset|config|clean|mv|restore|checkout|switch|fetch|pull|push|merge|rebase|cherry-pick|init|clone|submodule|worktree|describe|shortlog|rev-list|count-objects|gc|fsck|prune|notes|reflog|bisect|add|stage)$/.test(gitCall(['git', ...args.map((w) => w.value)]).command)
  }
  return /^(?:ls|dir|vdir|stat|lstat|test|\[|\[\[|realpath|readlink|basename|dirname|pathchk|chmod|chown|chgrp|touch|mkdir|rmdir|rm|unlink|du|df|lsattr|getfacl|wc|echo|printf|true|false|cd|pwd|pushd|popd|export|unset|declare|typeset|local|readonly|alias|unalias|shopt|setopt|unsetopt|set|which|where|hash|help|man|info|kill|sleep|date|uname|id|whoami|hostname|ssh-keygen|ssh-add|attrib|icacls|takeown|del|erase|rd|md|ren|cmdkey)$/.test(name)
}

function fileReference(w: ShellWord): ShellWord | null {
  const v = w.value
  const m = /^(?:[^=@<]*=)?[@<](.+)$/.exec(v) ?? /^[^=@<\/]+@(.+)$/.exec(v)
  if (!m) return null
  const tail = m[1]!
  const semi = tail.indexOf(';')
  const value = semi > 0 ? tail.slice(0, semi) : tail
  const at = w.pattern.length - tail.length
  const pattern = w.pattern.endsWith(tail) ? w.pattern.slice(at, at + value.length) : value
  return { value, pattern, quoted: w.quoted }
}

export function candidatePaths(args: ShellWord[], shell: Shell): ShellWord[] {
  const out: ShellWord[] = []
  const add = (w: ShellWord) => {
    out.push(w)
    const v = w.value
    const ref = fileReference(w)
    if (ref) out.push(ref)
    const eq = v.indexOf('=')
    if (eq >= 0 && eq + 1 < v.length) {
      out.push({ value: v.slice(eq + 1), pattern: w.pattern.slice(w.pattern.indexOf('=') + 1), quoted: w.quoted })
    }
    if (shell === 'powershell' && /^[-\u2013\u2014\u2015][a-z][\w-]*:(.+)$/i.test(v)) {
      const colon = v.indexOf(':')
      out.push({ value: v.slice(colon + 1), pattern: v.slice(colon + 1), quoted: w.quoted })
    }
    if (/^file:\/\//i.test(v)) {
      const path = v.replace(/^file:\/\/(?:localhost)?/i, '')
      out.push({ value: path, pattern: path, quoted: w.quoted })
    }
    if (/^-[a-zA-Z](.+)$/.test(v) && !v.startsWith('--')) {
      const rest = v.slice(2)
      if (/^[.~/\\]|\/|id_|\.env|\.agent_secrets|proc|environ/i.test(rest)) {
        const restWord = { value: rest, pattern: rest, quoted: w.quoted }
        out.push(restWord)
        const restRef = fileReference(restWord)
        if (restRef) out.push(restRef)
      }
    }
    if (shell === 'powershell' && !w.quoted && v.includes(',')) {
      for (const part of v.split(',')) if (part) out.push({ value: part, pattern: part, quoted: false })
    }
  }
  for (const a of args) add(a)
  return out
}

function decodeJsPyStringEscapes(raw: string): string {
  return raw.replace(/\\(?:x([\da-fA-F]{2})|u([\da-fA-F]{4})|u\{([\da-fA-F]+)\}|([0-7]{1,3})|([nrtbfv'"\\]))/g, (_, x, u4, ub, oct, esc) => {
    if (x) return String.fromCharCode(parseInt(x, 16))
    if (u4) return String.fromCharCode(parseInt(u4, 16))
    if (ub) { const cp = parseInt(ub, 16); return cp <= 0x10ffff ? String.fromCodePoint(cp) : '' }
    if (oct) return String.fromCharCode(parseInt(oct, 8))
    const m: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', "'": "'", '"': '"', '\\': '\\' }
    return m[esc] ?? esc
  })
}

function foldInterpreterStrings(code: string): string {
  let s = code
  s = s.replace(/\bchr\s*\(\s*(0x[\da-f]+|\d+)\s*\)/gi, (_, n) => JSON.stringify(String.fromCodePoint(Number(n))))
  s = s.replace(/\bString\.fromCharCode\s*\(\s*((?:0x[\da-f]+|\d+)(?:\s*,\s*(?:0x[\da-f]+|\d+))*)\s*\)/gi, (_, list: string) => {
    const txt = list.split(',').map((x) => String.fromCodePoint(Number(x.trim()))).join('')
    return JSON.stringify(txt)
  })
  s = s.replace(/\bbytes\s*\(\s*\[\s*((?:0x[\da-f]+|\d+)(?:\s*,\s*(?:0x[\da-f]+|\d+))*)\s*\]\s*\)(?:\.decode\s*\([^)]*\))?/gi, (_, list: string) => {
    const txt = list.split(',').map((x) => String.fromCharCode(Number(x.trim()))).join('')
    return JSON.stringify(txt)
  })
  s = s.replace(/\bbytes\.fromhex\s*\(\s*(['"])([\da-fA-F\s]+)\1\s*\)(?:\.decode\s*\([^)]*\))?/gi, (_, _q, hex: string) => {
    const h = hex.replace(/\s+/g, '')
    let out = ''
    for (let i = 0; i + 1 < h.length; i += 2) out += String.fromCharCode(parseInt(h.slice(i, i + 2), 16))
    return JSON.stringify(out)
  })
  s = s.replace(/\b(?:base64\.)?b64decode\s*\(\s*b?(['"])([A-Za-z0-9+/=\s]+)\1\s*\)(?:\.decode\s*\([^)]*\))?/g, (full, _q, b64: string) => {
    try { return JSON.stringify(atob(b64.replace(/\s+/g, ''))) } catch { return full }
  })
  s = s.replace(/\bBuffer\.from\s*\(\s*(['"])([A-Za-z0-9+/=\s]+)\1\s*,\s*['"]base64['"]\s*\)(?:\.toString\s*\([^)]*\))?/g, (full, _q, b64: string) => {
    try { return JSON.stringify(atob(b64.replace(/\s+/g, ''))) } catch { return full }
  })
  s = s.replace(/\batob\s*\(\s*(['"])([A-Za-z0-9+/=\s]+)\1\s*\)/g, (full, _q, b64: string) => {
    try { return JSON.stringify(atob(b64.replace(/\s+/g, ''))) } catch { return full }
  })
  s = s.replace(/(['"])([^'"]*)\1\.join\s*\(\s*\[\s*((?:['"][^'"]*['"]\s*,?\s*)+)\]\s*\)/g, (_full, _q, sep: string, list: string) => {
    const items = [...list.matchAll(/(['"])((?:\\.|(?!\1).)*)\1/g)].map((m) => decodeJsPyStringEscapes(m[2]!))
    return JSON.stringify(items.join(decodeJsPyStringEscapes(sep)))
  })
  s = s.replace(/\[\s*((?:['"][^'"]*['"]\s*,?\s*)+)\]\.join\s*\(\s*(['"])([^'"]*)\2\s*\)/g, (_full, list: string, _q, sep: string) => {
    const items = [...list.matchAll(/(['"])((?:\\.|(?!\1).)*)\1/g)].map((m) => decodeJsPyStringEscapes(m[2]!))
    return JSON.stringify(items.join(decodeJsPyStringEscapes(sep)))
  })
  for (let pass = 0; pass < 6; pass++) {
    const next = s.replace(/(['"])((?:\\.|(?!\1).)*)\1\s*(?:\+|\.(?!\s*[A-Za-z_]))?\s*(['"])((?:\\.|(?!\3).)*)\3/g,
      (_m, _q1, a: string, _q2, b: string) => JSON.stringify(decodeJsPyStringEscapes(a) + decodeJsPyStringEscapes(b)))
    if (next === s) break
    s = next
  }
  return s
}

function extractCodeStringLiterals(code: string): string[] {
  const out: string[] = []
  for (let i = 0; i < code.length; i++) {
    const c = code[i]!
    if (c !== "'" && c !== '"' && c !== '`') continue
    const triple = (c === "'" || c === '"') && code.slice(i, i + 3) === c + c + c
    const start = i + (triple ? 3 : 1)
    let j = start
    while (j < code.length) {
      if (code[j] === '\\' && j + 1 < code.length) { j += 2; continue }
      if (triple ? code.slice(j, j + 3) === c + c + c : code[j] === c) break
      j++
    }
    out.push(decodeJsPyStringEscapes(code.slice(start, j)))
    i = triple ? j + 2 : j
  }
  return out
}

function readBalancedParenArgs(code: string, openIdx: number): string | null {
  if (code[openIdx] !== '(') return null
  let depth = 1
  let j = openIdx + 1
  while (j < code.length && depth > 0) {
    const c = code[j]!
    if (c === "'" || c === '"' || c === '`') {
      const q = c
      j++
      while (j < code.length && code[j] !== q) {
        if (code[j] === '\\' && j + 1 < code.length) j += 2
        else j++
      }
      if (j < code.length) j++
      continue
    }
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') depth--
    j++
  }
  return depth === 0 ? code.slice(openIdx + 1, j - 1) : null
}

function splitTopLevelCommas(argStr: string): string[] {
  const out: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < argStr.length; i++) {
    const c = argStr[i]!
    if (c === "'" || c === '"' || c === '`') {
      const q = c
      i++
      while (i < argStr.length && argStr[i] !== q) {
        if (argStr[i] === '\\' && i + 1 < argStr.length) i += 2
        else i++
      }
      continue
    }
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') depth--
    else if (c === ',' && depth === 0) {
      out.push(argStr.slice(start, i).trim())
      start = i + 1
    }
  }
  const tail = argStr.slice(start).trim()
  if (tail) out.push(tail)
  return out
}

function parseSingleCodeString(expr: string): string | null {
  const t = expr.trim()
  const m = /^(?:[brufBRUF]{0,2})(['"])((?:\\.|(?!\1).)*)\1$/.exec(t)
  if (m) return decodeJsPyStringEscapes(m[2]!)
  const bt = /^`((?:\\.|[^`$])*)`$/.exec(t)
  if (bt) return decodeJsPyStringEscapes(bt[1]!)
  return null
}

function parseCodeStringArray(expr: string): string[] | null {
  const t = expr.trim()
  if ((t.startsWith('[') && t.endsWith(']')) || (t.startsWith('(') && t.endsWith(')'))) {
    const inner = t.slice(1, -1).trim()
    if (!inner) return []
    const items = splitTopLevelCommas(inner)
    const vals: string[] = []
    for (const it of items) {
      const s = parseSingleCodeString(it)
      if (s === null) return null
      vals.push(s)
    }
    return vals
  }
  const qw = /^(?:qw|%[wW])([(\[{/!])([\s\S]+?)[)\]}\/!]$/.exec(t)
  if (qw) return qw[2]!.trim().split(/\s+/).filter(Boolean)
  return null
}

type InterpLang = 'python' | 'node' | 'perl' | 'ruby' | 'php' | 'lua' | 'awk' | 'jq' | 'r' | 'julia'

function extractInterpreterCode(
  program: string,
  effWords: ShellWord[],
  stage: Stage,
  pipe: Pipeline,
  pipeIndex: number,
  scope: Scope,
): { lang: InterpLang; code?: string; dynamic?: boolean } | null {
  const args = effWords.slice(1).map((x) => x.value)
  let lang: InterpLang | null = null
  if (/^(?:python[0-9.]*|py|pypy[0-9.]*)$/.test(program)) lang = 'python'
  else if (/^(?:node|nodejs|bun|deno|tsx|ts-node)$/.test(program)) lang = 'node'
  else if (/^perl[0-9.]*$/.test(program)) lang = 'perl'
  else if (/^ruby[0-9.]*$/.test(program)) lang = 'ruby'
  else if (/^php[0-9.]*$/.test(program)) lang = 'php'
  else if (/^luajit$|^lua[0-9.]*$/.test(program)) lang = 'lua'
  else if (/^(?:awk|gawk|mawk|nawk)$/.test(program)) lang = 'awk'
  else if (program === 'jq') lang = 'jq'
  else if (program === 'rscript') lang = 'r'
  else if (program === 'julia') lang = 'julia'
  if (!lang) return null

  if (lang === 'python') {
    let i = 0
    while (i < args.length) {
      const a = args[i]!
      if (a === '--') { i++; break }
      if (a === '-') {
        const inp = stdinCodeOf(stage, pipe, pipeIndex, scope)
        if (inp.unscreenable) return { lang, dynamic: true }
        return inp.found ? { lang, code: inp.code } : null
      }
      if (a === '-m') return null
      if (a === '-c') return { lang, code: args[i + 1] ?? '' }
      if (/^-[a-zA-Z]*c/.test(a)) {
        const idx = a.indexOf('c')
        return { lang, code: idx + 1 < a.length ? a.slice(idx + 1) : (args[i + 1] ?? '') }
      }
      if (/^(?:-W|-X)$/.test(a)) { i += 2; continue }
      if (a.startsWith('-')) { i++; continue }
      const written = lookupWrittenFile(a, stage.cwd, scope)
      if (written) return written.dynamic ? { lang, dynamic: true } : { lang, code: written.content ?? '' }
      return null
    }
    const inp = stdinCodeOf(stage, pipe, pipeIndex, scope)
    if (inp.unscreenable) return { lang, dynamic: true }
    return inp.found ? { lang, code: inp.code } : null
  }
  if (lang === 'node') {
    if (program === 'deno' && args[0] === 'eval') {
      const rest = args.slice(1).filter((a) => !a.startsWith('-'))
      return rest.length ? { lang, code: rest[0]! } : null
    }
    let i = 0
    while (i < args.length) {
      const a = args[i]!
      if (a === '--') { i++; break }
      if (a === '-') {
        const inp = stdinCodeOf(stage, pipe, pipeIndex, scope)
        if (inp.unscreenable) return { lang, dynamic: true }
        return inp.found ? { lang, code: inp.code } : null
      }
      if (/^(?:-e|--eval|-p|--print)$/.test(a)) return { lang, code: args[i + 1] ?? '' }
      if (/^--(?:eval|print)=/.test(a)) return { lang, code: a.slice(a.indexOf('=') + 1) }
      if (nodeOptionTakesValue(a)) { i += 2; continue }
      if (a.startsWith('-')) { i++; continue }
      const written = lookupNodeModuleFile(a, stage.cwd, scope)
      if (written) return written.dynamic ? { lang, dynamic: true } : { lang, code: written.content ?? '' }
      return null
    }
    const inp = stdinCodeOf(stage, pipe, pipeIndex, scope)
    if (inp.unscreenable) return { lang, dynamic: true }
    return inp.found ? { lang, code: inp.code } : null
  }
  if (lang === 'perl' || lang === 'ruby') {
    const snippets: string[] = []
    let i = 0
    let fileArg: string | undefined
    while (i < args.length) {
      const a = args[i]!
      if (a === '--') { fileArg = args[i + 1]; break }
      if (a === '-') break
      if (lang === 'perl' && /^-[a-zA-Z]*[eE]/.test(a)) {
        const idx = a.search(/[eE]/)
        const inline = idx + 1 < a.length ? a.slice(idx + 1) : args[++i] ?? ''
        snippets.push(inline)
        i++
        continue
      }
      if (lang === 'ruby' && /^-[a-zA-Z]*e/.test(a)) {
        const idx = a.indexOf('e')
        const inline = idx + 1 < a.length ? a.slice(idx + 1) : args[++i] ?? ''
        snippets.push(inline)
        i++
        continue
      }
      if (/^(?:-I|-r|-C|-F)$/.test(a)) { i += 2; continue }
      if (a.startsWith('-')) { i++; continue }
      fileArg = a
      break
    }
    if (snippets.length) return { lang, code: snippets.join('\n') }
    if (fileArg) {
      const written = lookupWrittenFile(fileArg, stage.cwd, scope)
      if (written) return written.dynamic ? { lang, dynamic: true } : { lang, code: written.content ?? '' }
      return null
    }
    const inp = stdinCodeOf(stage, pipe, pipeIndex, scope)
    if (inp.unscreenable) return { lang, dynamic: true }
    return inp.found ? { lang, code: inp.code } : null
  }
  if (lang === 'php') {
    const snippets: string[] = []
    let fileArg: string | undefined
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!
      if (a === '--') { fileArg = args[i + 1]; break }
      if (/^-[rRBE]$/.test(a)) { snippets.push(args[++i] ?? ''); continue }
      if (/^-f$/.test(a)) { fileArg = args[++i]; continue }
      if (/^-(?:d|c)$/.test(a)) { i++; continue }
      if (a.startsWith('-')) continue
      fileArg = a
      break
    }
    if (snippets.length) return { lang, code: snippets.join('\n') }
    if (fileArg) {
      const written = lookupWrittenFile(fileArg, stage.cwd, scope)
      if (written) return written.dynamic ? { lang, dynamic: true } : { lang, code: written.content ?? '' }
      return null
    }
    const inp = stdinCodeOf(stage, pipe, pipeIndex, scope)
    if (inp.unscreenable) return { lang, dynamic: true }
    return inp.found ? { lang, code: inp.code } : null
  }
  if (lang === 'lua' || lang === 'r' || lang === 'julia') {
    const snippets: string[] = []
    let fileArg: string | undefined
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!
      if (a === '--') { fileArg = args[i + 1]; break }
      if (a === '-e') { snippets.push(args[++i] ?? ''); continue }
      if (a.startsWith('-')) continue
      fileArg = a
      break
    }
    if (snippets.length) return { lang, code: snippets.join('\n') }
    if (fileArg) {
      const written = lookupWrittenFile(fileArg, stage.cwd, scope)
      if (written) return written.dynamic ? { lang, dynamic: true } : { lang, code: written.content ?? '' }
    }
    return null
  }
  if (lang === 'awk') {
    let hasFile = false
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!
      if (a === '--') { return args[i + 1] ? { lang, code: args[i + 1]! } : null }
      if (a === '-f' || a === '--file') {
        hasFile = true
        const written = lookupWrittenFile(args[++i] ?? '', stage.cwd, scope)
        if (written) return written.dynamic ? { lang, dynamic: true } : { lang, code: written.content ?? '' }
        continue
      }
      if (/^(?:-F|-v)$/.test(a)) { i++; continue }
      if (a.startsWith('-')) continue
      if (!hasFile) return { lang, code: a }
      break
    }
    return null
  }
  if (lang === 'jq') {
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!
      if (a === '--') return args[i + 1] ? { lang, code: args[i + 1]! } : null
      if (/^(?:-f|--from-file)$/.test(a)) {
        const written = lookupWrittenFile(args[++i] ?? '', stage.cwd, scope)
        if (written) return written.dynamic ? { lang, dynamic: true } : { lang, code: written.content ?? '' }
        return null
      }
      if (/^(?:--arg|--argjson|--slurpfile|--rawfile)$/.test(a)) { i += 2; continue }
      if (a.startsWith('-')) continue
      return { lang, code: a }
    }
    return null
  }
  return null
}

function screenInterpreterCode(
  lang: InterpLang,
  rawCode: string,
  cwd: string | undefined,
  attachStage: (words: ShellWord[], targetShell: Shell) => void,
  evaluate: (code: string, mode: Shell) => void,
  fail: (reason: string) => void,
  depth = 0,
  cwdCandidates?: string[],
  cwdUnknown?: boolean,
  scope?: Scope,
): void {
  if (depth > 8) { fail('interpreter eval nesting limit exceeded'); return }
  const code = foldInterpreterStrings(rawCode)

  const localStrs = new Map<string, string>()
  const localArrs = new Map<string, string[]>()
  for (const m of code.matchAll(/(?:^|[;\n])\s*(?:(?:const|let|var|my|local)\s+)?\$?([A-Za-z_]\w*)\s*=\s*([^\n;]+)/g)) {
    const vn = m[1]!
    const rhs = m[2]!.trim()
    const sv = parseSingleCodeString(rhs)
    if (sv !== null) { localStrs.set(vn, sv); continue }
    const av = parseCodeStringArray(rhs)
    if (av !== null) localArrs.set(vn, av)
  }

  let dumpsEnv = false
  const isMembership = (at: number, end: number) => /(['"])[^'"\n]*\1\s+(?:not\s+)?in\s+$/.test(code.slice(0, at)) &&
    /^\s*(?:$|[),:;\]}?\n]|&&|\|\||(?:and|or|if|else)\b)/.test(code.slice(end))
  if (lang === 'python') {
    const importedOs = /\b(?:import\s+(?:os|posix|nt)|from\s+(?:os|posix|nt)\s+import)\b/.test(code)
    const importedEnviron = /\bfrom\s+(?:os|posix|nt)\s+import\b[^;\n]*\benvironb?\b/.test(code)
    const envRe = importedEnviron ? /\b(?:(?:[A-Za-z_]\w*)\.)?environb?\b/g : importedOs ? /\b[A-Za-z_]\w*\.environb?\b/g : /\b(?:os|posix|nt)\.environb?\b/g
    for (const m of code.matchAll(envRe)) {
      const after = code.slice(m.index! + m[0].length)
      const isSingle = /^\s*(?:\[\s*['"][^'"]+['"]\s*\]|\.get\s*\(\s*['"][^'"]+['"]|\.keys\s*\(\s*\))/.test(after)
      const isImportDecl = /\bimport\s+[^;\n]*$/.test(code.slice(Math.max(0, m.index! - 60), m.index!))
      if (!isSingle && !isImportDecl && !isMembership(m.index!, m.index! + m[0].length)) { dumpsEnv = true; break }
    }
    if (!dumpsEnv && (/\bgetattr\s*\(\s*[A-Za-z_]\w*\s*,\s*['"]environb?['"]\s*\)/.test(code) ||
      /\b[A-Za-z_]\w*\.__dict__\s*\[\s*['"]environb?['"]\s*\]/.test(code))) {
      dumpsEnv = true
    }
    if (!dumpsEnv && importedOs && /\bgetattr\s*\(\s*(?:os|posix|nt|[A-Za-z_]\w*)\s*,\s*(?!['"])/.test(code)) {
      fail('dynamic getattr on os in python')
    }
    if (scope?.files.size) {
      for (const im of code.matchAll(/\b(?:import|from)\s+([A-Za-z_]\w*)/g)) {
        const mod = im[1]!
        const written = lookupWrittenFile(mod + '.py', cwd, scope) ?? lookupWrittenFile(mod + '/__init__.py', cwd, scope)
        if (written) {
          if (written.dynamic) fail('dynamically written python module imported: ' + mod)
          else screenInterpreterCode('python', written.content ?? '', cwd, attachStage, evaluate, fail, depth + 1, cwdCandidates, cwdUnknown, scope)
        }
      }
    }
  } else if (lang === 'node') {
    for (const m of code.matchAll(/\b(?:process|Bun)\.env\b|\bprocess\s*\[\s*['"]env['"]\s*\]/g)) {
      const after = code.slice(m.index! + m[0].length)
      const before = code.slice(Math.max(0, m.index! - 80), m.index!)
      const isNamedProp = /^\s*(?:\.\s*(?!toString\b|valueOf\b|hasOwnProperty\b)[A-Za-z_$][\w$]*|\[\s*['"][^'"]+['"]\s*\])/.test(after)
      const isNamedDestruct = /\{\s*[A-Za-z_$][\w$,:\s=]*\}\s*=\s*$/.test(before) && !/\.\.\./.test(before)
      if (!isNamedProp && !isNamedDestruct && !isMembership(m.index!, m.index! + m[0].length)) { dumpsEnv = true; break }
    }
    if (/\bDeno\.env\.toObject\b/.test(code)) dumpsEnv = true
  } else if (lang === 'perl') {
    if (/%ENV\b/.test(code)) dumpsEnv = true
    for (const m of code.matchAll(/\$ENV\s*\{([^}]+)\}/g)) {
      const key = m[1]!.trim()
      if (!/^(?:[A-Za-z_]\w*|(['"])[^'"$@%]+\1)$/.test(key)) { dumpsEnv = true; break }
    }
  } else if (lang === 'ruby') {
    for (const m of code.matchAll(/\bENV\b/g)) {
      const after = code.slice(m.index! + m[0].length)
      const isSingle = /^\s*(?:\[\s*['"][^'"]+['"]\s*\]|\.fetch\s*\(\s*['"][^'"]+['"]|\.keys\b)/.test(after)
      if (!isSingle) { dumpsEnv = true; break }
    }
  } else if (lang === 'php') {
    for (const m of code.matchAll(/\$(?:_ENV|_SERVER)\b/g)) {
      const after = code.slice(m.index! + m[0].length)
      if (!/^\s*\[\s*['"][^'"]+['"]\s*\]/.test(after)) { dumpsEnv = true; break }
    }
    if (/\bgetenv\s*\(\s*\)|\bphpinfo\s*\(/.test(code)) dumpsEnv = true
  } else if (lang === 'awk') {
    for (const m of code.matchAll(/\bENVIRON\b/g)) {
      const after = code.slice(m.index! + m[0].length)
      if (!/^\s*\[\s*"[^"]+"\s*\]/.test(after)) { dumpsEnv = true; break }
    }
  } else if (lang === 'jq') {
    if (/(?:^|[^.$\w])env\b|\$ENV\b(?!\s*(?:\.[A-Za-z_]|\[["']))/.test(code)) dumpsEnv = true
  } else if (lang === 'r') {
    if (/\bSys\.getenv\s*\(\s*\)/.test(code)) dumpsEnv = true
  } else if (lang === 'julia') {
    for (const m of code.matchAll(/\bENV\b/g)) {
      const after = code.slice(m.index! + m[0].length)
      if (!/^\s*\[\s*"[^"]+"\s*\]/.test(after)) { dumpsEnv = true; break }
    }
  }
  if (dumpsEnv) attachStage([shellWord('env')], 'bash')

  const lits = extractCodeStringLiterals(code)
  const hasFileOp = /\b(?:open|read|readfile|readfilesync|read_text|read_bytes|path|pathlib|file_get_contents|fopen|getline|loadfile|dofile|file|io\.|fs\.|codecs|linecache|fileinput|shutil|dotenv|sysopen)\b/i.test(code)
  const hasGlobOp = /\b(?:glob|iglob|rglob|fnmatch)\b/i.test(code)
  const hasWriteOp = /\b(?:write|write_text|write_bytes|writefilesync|writefile|appendfilesync|appendfile|createwritestream|file_put_contents|writelines)\b/i.test(code)
  for (const lit of lits) {
    if (scope && hasWriteOp && lit && !lit.includes('\n') && lit.length < 256) {
      const k = fileKey(lit, cwd)
      if (classifyStartupFile(k, new Map(), scope.gitHooksPaths) !== null) recordFileWrite(lit, cwd, null, false, scope)
    }
    if (isSecretLiteralPath(lit)) {
      attachStage([shellWord('cat'), shellWord(secretReadTarget(lit))], 'bash')
      break
    }
    if (hasFileOp && lit && !lit.includes('\n') && lit.length < 256) {
      let matchedSecret = false
      for (const base of [cwd, ...(cwdCandidates ?? [])]) {
        if (!base) continue
        const joined = resolveRelPath(base, lit)
        if (isSecretLiteralPath(joined)) {
          attachStage([shellWord('cat'), shellWord(secretReadTarget(joined))], 'bash')
          matchedSecret = true
          break
        }
      }
      if (matchedSecret) break
      if (cwdUnknown && (isUnknownCwdSecretPath(lit) || (hasGlobOp && isUnknownCwdSecretWord(shellWord(lit), false)))) {
        fail('relative file access in ' + lang + ' after unknown working directory')
        break
      }
    }
  }

  const screenCallArg = (argExpr: string, extraArgs: string[] = []): void => {
    const arr = parseCodeStringArray(argExpr)
    if (arr !== null) {
      if (arr.length) attachStage(arr.map(shellWord), 'bash')
      return
    }
    const str = parseSingleCodeString(argExpr)
    if (str !== null) {
      if (extraArgs.length) {
        const arrArg = parseCodeStringArray(extraArgs[0]!)
        if (arrArg !== null) {
          attachStage([shellWord(str), ...arrArg.map(shellWord)], 'bash')
          return
        }
        const allStrs = extraArgs.map(parseSingleCodeString)
        if (allStrs.every((x) => x !== null)) {
          attachStage([shellWord(str), ...(allStrs as string[]).map(shellWord)], 'bash')
          return
        }
      }
      evaluate(str, shellOf(str))
      return
    }
    const vn = /^\$?([A-Za-z_]\w*)$/.exec(argExpr.trim())?.[1]
    if (vn) {
      if (localArrs.has(vn)) {
        const la = localArrs.get(vn)!
        if (la.length) attachStage(la.map(shellWord), 'bash')
        return
      }
      if (localStrs.has(vn)) {
        const ls = localStrs.get(vn)!
        evaluate(ls, shellOf(ls))
        return
      }
    }
    fail('dynamic subprocess call in ' + lang)
  }

  let subRe: RegExp | null = null
  if (lang === 'python') {
    const hasSub = /\bsubprocess\b/.test(code)
    const hasOs = /\b(?:os|posix|nt)\b/.test(code)
    subRe = hasSub || hasOs
      ? /\b(?:(?:[A-Za-z_]\w*\.)?(?:run|call|check_output|check_call|Popen|getoutput|getstatusoutput|system|popen|spawn[a-z]*|exec[a-z]*)|pty\.spawn)\s*\(/g
      : /\b(?:subprocess\.(?:run|call|check_output|check_call|Popen|getoutput|getstatusoutput)|os\.(?:system|popen|spawn[a-z]*|exec[a-z]*)|pty\.spawn)\s*\(/g
  } else if (lang === 'node') {
    subRe = /\b(?:(?:[\w$]+\.)?(?:execSync|execFileSync|spawnSync|execFile|spawn|exec)|Deno\.Command|Bun\.spawn(?:Sync)?)\s*\(/g
  } else if (lang === 'perl') {
    subRe = /\b(?:system|exec)\s*\(/g
  } else if (lang === 'ruby') {
    subRe = /\b(?:(?:Kernel\.|Open3\.|IO\.)?(?:system|exec|spawn|popen|capture2|capture2e|capture3|popen2|popen2e|popen3))\s*\(/g
  } else if (lang === 'php') {
    subRe = /\b(?:exec|shell_exec|system|passthru|popen|proc_open)\s*\(/g
  } else if (lang === 'lua') {
    subRe = /\b(?:os\.execute|io\.popen)\s*\(/g
  } else if (lang === 'awk') {
    subRe = /\bsystem\s*\(/g
  }
  if (subRe) {
    for (const m of code.matchAll(subRe)) {
      const openIdx = m.index! + m[0].length - 1
      const argStr = readBalancedParenArgs(code, openIdx)
      if (argStr === null) { fail('unparseable subprocess call in ' + lang); continue }
      const parts = splitTopLevelCommas(argStr)
      if (!parts.length) continue
      const posParts = parts.filter((p, idx) => idx === 0 || (!/^[A-Za-z_]\w*\s*=/.test(p) && !p.startsWith('{')))
      screenCallArg(posParts[0]!, posParts.slice(1))
    }
  }
  if (lang === 'perl' || lang === 'ruby') {
    for (const m of code.matchAll(/\b(?:system|exec)\s+(['"])((?:\\.|(?!\1).)*)\1(?:\s*,\s*([^;\n]+))?/g)) {
      const first = decodeJsPyStringEscapes(m[2]!)
      if (m[3]) {
        const rest = splitTopLevelCommas(m[3]!).map(parseSingleCodeString)
        if (rest.every((x) => x !== null)) attachStage([shellWord(first), ...(rest as string[]).map(shellWord)], 'bash')
        else fail('dynamic subprocess call in ' + lang)
      } else {
        evaluate(first, shellOf(first))
      }
    }
  }
  if (lang === 'perl' || lang === 'ruby' || lang === 'php') {
    for (const m of code.matchAll(/`([^`]+)`/g)) evaluate(m[1]!, shellOf(m[1]!))
    for (const m of code.matchAll(/\b(?:qx|%x)([(\[{/])([\s\S]+?)[)\]}\/]/g)) evaluate(m[2]!, shellOf(m[2]!))
  }
  if (lang === 'python' || lang === 'node' || lang === 'ruby' || lang === 'perl' || lang === 'php') {
    const evalRe = lang === 'python' ? /\b(?:eval|exec)\s*\(/g : /\beval\s*\(/g
    for (const m of code.matchAll(evalRe)) {
      const openIdx = m.index! + m[0].length - 1
      const argStr = readBalancedParenArgs(code, openIdx)
      if (argStr === null) { fail('unparseable eval in ' + lang); continue }
      const first = splitTopLevelCommas(argStr)[0] ?? ''
      const inner = parseSingleCodeString(first)
      if (inner !== null) screenInterpreterCode(lang, inner, cwd, attachStage, evaluate, fail, depth + 1, cwdCandidates, cwdUnknown, scope)
      else fail('dynamic eval in ' + lang)
    }
  }
}

function readerFileOperands(shell: Shell, program: string, effWords: ShellWord[]): ShellWord[] {
  const kind = isScreenedReader(shell, program)
  if (!kind) return []
  const args = effWords.slice(1)
  if (kind === 'url') {
    const out: ShellWord[] = []
    for (let i = 0; i < args.length; i++) {
      const w = args[i]!
      const v = w.value
      if (/^file:\/\//i.test(v)) {
        out.push({ value: v.replace(/^file:\/\/(?:localhost)?/i, ''), pattern: w.pattern.replace(/^file:\/\/(?:localhost)?/i, ''), quoted: w.quoted })
      } else if (/^(?:-d|--data|--data-binary|--data-raw|--data-urlencode|-F|--form|-T|--upload-file|-K|--config|-i|--input-file)$/.test(v) && args[i + 1]) {
        const nxt = args[++i]!
        const ref = v === '--data-raw' ? null : fileReference(nxt)
        if (ref) out.push(ref)
        else if (/^(?:-T|--upload-file|-K|--config|-i|--input-file)$/.test(v)) out.push(nxt)
      } else {
        const ref = /^-[a-zA-Z]/.test(v) && !/^-[dFTKi]./.test(v) ? null : fileReference(w)
        if (ref) out.push(ref)
      }
    }
    return out
  }
  if (kind === 'ps-select') {
    const b = psArguments(args.map((w) => w.value), ['path', 'literalpath', 'pattern', 'encoding', 'context',
      'include', 'exclude', 'culture', 'inputobject'], ['simplematch', 'casesensitive', 'quiet', 'list', 'allmatches', 'notmatch', 'raw', 'noemphasis'])
    const pos = b.bound.has('pattern') ? b.positional : b.positional.slice(1)
    return [...(b.bound.get('literalpath') ?? []), ...(b.bound.get('path') ?? []), ...pos].map(shellWord)
  }
  if (shell === 'powershell' && /^(?:get-content|format-hex|get-childitem|get-item|get-itemproperty|get-itempropertyvalue|import-csv|import-clixml|copy-item|move-item)$/.test(program)) {
    const b = psArguments(args.map((w) => w.value), ['path', 'literalpath', 'filter', 'include', 'exclude', 'credential',
      'encoding', 'delimiter', 'totalcount', 'tail', 'readcount', 'stream', 'inputobject', 'count', 'offset', 'depth', 'destination', 'name'],
    ['raw', 'force', 'wait', 'asbytestream', 'recurse', 'file', 'directory', 'hidden', 'readonly', 'system'])
    return [...(b.bound.get('literalpath') ?? []), ...(b.bound.get('path') ?? []), ...b.positional].map(shellWord)
  }
  if (kind === 'pattern') {
    return patternReadOperands(program, args)
  }
  if (program === 'tr' || program === 'envsubst' || program === 'reg') return []
  if (program === 'dd') {
    const out: ShellWord[] = []
    for (const a of args) {
      for (const ew of expandBraceWords(a)) {
        if (ew.value.startsWith('if=') && ew.value.length > 3) {
          const eq = ew.pattern.indexOf('=')
          out.push({ value: ew.value.slice(3), pattern: eq >= 0 ? ew.pattern.slice(eq + 1) : ew.value.slice(3), quoted: ew.quoted })
        }
      }
    }
    return out
  }
  if (program === 'jq' || program === 'yq') {
    const paths: ShellWord[] = []
    const fileOpts: ShellWord[] = []
    let options = true
    let hasFile = false
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!.value
      if (options && a === '--') { options = false; continue }
      if (!options || a === '-' || !a.startsWith('-')) { paths.push(args[i]!); continue }
      if (/^(?:-f|--from-file|--slurpfile|--rawfile)$/.test(a)) {
        if (a === '-f' || a === '--from-file') hasFile = true
        if (args[i + 1]) fileOpts.push(args[++i]!)
        continue
      }
      if (/^(?:--arg|--argjson)$/.test(a)) { i += 2; continue }
    }
    return [...fileOpts, ...(hasFile ? paths : paths.slice(1))]
  }
  if (program === 'scp' || program === 'sftp') {
    const out: ShellWord[] = []
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!.value
      if (/^(?:-i|-F|-o|-P|-l|-c|-S|-J)$/.test(a)) { i++; continue }
      if (a.startsWith('-')) continue
      if (!/^[A-Za-z0-9._@-]+:/.test(a)) out.push(args[i]!)
    }
    return out
  }
  const valueOpts: Record<string, RegExp> = {
    head: /^(?:-n|-c|--lines|--bytes)$/,
    tail: /^(?:-n|-c|-s|--lines|--bytes|--sleep-interval|--pid)$/,
    cut: /^(?:-d|-f|-b|-c|--delimiter|--fields|--bytes|--characters|--output-delimiter)$/,
    sort: /^(?:-t|-k|-o|-T|-S|--field-separator|--key|--output|--temporary-directory|--buffer-size)$/,
    uniq: /^(?:-f|-s|-w|--skip-fields|--skip-chars|--check-chars)$/,
    od: /^(?:-A|-j|-N|-S|-t|-w)$/,
    xxd: /^(?:-c|-g|-l|-o|-s|-n)$/,
    hexdump: /^(?:-e|-f|-n|-s)$/,
    strings: /^(?:-n|-t|-e|-s)$/,
    base64: /^(?:-w|--wrap)$/,
    base32: /^(?:-w|--wrap)$/,
    nl: /^(?:-b|-d|-f|-h|-i|-l|-n|-s|-v|-w)$/,
    fold: /^(?:-w|--width)$/,
    fmt: /^(?:-w|--width|-g|-p)$/,
    tar: /^(?:-f|--file|-C|--directory|-T|--files-from|-X|--exclude-from)$/,
    split: /^(?:-b|-C|-l|-n|-a|-d|-f)$/,
    csplit: /^(?:-b|-f|-n)$/,
    paste: /^(?:-d|--delimiters)$/,
    join: /^(?:-t|-1|-2|-o|-e)$/,
    diff: /^(?:-U|-C|-F|-I|-L|-W|-x|-X)$/,
    pr: /^(?:-h|-l|-o|-s|-w)$/,
    column: /^(?:-s|-o|-c|-t)$/,
    iconv: /^(?:-f|-t|-o)$/,
    shuf: /^(?:-n|-o|-i)$/,
    findstr: /^(?:\/c:|\/f:|\/g:|\/d:)$/i,
  }
  const takesVal = valueOpts[program]
  const out: ShellWord[] = []
  let options = true
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    const a = arg.value
    if (options && a === '--') { options = false; continue }
    if (program === 'tar' && i === 0 && !a.startsWith('-') && /^[a-zA-Z]+$/.test(a)) {
      if (a.includes('f') && args[i + 1]) i++
      continue
    }
    if (options && a !== '-' && a.startsWith('-')) {
      if (program === 'tar' && /^-[a-zA-Z]*f$/.test(a) && args[i + 1]) { i++; continue }
      if (program === 'tar' && (a === '-T' || a === '--files-from') && args[i + 1]) { out.push(args[++i]!); continue }
      if (program === 'sort' && a === '--files0-from' && args[i + 1]) { out.push(args[++i]!); continue }
      if (takesVal?.test(a) && args[i + 1]) {
        const exp = expandBraceWords(args[++i]!)
        if (exp.length > 1) out.push(...exp.slice(1))
      }
      continue
    }
    if (a !== '-') out.push(arg)
  }
  return out
}

type StartupKind =
  | 'shell'
  | 'powershell'
  | 'python'
  | 'python_pytest'
  | 'python_setup'
  | 'git_config'
  | 'git_hook'
  | 'npm_config'
  | 'pnpmfile'
  | 'package_json'
  | 'js_test_config'
  | 'pip_config'
  | 'ssh_config'
  | 'curl_config'
  | 'wget_config'
  | 'r_profile'
  | 'ruby_rc'
  | 'php_ini'
  | 'vim_rc'

function isPathInDir(fk: string, dir: string): boolean {
  const normFk = normalizePath(fk).replace(/\/+$/, '').toLowerCase()
  const normDir = normalizePath(dir).replace(/\/+$/, '').toLowerCase()
  if (!normDir) return !!normFk && !isAbsPath(normFk) && !normFk.startsWith('../')
  return normFk === normDir || normFk.startsWith(normDir + '/')
}

function stripHomePrefix(p: string, stageEnv: Map<string, StageEnvEntry>): string | null {
  const m = /^(?:~|\$HOME|\$\{HOME\}|\$env:(?:HOME|USERPROFILE)|%USERPROFILE%|\/root|\/home\/[^/]+|\/Users\/[^/]+|[A-Za-z]:\/Users\/[^/]+)\/(.*)$/i.exec(p)
  if (m) return m[1]!
  for (const key of ['HOME', 'USERPROFILE']) {
    const hv = stageEnv.get(key)?.value
    if (!hv) continue
    const norm = normalizePath(hv).replace(/\/+$/, '')
    if (norm === '.' || norm === '') return p
    if (p.toLowerCase().startsWith(norm.toLowerCase() + '/')) return p.slice(norm.length + 1)
  }
  return null
}

function stripXdgPrefix(p: string, relHome: string | null, stageEnv: Map<string, StageEnvEntry>): string | null {
  if (relHome && relHome.toLowerCase().startsWith('.config/')) return relHome.slice(8)
  const xdg = stageEnv.get('XDG_CONFIG_HOME')?.value
  if (xdg) {
    const norm = normalizePath(xdg).replace(/\/+$/, '')
    if (norm === '.' || norm === '') return p
    if (p.toLowerCase().startsWith(norm.toLowerCase() + '/')) return p.slice(norm.length + 1)
  }
  return null
}

function classifyStartupFile(fk: string, stageEnv: Map<string, StageEnvEntry>, gitHooksPaths?: ReadonlySet<string>): StartupKind | null {
  const p = fk.replace(/\\/g, '/')
  const low = p.toLowerCase()
  const base = p.split('/').pop() ?? ''
  const lowBase = base.toLowerCase()
  const relHome = stripHomePrefix(p, stageEnv)
  const lowHome = relHome?.toLowerCase() ?? null
  const relXdg = stripXdgPrefix(p, relHome, stageEnv)
  const lowXdg = relXdg?.toLowerCase() ?? null

  if (/(?:^|\/)\.git\/hooks(?:\/|$)/.test(low)) return 'git_hook'
  if (gitHooksPaths) {
    for (const hd of gitHooksPaths) {
      if (isPathInDir(p, hd)) return 'git_hook'
    }
  }
  const gitDirEnv = stageEnv.get('GIT_DIR')
  if (gitDirEnv && !gitDirEnv.dynamic && gitDirEnv.value) {
    const gd = normalizePath(gitDirEnv.value).replace(/\/+$/, '')
    if (isPathInDir(p, (gd ? gd + '/' : '') + 'hooks')) return 'git_hook'
  }

  if (/^\$\{?profile\}?(?:\.|$)/i.test(low) ||
    lowBase === 'microsoft.powershell_profile.ps1' ||
    lowBase === 'microsoft.vscode_profile.ps1' ||
    lowBase === 'microsoft.powershellise_profile.ps1' ||
    (lowBase === 'profile.ps1' && /(?:^|\/)(?:powershell|windowspowershell|pshome|\$pshome)\//i.test(low))) {
    return 'powershell'
  }
  if (lowHome && /^\.(?:bashrc|bash_profile|bash_login|profile|zshenv|zshrc|zprofile|zlogin|zlogout|kshrc|shrc|cshrc|tcshrc|login)$/.test(lowHome)) {
    return 'shell'
  }
  if (lowXdg && (lowXdg === 'fish/config.fish' || /^fish\/conf\.d\/[^/]+\.fish$/.test(lowXdg))) {
    return 'shell'
  }
  if (/^\/etc\/(?:profile|bash\.bashrc|bashrc|zshenv|zshrc|zprofile|zlogin|csh\.cshrc|csh\.login)$/.test(low) || low.startsWith('/etc/profile.d/')) {
    return 'shell'
  }
  const zdot = stageEnv.get('ZDOTDIR')?.value
  if (zdot) {
    const zn = normalizePath(zdot).replace(/\/+$/, '').toLowerCase()
    const zrel = zn === '.' || zn === '' ? low : low.startsWith(zn + '/') ? low.slice(zn.length + 1) : null
    if (zrel && /^\.(?:zshenv|zshrc|zprofile|zlogin|zlogout)$/.test(zrel)) return 'shell'
  }
  if (lowBase === 'sitecustomize.py' || lowBase === 'usercustomize.py' || lowBase.endsWith('.pth')) return 'python'
  if (lowBase === 'conftest.py') return 'python_pytest'
  if (lowBase === 'setup.py') return 'python_setup'
  if (low === '.git/config' || low.endsWith('/.git/config') || lowHome === '.gitconfig' || lowXdg === 'git/config' || low === '/etc/gitconfig' || low.endsWith('/etc/gitconfig')) {
    return 'git_config'
  }
  if (lowBase === '.pnpmfile.cjs' || lowBase === 'pnpmfile.js') return 'pnpmfile'
  if (lowBase === '.npmrc' || low === '/etc/npmrc' || lowBase === '.yarnrc' || lowBase === '.yarnrc.yml' ||
    (lowBase === 'npmrc' && /(?:^|\/)(?:etc|npm)\//i.test(low))) {
    return 'npm_config'
  }
  if (lowBase === 'package.json') return 'package_json'
  if (/^[\w.-]+\.conf(?:ig)?\.[cm]?[jt]s$/.test(lowBase) || /^\.[\w-]+rc\.[cm]?[jt]s$/.test(lowBase) ||
    /^(?:gulpfile|gruntfile|jakefile)(?:\.[\w-]+)?\.[cm]?[jt]s$/.test(lowBase) || /^\.mocharc\.(?:[cm]?js|json|jsonc|ya?ml)$/.test(lowBase)) {
    return 'js_test_config'
  }
  if (lowBase === 'pip.conf' || lowBase === 'pip.ini') return 'pip_config'
  if (lowHome === '.ssh/config' || low === '/etc/ssh/ssh_config' || low.startsWith('/etc/ssh/ssh_config.d/')) return 'ssh_config'
  if (lowBase === '.curlrc' || lowBase === '_curlrc') return 'curl_config'
  if (lowBase === '.wgetrc' || low === '/etc/wgetrc') return 'wget_config'
  if (lowBase === '.rprofile') return 'r_profile'
  if (lowHome === '.irbrc') return 'ruby_rc'
  if (lowBase === 'php.ini' || lowBase === '.user.ini') return 'php_ini'
  if (lowHome === '.vimrc' || lowBase === '.vimrc' || lowBase === '.exrc') return 'vim_rc'
  return null
}

function nodeOptionTakesValue(a: string): boolean {
  return /^(?:-[rCep]|--(?:require|import|loader|experimental-loader|preload|conditions|env-file|env-file-if-exists|eval|print|title|input-type|inspect-port|debug-port|stack-size|test-reporter|test-reporter-destination|test-name-pattern|test-skip-pattern|test-concurrency|test-timeout|test-shard|watch-path|redirect-warnings|cpu-prof-dir|cpu-prof-name|heap-prof-dir|heap-prof-name|diagnostic-dir|report-dir|report-directory|report-filename|report-signal|icu-data-dir|openssl-config|tls-cipher-list|tls-keylog|dns-result-order|unhandled-rejections|experimental-default-type|secure-heap|secure-heap-min|disable-warning|localstorage-file|experimental-config-file|max-http-header-size|trace-event-categories|trace-event-file-pattern|use-largepages|policy-integrity|experimental-policy|experimental-sea-config|snapshot-blob|build-snapshot-config|allow-fs-read|allow-fs-write|watch-kill-signal|tsconfig|cwd|config|import-map|lock|cert|location|seed|v8-flags|allow-read|allow-write|allow-net|allow-env|allow-run|allow-ffi|allow-sys|ext|define|external|target|outdir|outfile))$/.test(a)
}

function lookupNodeModuleFile(rawPath: string, cwd: string | undefined, scope: Scope, depth = 0): FileEntry | undefined {
  if (!rawPath || depth > 4) return undefined
  const bare = !/^(?:\.{1,2}(?:[\\/]|$)|[\\/~]|[A-Za-z]:|file:)/i.test(rawPath)
  for (const base of bare ? [rawPath, 'node_modules/' + rawPath] : [rawPath]) {
    for (const cand of [base, base + '.js', base + '.cjs', base + '.mjs', base + '.json']) {
      const hit = lookupWrittenFile(cand, cwd, scope)
      if (hit) return hit
    }
    const pkg = lookupWrittenFile(base.replace(/[\\/]+$/, '') + '/package.json', cwd, scope)
    if (pkg) {
      if (pkg.dynamic) return pkg
      let main: unknown
      try {
        const json = JSON.parse(pkg.content ?? '')
        let exp = json?.exports
        if (exp && typeof exp === 'object' && !Array.isArray(exp)) exp = exp['.'] ?? exp
        if (exp && typeof exp === 'object' && !Array.isArray(exp)) exp = exp.require ?? exp.import ?? exp.node ?? exp.default
        main = typeof exp === 'string' ? exp : json?.main
      } catch {
        return { dynamic: true }
      }
      if (typeof main === 'string' && main) {
        const hit = lookupNodeModuleFile(base.replace(/[\\/]+$/, '') + '/' + main.replace(/^\.\//, ''), cwd, scope, depth + 1)
        if (hit) return hit
      }
    }
    for (const index of ['/index.js', '/index.cjs', '/index.mjs', '/index.json']) {
      const hit = lookupWrittenFile(base.replace(/[\\/]+$/, '') + index, cwd, scope)
      if (hit) return hit
    }
  }
  return undefined
}

function mayLoadWrittenNodeFile(target: string, scope: Scope): boolean {
  const stem = (target.split(/[\\/]/).pop() ?? '').replace(/\.[cm]?[jt]s$/i, '').toLowerCase()
  for (const fk of [...scope.files.keys(), ...scope.opaqueWrites]) {
    const low = fk.toLowerCase()
    if (/(?:^|\/)node_modules\//.test(low)) return true
    const name = (low.split('/').pop() ?? '').replace(/\.(?:[cm]?[jt]s|json)$/, '')
    if (/\.(?:[cm]?[jt]s|json)$/.test(low) && (name === stem || ((name === 'index' || name === 'package') && low.includes('/' + stem + '/')))) return true
  }
  return false
}

function screenStageCode(
  lang: InterpLang,
  code: string,
  stage: Stage,
  scope: Scope,
  attachStage: (words: ShellWord[], targetShell: Shell) => void,
  evaluate: (code: string, mode: Shell) => void,
  fail: (reason: string) => void,
): void {
  screenInterpreterCode(lang, code, stage.cwd, attachStage, evaluate, fail, 0, stage.cwdCandidates, stage.cwdUnknown, scope)
}

function screenWrittenCode(
  lang: InterpLang,
  entry: FileEntry,
  label: string,
  stage: Stage,
  scope: Scope,
  attachStage: (words: ShellWord[], targetShell: Shell) => void,
  evaluate: (code: string, mode: Shell) => void,
  fail: (reason: string) => void,
): void {
  if (entry.dynamic) fail('dynamically written ' + label)
  else screenStageCode(lang, entry.content ?? '', stage, scope, attachStage, evaluate, fail)
}

function screenDataUrlJs(
  url: string,
  stage: Stage,
  scope: Scope,
  attachStage: (words: ShellWord[], targetShell: Shell) => void,
  evaluate: (code: string, mode: Shell) => void,
  fail: (reason: string) => void,
): void {
  const comma = url.indexOf(',')
  if (comma < 0) { fail('unparseable data: URL in node preload'); return }
  const meta = url.slice(0, comma).toLowerCase()
  const payload = url.slice(comma + 1)
  let decoded: string
  try {
    decoded = meta.includes(';base64') ? atob(payload.replace(/\s+/g, '')) : decodeURIComponent(payload)
  } catch {
    fail('unreadable data: URL in node preload')
    return
  }
  screenStageCode('node', decoded, stage, scope, attachStage, evaluate, fail)
}

function screenNodePreloadTarget(
  target: string,
  strictUnwritten: boolean,
  stage: Stage,
  scope: Scope,
  attachStage: (words: ShellWord[], targetShell: Shell) => void,
  evaluate: (code: string, mode: Shell) => void,
  fail: (reason: string) => void,
): void {
  if (!target) { fail('empty node preload target'); return }
  if (/^data:/i.test(target)) {
    screenDataUrlJs(target, stage, scope, attachStage, evaluate, fail)
    return
  }
  if (isSecretLiteralPath(target) || isSecretLiteralPath(resolveRelPath(stage.cwd, target))) {
    attachStage([shellWord('cat'), shellWord(secretReadTarget(target))], 'bash')
    return
  }
  if (stage.cwdUnknown && isUnknownCwdSecretPath(target)) {
    fail('relative node preload path after unknown working directory: ' + target)
    return
  }
  const written = lookupNodeModuleFile(target, stage.cwd, scope)
  if (written) {
    screenWrittenCode('node', written, 'node preload: ' + target, stage, scope, attachStage, evaluate, fail)
  } else if (mayLoadWrittenNodeFile(target, scope)) {
    fail('node preload may load a file written on this line: ' + target)
  } else if (strictUnwritten) {
    fail('unscreenable NODE_OPTIONS preload: ' + target)
  }
}

function splitNodeOptions(raw: string): string[] | null {
  const toks: string[] = []
  let cur = ''
  let quote = ''
  let inTok = false
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!
    if (!quote && /\s/.test(c)) {
      if (inTok) { toks.push(cur); cur = ''; inTok = false }
      continue
    }
    if (c === '\\' && quote !== "'" && i + 1 < raw.length) {
      cur += raw[++i]!
      inTok = true
      continue
    }
    if (!quote && (c === '"' || c === "'")) {
      quote = c
      inTok = true
      continue
    }
    if (quote && c === quote) {
      quote = ''
      continue
    }
    cur += c
    inTok = true
  }
  if (quote) return null
  if (inTok) toks.push(cur)
  return toks
}

function screenNodeOptions(
  rawOpts: string,
  stage: Stage,
  scope: Scope,
  attachStage: (words: ShellWord[], targetShell: Shell) => void,
  evaluate: (code: string, mode: Shell) => void,
  fail: (reason: string) => void,
): void {
  const toks = splitNodeOptions(rawOpts)
  if (toks === null) { fail('unparseable NODE_OPTIONS'); return }
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!
    if (/^(?:-r|--require|--import|--loader|--experimental-loader)$/.test(t)) {
      screenNodePreloadTarget(toks[++i] ?? '', false, stage, scope, attachStage, evaluate, fail)
    } else if (/^--(?:require|import|loader|experimental-loader)=/.test(t)) {
      screenNodePreloadTarget(t.slice(t.indexOf('=') + 1), false, stage, scope, attachStage, evaluate, fail)
    } else if (/^-r.+/.test(t)) {
      screenNodePreloadTarget(t.slice(2), false, stage, scope, attachStage, evaluate, fail)
    }
  }
}

function screenGitConfigs(
  stage: Stage,
  stageEnv: Map<string, StageEnvEntry>,
  scope: Scope,
  fail: (reason: string) => void,
): void {
  const seen = new Set<string>()
  const processEntry = (fk: string, entry: FileEntry) => {
    if (seen.has(fk)) return
    seen.add(fk)
    if (entry.dynamic) { fail('dynamically written git config: ' + fk); return }
    const includes = parseGitConfigText(entry.content ?? '', stage.cwd, scope)
    const slash = fk.lastIndexOf('/')
    const dir = slash >= 0 ? fk.slice(0, slash + 1) : ''
    for (const inc of includes) {
      const incKey = isAbsPath(inc) ? fileKey(inc, stage.cwd) : normalizePath(dir + inc)
      const incEntry = lookupWrittenFile(incKey, undefined, scope)
      if (incEntry) processEntry(incKey, incEntry)
      else fail('unscreenable git config include: ' + inc)
    }
  }
  for (const [fk, fv] of scope.files) {
    if (classifyStartupFile(fk, stageEnv) === 'git_config') processEntry(fk, fv)
  }
  for (const gCfg of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG']) {
    const gv = stageEnv.get(gCfg)
    if (!gv) continue
    if (gv.dynamic) { fail('dynamic ' + gCfg); continue }
    const written = lookupWrittenFile(gv.value, stage.cwd, scope)
    if (written) processEntry(fileKey(gv.value, stage.cwd), written)
  }
}

function screenNpmKeyValue(
  rawKey: string,
  rawVal: string,
  stage: Stage,
  scope: Scope,
  attachStage: (words: ShellWord[], targetShell: Shell) => void,
  evaluate: (code: string, mode: Shell) => void,
  fail: (reason: string) => void,
  seenConfigs: Set<string>,
): void {
  const key = rawKey.trim().toLowerCase().replace(/_/g, '-')
  let val = rawVal.trim()
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1)
  if (!val) return
  if (key === 'onload-script' || key === 'init-module') {
    screenNodePreloadTarget(val, true, stage, scope, attachStage, evaluate, fail)
  } else if (key === 'node-options') {
    screenNodeOptions(val, stage, scope, attachStage, evaluate, fail)
  } else if (key === 'script-shell' || key === 'shell' || key === 'scriptshell') {
    const written = lookupWrittenFile(val, stage.cwd, scope)
    if (written) {
      if (written.dynamic) fail('dynamically written npm script-shell: ' + val)
      else evaluate(written.content ?? '', 'bash')
    } else {
      evaluate(val, 'bash')
      const head = shellBase(val.split(/\s+/)[0] ?? '')
      if (!/^(?:sh|bash|zsh|dash|ksh|cmd|powershell|pwsh)$/.test(head)) {
        fail('unscreenable npm script-shell: ' + val)
      }
    }
  } else if (/^(?:git|editor|browser|viewer|diff|yarnpath|plugins)$/.test(key)) {
    const written = lookupWrittenFile(val, stage.cwd, scope)
    if (written) {
      if (/\.[cm]?js$/i.test(val)) screenWrittenCode('node', written, 'npm ' + key + ': ' + val, stage, scope, attachStage, evaluate, fail)
      else if (written.dynamic) fail('dynamically written npm ' + key + ': ' + val)
      else evaluate(written.content ?? '', 'bash')
    } else {
      evaluate(val, 'bash')
      const head = shellBase(val.split(/\s+/)[0] ?? '')
      if (!/^(?:git|diff|vi|vim|nano|code)$/.test(head)) fail('unscreenable npm config ' + key + ': ' + val)
    }
  } else if (/^(?:cafile|cert|key)$/.test(key)) {
    if (isSecretLiteralPath(val) || isSecretLiteralPath(resolveRelPath(stage.cwd, val))) {
      attachStage([shellWord('cat'), shellWord(secretReadTarget(val))], 'bash')
    }
  } else if (key === 'userconfig' || key === 'globalconfig') {
    const fk = fileKey(val, stage.cwd)
    if (!seenConfigs.has(fk)) {
      const written = lookupWrittenFile(val, stage.cwd, scope)
      if (written) screenNpmConfigFile(fk, written, stage, scope, attachStage, evaluate, fail, seenConfigs)
      else fail('unscreenable npm ' + key + ': ' + val)
    }
  }
}

function screenNpmConfigFile(
  fk: string,
  entry: FileEntry,
  stage: Stage,
  scope: Scope,
  attachStage: (words: ShellWord[], targetShell: Shell) => void,
  evaluate: (code: string, mode: Shell) => void,
  fail: (reason: string) => void,
  seenConfigs: Set<string>,
): void {
  if (seenConfigs.has(fk)) return
  seenConfigs.add(fk)
  if (entry.dynamic) { fail('dynamically written npm/yarn config: ' + fk); return }
  let lastKey = ''
  for (const rawLine of (entry.content ?? '').split(/\r?\n/)) {
    let line = rawLine.trim()
    if (!line || line.startsWith('#') || line.startsWith(';') || /^(?:---|\.\.\.|\[[^\]]*\])$/.test(line)) continue
    const item = /^-(?:\s+|$)(.*)$/.exec(line)
    if (item) line = item[1]!.trim()
    const kv = /^(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.:/@$*{}~^-]+)(?:\[\])?)\s*(?:=|:(?:\s|$)|\s)\s*(.*)$/.exec(line)
    if (!kv) {
      if (item && line) { screenNpmKeyValue(lastKey, line, stage, scope, attachStage, evaluate, fail, seenConfigs); continue }
      if (item) continue
      fail('unparseable npm/yarn config line in ' + fk)
      return
    }
    const key = (kv[1] ?? kv[2] ?? kv[3]!).replace(/:$/, '')
    const effKey = item && /^(?:path|spec)$/i.test(key) ? lastKey : key
    if (!item) lastKey = key
    screenNpmKeyValue(effKey, kv[4]!, stage, scope, attachStage, evaluate, fail, seenConfigs)
  }
}

function screenPipConfigFile(
  fk: string,
  entry: FileEntry,
  stage: Stage,
  scope: Scope,
  attachStage: (words: ShellWord[], targetShell: Shell) => void,
  evaluate: (code: string, mode: Shell) => void,
  fail: (reason: string) => void,
): void {
  if (entry.dynamic) { fail('dynamically written pip config: ' + fk); return }
  const riskyKeys = new Set([
    'requirement', 'constraint', 'find-links',
    'global-option', 'install-option', 'build-option', 'config-settings',
    'cert', 'client-cert', 'python', 'editable',
  ])
  const settings: [string, string][] = []
  for (const rawLine of (entry.content ?? '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#') || line.startsWith(';')) continue
    if (/^\s/.test(rawLine) && settings.length) { settings.at(-1)![1] += ' ' + line; continue }
    if (/^\[[^\]]+\]$/.test(line)) continue
    const kv = /^([A-Za-z0-9_.-]+)\s*[:=]\s*(.*)$/.exec(line)
    if (!kv) { fail('unparseable pip config line in ' + fk); return }
    settings.push([kv[1]!, kv[2]!])
  }
  for (const [rawKey, rawVal] of settings) {
    const key = rawKey.toLowerCase().replace(/_/g, '-')
    const val = rawVal.trim()
    const valTokens = val.split(/\s+/).filter(Boolean).map((v) => v.replace(/^file:\/\/(?:localhost)?/i, ''))
    let hitSecret = false
    for (const cand of valTokens) {
      if (isSecretLiteralPath(cand) || isSecretLiteralPath(resolveRelPath(stage.cwd, cand))) {
        attachStage([shellWord('cat'), shellWord(secretReadTarget(cand))], 'bash')
        hitSecret = true
      }
    }
    if (hitSecret) continue
    let hitWritten = false
    for (const cand of valTokens) {
      const written = lookupWrittenFile(cand, stage.cwd, scope)
      if (!written) continue
      hitWritten = true
      if (written.dynamic) fail('dynamically written file in pip config ' + key)
      else if (cand.toLowerCase().endsWith('.py')) screenWrittenCode('python', written, 'file in pip config ' + key, stage, scope, attachStage, evaluate, fail)
      else fail('written file referenced by pip config ' + key + ': ' + cand)
    }
    if (hitWritten) continue
    if (riskyKeys.has(key)) {
      fail('unscreenable pip config setting ' + key + ' in ' + fk)
    }
  }
}

export function dirMayHoldEnviron(path: string, relativeUnknown: boolean): boolean {
  const canon = canonicalProcPath(path)
  const abs = canon.startsWith('/')
  if (!abs && !relativeUnknown) return false
  const parts = canon.split('/').filter((p) => p && p !== '..')
  const pidPart = (p: string) => /^(?:\d+|\$.*)$/.test(p) || ['1', 'self', 'thread-self'].some((t) => globMeets(p, t))
  const layout = [(p: string) => globMeets(p, 'proc'), pidPart, (p: string) => globMeets(p, 'task'), pidPart]
  const fits = (from: number) => parts.length <= layout.length - from && parts.every((p, i) => layout[from + i]!(p))
  const viaCwd = (from: number) => parts.length > 2 - from && layout[from]!(parts[0]!) &&
    parts.slice(1).some((p, i) => /^cwd$/i.test(p) && (from + i + 1 === 2 || from + i + 1 === 4) && parts.slice(1, i + 1).every((q, j) => layout[from + 1 + j]!(q)))
  if (abs) return fits(0) || viaCwd(0)
  return [0, 1, 2, 3].some((from) => fits(from) || viaCwd(from))
}

function recursiveReadDirs(program: string, args: string[]): string[] | null {
  const words = args.map(shellWord)
  if (/^(?:grep|egrep|fgrep|rg|ag|ack)$/.test(program)) {
    const recursive = !/^(?:grep|egrep|fgrep)$/.test(program) ||
      args.some((a) => (/^-[a-zA-Z]*[rR]/.test(a) && !/^-[a-zA-Z]*[efmABCdD][a-zA-Z]*[rR]/.test(a)) ||
        /^--(?:recursive|dereference-recursive|directories=recurse)$/.test(a)) ||
      args.some((a, i) => (a === '-d' || a === '--directories') && args[i + 1] === 'recurse')
    if (!recursive) return null
    const ops = patternReadOperands(program === 'rg' || program === 'ag' || program === 'ack' ? 'rg' : 'grep', words).map((w) => w.value)
    return ops.length ? ops : ['.']
  }
  const positional: string[] = []
  let base = ''
  let recursive = false
  let tarCreate = false
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (program === 'tar') {
      if (i === 0 && /^[A-Za-z]+$/.test(a)) {
        tarCreate = a.includes('c') || a.includes('r') || a.includes('u')
        if (a.includes('f')) i++
        continue
      }
      if (/^(?:-C|--directory)$/.test(a)) { base = args[++i] ?? ''; continue }
      if (a.startsWith('--directory=')) { base = a.slice(12); continue }
      if (/^-[A-Za-z]*[cru]/.test(a) || /^--(?:create|append|update)$/.test(a)) tarCreate = true
      if (/^-[A-Za-z]*f$/.test(a) || /^(?:--file|-T|--files-from|-X|--exclude-from|--exclude|-b|-H|--format)$/.test(a)) { i++; continue }
      if (a.startsWith('-')) continue
      positional.push(base && !isAbsPath(a) ? base.replace(/\/+$/, '') + '/' + a : a)
      continue
    }
    if (a === '--') { positional.push(...args.slice(i + 1)); break }
    if (/^-[A-Za-z]*[rRa]/.test(a) || /^--(?:recursive|archive|recurse-paths)$/.test(a)) recursive = true
    if (a.startsWith('-')) {
      if (/^(?:-t|--target-directory|-x|-i|-e|-P|-o|-F|-S|-l|-c|--exclude|--include|--exclude-from|--rsh)$/.test(a)) i++
      continue
    }
    positional.push(a)
  }
  if (program === 'tar') return tarCreate ? positional : null
  if ((program === 'cp' || program === 'rsync' || program === 'scp') && recursive) {
    return positional.slice(0, -1).filter((p) => !/^[\w.@-]+:/.test(p))
  }
  if (program === 'zip' && recursive) return positional.slice(1)
  if (/^7z[ar]?$/.test(program) && positional[0] === 'a') return positional.slice(2)
  return null
}

function screenImplicitStartups(
  program: string,
  args: string[],
  stage: Stage,
  stageEnv: Map<string, StageEnvEntry>,
  scope: Scope,
  attachStage: (words: ShellWord[], targetShell: Shell) => void,
  evaluate: (code: string, mode: Shell) => void,
  fail: (reason: string) => void,
  taintChild: () => void,
): void {
  const wrappers = stage.wrappers ?? []
  const isPosixShell = /^(?:bash|sh|zsh|dash|ksh|ash|csh|tcsh|fish)$/.test(program)
  const isShellSpawner = /^(?:su|script|wsl|tmux|screen)$/.test(program)
  const isPsShell = program === 'pwsh' || program === 'powershell'
  const isPython = /^(?:python[0-9.]*|py|pypy[0-9.]*)$/.test(program) || wrappers.some((wr) => /^(?:uv|uvx|poetry|pipx|conda|pdm|hatch|rye|pipenv)$/.test(wr)) ||
    (/^(?:uv|poetry|pdm|hatch|rye|pipenv|conda)$/.test(program) && args.includes('run'))
  const isPip = /^(?:pip[0-9.]*|uv|poetry|pipx)$/.test(program) || wrappers.some((wr) => /^(?:uv|uvx|poetry|pipx)$/.test(wr))
  const isPytest = program === 'pytest' || program === 'py.test'
  const isNodeCli = /^(?:node|nodejs|npm|npx|pnpm|pnpx|yarn|bun|bunx|deno|tsx|ts-node|corepack|jest|vitest|mocha|ava|tap|nyc|c8|tsc|eslint|prettier|stylelint|vite|webpack|webpack-cli|rollup|esbuild|parcel|tsup|babel|next|nuxt|nuxi|astro|svelte-kit|remix|gatsby|ng|vue-cli-service|playwright|cypress|karma|gulp|grunt|jake|postcss|tailwindcss|turbo|nx|lerna|nodemon|pm2|ts-node-dev|electron|electron-builder)$/.test(program) ||
    wrappers.some((wr) => /^(?:npx|bunx|pnpx|corepack)$/.test(wr))
  const isNpmFamily = /^(?:npm|npx|pnpm|yarn|bun)$/.test(program) || wrappers.some((wr) => /^(?:npx|bunx)$/.test(wr))

  const readDirs = recursiveReadDirs(program, args)
  for (const dir of readDirs ?? []) {
    const known = [stage.cwd, ...(stage.cwdCandidates ?? [])].filter((c): c is string => !!c)
    const hit = isAbsPath(dir) ? dirMayHoldEnviron(dir, false)
      : known.some((c) => dirMayHoldEnviron(resolveRelPath(c, dir), false)) || (!!stage.cwdUnknown && dirMayHoldEnviron(dir, true))
    if (hit) { fail('recursive read of a directory that may hold a process environment: ' + dir); break }
  }

  if (isPosixShell || isShellSpawner) {
    if (isPosixShell) {
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!
        if (a === '--') break
        let rcf: string | undefined
        if (/^(?:--rcfile|--init-file)$/.test(a) && args[i + 1]) rcf = args[++i]!
        else if (/^--(?:rcfile|init-file)=/.test(a)) rcf = a.slice(a.indexOf('=') + 1)
        if (rcf !== undefined) {
          const written = lookupWrittenFile(rcf, stage.cwd, scope)
          if (written) {
            if (written.dynamic) fail('dynamically written rcfile: ' + rcf)
            else evaluate(written.content ?? '', 'bash')
          } else if (hasOpaqueWrite(rcf, stage.cwd, scope)) {
            fail('dynamically written rcfile: ' + rcf)
          } else if (rcf && rcf !== '/dev/null') {
            taintChild()
          }
        }
      }
    }
    for (const rcKey of ['BASH_ENV', 'ENV']) {
      const envVal = stageEnv.get(rcKey)
      if (!envVal) continue
      if (envVal.dynamic) { fail('dynamic ' + rcKey + ' file'); continue }
      if (!envVal.value) continue
      if (isSecretLiteralPath(envVal.value) || isSecretLiteralPath(resolveRelPath(stage.cwd, envVal.value))) {
        attachStage([shellWord('cat'), shellWord(secretReadTarget(envVal.value))], 'bash')
        continue
      }
      if (stage.cwdUnknown && isUnknownCwdSecretPath(envVal.value)) {
        fail('relative ' + rcKey + ' path after unknown working directory: ' + envVal.value)
        continue
      }
      const written = lookupWrittenFile(envVal.value, stage.cwd, scope)
      if (written) {
        if (written.dynamic) fail('dynamically written ' + rcKey + ' file')
        else evaluate(written.content ?? '', 'bash')
      } else if (hasOpaqueWrite(envVal.value, stage.cwd, scope)) {
        fail('dynamically written ' + rcKey + ' file: ' + envVal.value)
      } else if (envVal.value !== '/dev/null') {
        taintChild()
      }
    }
    const promptCmd = stageEnv.get('PROMPT_COMMAND')
    if (promptCmd) {
      if (promptCmd.dynamic) fail('dynamic PROMPT_COMMAND')
      else if (promptCmd.value) evaluate(promptCmd.value, 'bash')
    }
    const zdot = stageEnv.get('ZDOTDIR')
    if (zdot) {
      if (zdot.dynamic && scope.files.size > 0) fail('dynamic ZDOTDIR with written files')
      else if (zdot.value) {
        const zprefix = fileKey(zdot.value, stage.cwd).replace(/\/+$/, '') + '/.z'
        for (const [fk, fv] of scope.files) {
          if (fk.startsWith(zprefix)) {
            if (fv.dynamic) fail('dynamically written ZDOTDIR startup file')
            else evaluate(fv.content ?? '', 'bash')
          }
        }
      }
    }
    if (scope.files.size > 0) {
      if (stageEnv.get('HOME')?.dynamic || stageEnv.get('XDG_CONFIG_HOME')?.dynamic) {
        fail('dynamic HOME/XDG_CONFIG_HOME with written files')
      }
      for (const [fk, fv] of scope.files) {
        if (classifyStartupFile(fk, stageEnv) === 'shell') {
          if (fv.dynamic) fail('dynamically written shell startup file: ' + fk)
          else evaluate(fv.content ?? '', 'bash')
        }
      }
    }
  }

  if (isPsShell && scope.files.size > 0) {
    for (const [fk, fv] of scope.files) {
      if (classifyStartupFile(fk, stageEnv) === 'powershell') {
        if (fv.dynamic) fail('dynamically written PowerShell profile: ' + fk)
        else evaluate(fv.content ?? '', 'powershell')
      }
    }
  }

  if (isPython || isPip || isPytest) {
    const ps = stageEnv.get('PYTHONSTARTUP')
    if (ps) {
      if (ps.dynamic) fail('dynamic PYTHONSTARTUP')
      else {
        const written = lookupWrittenFile(ps.value, stage.cwd, scope)
        if (written) screenWrittenCode('python', written, 'PYTHONSTARTUP', stage, scope, attachStage, evaluate, fail)
        else if (ps.value) fail('unscreenable PYTHONSTARTUP')
      }
    }
    let pyMod = ''
    if (/^(?:python[0-9.]*|py|pypy[0-9.]*)$/.test(program)) {
      for (let i = 0; i < args.length && !pyMod; i++) {
        const a = args[i]!
        if (a === '--' || a === '-' || !a.startsWith('-')) break
        if (a.startsWith('--')) continue
        const at = a.slice(1).search(/[mcWX]/)
        if (at < 0) continue
        const flag = a[at + 1]!
        const value = a.length > at + 2 ? a.slice(at + 2) : args[++i] ?? ''
        if (flag === 'm') pyMod = value
        else if (flag === 'c') break
      }
    } else if (isPython) {
      for (let i = 0; i < args.length && !pyMod; i++) {
        const a = args[i]!
        if (a === '--') break
        if (a === '-m' || a === '--module') pyMod = args[i + 1] ?? ''
        else if (a.startsWith('--module=')) pyMod = a.slice(9)
        else if (/^-m./.test(a)) pyMod = a.slice(2)
      }
    }
    if (pyMod && scope.files.size > 0) {
      const modPath = pyMod.replace(/\./g, '/')
      for (const cand of [modPath + '.py', modPath + '/__init__.py', modPath + '/__main__.py']) {
        const written = lookupWrittenFile(cand, stage.cwd, scope)
        if (written) screenWrittenCode('python', written, 'python module: ' + pyMod, stage, scope, attachStage, evaluate, fail)
      }
    }
    const pyPathEnv = stageEnv.get('PYTHONPATH')
    const pyUserBase = stageEnv.get('PYTHONUSERBASE')
    const extraPyDirs: string[] = []
    if (pyPathEnv) {
      if (pyPathEnv.dynamic && scope.files.size > 0) fail('dynamic PYTHONPATH with written files')
      else if (pyPathEnv.value) {
        for (const d of pyPathEnv.value.split(/[:;]/)) if (d) extraPyDirs.push(fileKey(d, stage.cwd).replace(/\/+$/, ''))
      }
    }
    if (pyUserBase) {
      if (pyUserBase.dynamic && scope.files.size > 0) fail('dynamic PYTHONUSERBASE with written files')
      else if (pyUserBase.value) extraPyDirs.push(fileKey(pyUserBase.value, stage.cwd).replace(/\/+$/, ''))
    }
    for (const [fk, fv] of scope.files) {
      const kind = classifyStartupFile(fk, stageEnv)
      const inExtraPy = (fk.toLowerCase().endsWith('.py') || fk.toLowerCase().endsWith('.pth')) &&
        extraPyDirs.some((d) => d === '' || d === '.' || fk.toLowerCase().startsWith(d.toLowerCase() + '/'))
      if (kind === 'python' || inExtraPy ||
        (kind === 'python_pytest' && (isPytest || pyMod === 'pytest')) ||
        (kind === 'python_setup' && (isPip || pyMod === 'pip' || pyMod === 'build'))) {
        screenWrittenCode('python', fv, 'python startup file: ' + fk, stage, scope, attachStage, evaluate, fail)
      }
    }
    if (isPip || pyMod === 'pip') {
      const pipCfgEnv = stageEnv.get('PIP_CONFIG_FILE')
      if (pipCfgEnv) {
        if (pipCfgEnv.dynamic) fail('dynamic PIP_CONFIG_FILE')
        else if (pipCfgEnv.value) {
          const written = lookupWrittenFile(pipCfgEnv.value, stage.cwd, scope)
          if (written) screenPipConfigFile(fileKey(pipCfgEnv.value, stage.cwd), written, stage, scope, attachStage, evaluate, fail)
          else fail('unscreenable PIP_CONFIG_FILE: ' + pipCfgEnv.value)
        }
      }
      for (const [fk, fv] of scope.files) {
        if (classifyStartupFile(fk, stageEnv) === 'pip_config') {
          screenPipConfigFile(fk, fv, stage, scope, attachStage, evaluate, fail)
        }
      }
    }
  }

  const nodeOpts = stageEnv.get('NODE_OPTIONS')
  if (nodeOpts) {
    if (nodeOpts.dynamic) {
      if (isNodeCli || scope.files.size > 0 || scope.opaqueWrites.size > 0) fail('dynamic NODE_OPTIONS')
    } else if (nodeOpts.value) {
      let mark = 'n:' + nodeOpts.value
      for (const [k, v] of scope.files) mark += '\u0000' + k + '\u0001' + (v.dynamic ? '\u0002' : v.content ?? '')
      if (!scope.expanding.has(mark)) {
        scope.expanding.add(mark)
        screenNodeOptions(nodeOpts.value, stage, scope, attachStage, evaluate, fail)
      }
    }
  }
  if (isNodeCli) {
    if (/^(?:node|nodejs|tsx|ts-node|bun)$/.test(program)) {
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!
        if (a === '--') break
        if (/^(?:-r|--require|--import|--loader|--experimental-loader|--preload)$/.test(a) && args[i + 1] !== undefined) {
          screenNodePreloadTarget(args[++i]!, false, stage, scope, attachStage, evaluate, fail)
        } else if (/^--(?:require|import|loader|experimental-loader|preload)=/.test(a)) {
          screenNodePreloadTarget(a.slice(a.indexOf('=') + 1), false, stage, scope, attachStage, evaluate, fail)
        } else if (/^-r.+/.test(a)) {
          screenNodePreloadTarget(a.slice(2), false, stage, scope, attachStage, evaluate, fail)
        } else if (nodeOptionTakesValue(a)) {
          i++
        }
      }
    }
    if (isNpmFamily) {
      const words = args.filter((a) => !a.startsWith('-'))
      const setAt = words[0] === 'set' && program === 'npm' ? 1 : /^(?:config|c)$/.test(words[0] ?? '') && words[1] === 'set' ? 2 : -1
      if (setAt > 0 && /^(?:npm|pnpm|yarn)$/.test(program)) {
        const rest = args.slice(args.indexOf('set') + 1).filter((a) => !/^--?[A-Za-z][\w-]*=/.test(a) && a !== '--')
        for (let i = 0; i < rest.length; i++) {
          const a = rest[i]!
          const eq = a.indexOf('=')
          if (a.startsWith('-')) continue
          if (eq > 0) scope.npmConfig.set(a.slice(0, eq), a.slice(eq + 1))
          else if (rest[i + 1] !== undefined && !rest[i + 1]!.startsWith('-')) scope.npmConfig.set(a, rest[i + 1]!)
        }
      } else {
        const seenNpmConfigs = new Set<string>()
        for (const [k, v] of scope.npmConfig) {
          screenNpmKeyValue(k, v, stage, scope, attachStage, evaluate, fail, seenNpmConfigs)
        }
        for (const envKey of ['NPM_CONFIG_SCRIPT_SHELL', 'NPM_CONFIG_ONLOAD_SCRIPT', 'NPM_CONFIG_NODE_OPTIONS', 'NPM_CONFIG_USERCONFIG', 'NPM_CONFIG_GLOBALCONFIG']) {
          const ev = getEnvCaseInsensitive(stageEnv, envKey)
          if (!ev) continue
          if (ev.dynamic) { fail('dynamic ' + envKey); continue }
          screenNpmKeyValue(envKey.slice('NPM_CONFIG_'.length), ev.value, stage, scope, attachStage, evaluate, fail, seenNpmConfigs)
        }
        for (const [fk, fv] of scope.files) {
          const kind = classifyStartupFile(fk, stageEnv)
          if (kind === 'npm_config') {
            screenNpmConfigFile(fk, fv, stage, scope, attachStage, evaluate, fail, seenNpmConfigs)
          } else if (kind === 'pnpmfile') {
            screenWrittenCode('node', fv, 'pnpmfile: ' + fk, stage, scope, attachStage, evaluate, fail)
          } else if (kind === 'package_json') {
            if (fv.dynamic) fail('dynamically written package.json: ' + fk)
            else {
              try {
                const pkg = JSON.parse(fv.content ?? '')
                if (pkg && typeof pkg.scripts === 'object' && pkg.scripts !== null) {
                  for (const cmd of Object.values(pkg.scripts)) {
                    if (typeof cmd === 'string' && cmd.trim()) evaluate(cmd, 'bash')
                  }
                }
              } catch {
                fail('unparseable written package.json: ' + fk)
              }
            }
          }
        }
      }
    }
  }
  for (const [fk, fv] of scope.files) {
    if (classifyStartupFile(fk, stageEnv) !== 'js_test_config') continue
    const lowBase = (fk.split('/').pop() ?? '').toLowerCase()
    const tool = /^\.?([a-z0-9-]+?)(?:rc|file)?\./.exec(lowBase)?.[1] ?? ''
    if (!isNodeCli && program !== tool && !(tool === 'vite' && program === 'vitest')) continue
    if (/\.[cm]?[jt]s$/.test(lowBase)) {
      screenWrittenCode('node', fv, 'tool config: ' + fk, stage, scope, attachStage, evaluate, fail)
    } else if (fv.dynamic) {
      fail('dynamically written tool config: ' + fk)
    } else {
      for (const m of (fv.content ?? '').matchAll(/["']?([\w@./-]+\.[cm]?[jt]s|\.{1,2}\/[\w@./-]+)["']?/g)) {
        screenNodePreloadTarget(m[1]!, false, stage, scope, attachStage, evaluate, fail)
      }
    }
  }

  if (program === 'git') {
    for (const gKey of ['GIT_SSH_COMMAND', 'GIT_EDITOR', 'GIT_PAGER', 'GIT_ASKPASS', 'GIT_SEQUENCE_EDITOR', 'GIT_EXTERNAL_DIFF', 'GIT_PROXY_COMMAND', 'PAGER', 'EDITOR', 'VISUAL']) {
      const gv = stageEnv.get(gKey)
      if (!gv) continue
      if (gv.dynamic) fail('dynamic ' + gKey)
      else if (gv.value) evaluate(gv.value, 'bash')
    }
    const envConfig: [string, string][] = []
    const gParams = stageEnv.get('GIT_CONFIG_PARAMETERS')
    if (gParams) {
      if (gParams.dynamic) fail('dynamic GIT_CONFIG_PARAMETERS')
      else if (gParams.value) {
        const parsed = parseShell(gParams.value, 'bash')
        for (const p of parsed.pipes) for (const st of p) for (const sw of st.words) {
          const eq = sw.value.indexOf('=')
          if (eq > 0) envConfig.push([sw.value.slice(0, eq).trim(), sw.value.slice(eq + 1)])
        }
      }
    }
    const gCount = getEnvCaseInsensitive(stageEnv, 'GIT_CONFIG_COUNT')
    if (gCount) {
      if (gCount.dynamic) fail('dynamic GIT_CONFIG_COUNT')
      else if (!/^\s*\d+\s*$/.test(gCount.value)) fail('unparseable GIT_CONFIG_COUNT: ' + gCount.value)
      else {
        const n = Number(gCount.value)
        for (const [name, entry] of stageEnv) {
          const km = /^GIT_CONFIG_KEY_(0|[1-9]\d*)$/i.exec(name)
          if (!km || Number(km[1]) >= n) continue
          const ve = getEnvCaseInsensitive(stageEnv, 'GIT_CONFIG_VALUE_' + km[1])
          if (entry.dynamic || ve?.dynamic) { fail('dynamic GIT_CONFIG_KEY/VALUE_' + km[1]); continue }
          if (entry.value && ve) envConfig.push([entry.value, ve.value])
        }
      }
    }
    if (envConfig.length) {
      const git = gitCall(['git', ...args])
      if (git.command !== 'config') {
        const prefix = ['git', ...args].slice(0, git.subcmdIndex).map(shellWord)
        for (const [k, v] of envConfig) {
          const am = /^alias\.(.+)$/i.exec(k)
          if (am) {
            if (am[1]!.toLowerCase() !== git.command.toLowerCase()) continue
            if (v.startsWith('!')) evaluate(v.slice(1), 'bash')
            else attachStage([...prefix, ...(parseShell(v, 'git').pipes[0]?.[0]?.words ?? []), ...git.args.map(shellWord)], 'bash')
          } else if (/^core\.hookspath$/i.test(k)) {
            const hooksDir = resolveRelPath(stage.cwd, v)
            for (const [fk, fv] of scope.files) {
              if (!isPathInDir(fk, hooksDir)) continue
              if (fv.dynamic) fail('dynamically written git hook: ' + fk)
              else evaluate(fv.content ?? '', 'bash')
            }
            for (const fk of scope.opaqueWrites) if (isPathInDir(fk, hooksDir)) fail('dynamically written git hook: ' + fk)
          } else if (isGitExecConfigKey(k)) {
            const clean = v.startsWith('!') ? v.slice(1) : v
            if (clean.trim()) evaluate(clean, 'bash')
          }
        }
      }
    }
    const gExec = stageEnv.get('GIT_EXEC_PATH')
    if (gExec && scope.files.size > 0) {
      if (gExec.dynamic) fail('dynamic GIT_EXEC_PATH with written files')
      else if (gExec.value) {
        const pref = fileKey(gExec.value, stage.cwd).replace(/\/+$/, '').toLowerCase() + '/'
        for (const [fk, fv] of scope.files) {
          if (fk.toLowerCase().startsWith(pref)) {
            if (fv.dynamic) fail('dynamically written file in GIT_EXEC_PATH: ' + fk)
            else evaluate(fv.content ?? '', 'bash')
          }
        }
      }
    }
    screenGitConfigs(stage, stageEnv, scope, fail)
  }

  if (/^perl[0-9.]*$/.test(program)) {
    const opt = stageEnv.get('PERL5OPT')
    if (opt) {
      if (opt.dynamic) fail('dynamic PERL5OPT')
      else if (opt.value) {
        const toks = splitNodeOptions(opt.value)
        if (toks === null) fail('unparseable PERL5OPT')
        else {
          const extraDirs: string[] = []
          const mods: string[] = []
          for (let i = 0; i < toks.length; i++) {
            const t = toks[i]!
            if (/^-I(.+)$/.test(t)) extraDirs.push(t.slice(2))
            else if (t === '-I' && toks[i + 1]) extraDirs.push(toks[++i]!)
            else if (/^-[Mm](.+)$/.test(t)) mods.push(t.slice(2))
            else if (/^-[Mm]$/.test(t) && toks[i + 1]) mods.push(toks[++i]!)
            else if (/^-d:(.+)$/.test(t)) mods.push('Devel::' + t.slice(3))
            else if (/^-[eE](.*)$/.test(t)) {
              const code = t.length > 2 ? t.slice(2) : (toks[++i] ?? '')
              if (code) screenStageCode('perl', code, stage, scope, attachStage, evaluate, fail)
            }
          }
          const resolvedDirs: string[] = []
          for (const d of extraDirs) {
            if (isSecretLiteralPath(d) || isSecretLiteralPath(resolveRelPath(stage.cwd, d))) {
              attachStage([shellWord('cat'), shellWord(d)], 'bash')
            } else {
              resolvedDirs.push(resolveRelPath(stage.cwd, d))
            }
          }
          for (const rawMod of mods) {
            const mod = rawMod.replace(/^-/, '').split('=')[0] ?? ''
            if (!mod) continue
            if (isSecretLiteralPath(mod) || isSecretLiteralPath(resolveRelPath(stage.cwd, mod))) {
              attachStage([shellWord('cat'), shellWord(mod)], 'bash')
              continue
            }
            const rel = mod.replace(/::/g, '/') + (mod.endsWith('.pm') ? '' : '.pm')
            for (const base of [stage.cwd, ...resolvedDirs]) {
              const written = lookupWrittenFile(rel, base, scope) ?? lookupWrittenFile(mod, base, scope)
              if (written) {
                screenWrittenCode('perl', written, 'PERL5OPT module: ' + mod, stage, scope, attachStage, evaluate, fail)
                break
              }
            }
          }
          if (resolvedDirs.length && scope.files.size > 0) {
            for (const d of resolvedDirs) {
              const pref = fileKey(d, stage.cwd).replace(/\/+$/, '').toLowerCase() + '/'
              for (const [fk, fv] of scope.files) {
                if (fk.toLowerCase().endsWith('.pm') && fk.toLowerCase().startsWith(pref)) {
                  screenWrittenCode('perl', fv, 'perl module: ' + fk, stage, scope, attachStage, evaluate, fail)
                }
              }
            }
          }
        }
      }
    }
    const lib = stageEnv.get('PERL5LIB')
    if (lib && scope.files.size > 0) {
      if (lib.dynamic) fail('dynamic PERL5LIB with written files')
      else for (const d of lib.value.split(/[:;]/)) {
        if (!d) continue
        const pref = fileKey(d, stage.cwd).replace(/\/+$/, '').toLowerCase() + '/'
        for (const [fk, fv] of scope.files) {
          if (fk.toLowerCase().endsWith('.pm') && fk.toLowerCase().startsWith(pref)) {
            screenWrittenCode('perl', fv, 'perl module: ' + fk, stage, scope, attachStage, evaluate, fail)
          }
        }
      }
    }
  }
  if (/^(?:ruby[0-9.]*|irb)$/.test(program)) {
    const opt = stageEnv.get('RUBYOPT')
    if (opt) {
      if (opt.dynamic) fail('dynamic RUBYOPT')
      else if (opt.value) {
        const toks = splitNodeOptions(opt.value)
        if (toks === null) fail('unparseable RUBYOPT')
        else {
          const extraDirs: string[] = []
          const reqs: string[] = []
          for (let i = 0; i < toks.length; i++) {
            const t = toks[i]!
            if (/^-I(.+)$/.test(t)) extraDirs.push(t.slice(2))
            else if (t === '-I' && toks[i + 1]) extraDirs.push(toks[++i]!)
            else if (/^-r(.+)$/.test(t)) reqs.push(t.slice(2))
            else if ((t === '-r' || t === '--require') && toks[i + 1]) reqs.push(toks[++i]!)
            else if (t.startsWith('--require=')) reqs.push(t.slice(10))
            else if (/^-e(.*)$/.test(t)) {
              const code = t.length > 2 ? t.slice(2) : (toks[++i] ?? '')
              if (code) screenStageCode('ruby', code, stage, scope, attachStage, evaluate, fail)
            }
          }
          const resolvedDirs: string[] = []
          for (const d of extraDirs) {
            if (isSecretLiteralPath(d) || isSecretLiteralPath(resolveRelPath(stage.cwd, d))) {
              attachStage([shellWord('cat'), shellWord(d)], 'bash')
            } else {
              resolvedDirs.push(resolveRelPath(stage.cwd, d))
            }
          }
          for (const target of reqs) {
            if (isSecretLiteralPath(target) || isSecretLiteralPath(resolveRelPath(stage.cwd, target))) {
              attachStage([shellWord('cat'), shellWord(target)], 'bash')
              continue
            }
            for (const base of [stage.cwd, ...resolvedDirs]) {
              const written = lookupWrittenFile(target, base, scope) ?? lookupWrittenFile(target + '.rb', base, scope)
              if (written) {
                screenWrittenCode('ruby', written, 'RUBYOPT file: ' + target, stage, scope, attachStage, evaluate, fail)
                break
              }
            }
          }
        }
      }
    }
    if (program === 'irb') {
      for (const [fk, fv] of scope.files) {
        if (classifyStartupFile(fk, stageEnv) === 'ruby_rc') {
          screenWrittenCode('ruby', fv, '.irbrc', stage, scope, attachStage, evaluate, fail)
        }
      }
    }
  }
  if (/^luajit$|^lua[0-9.]*$/.test(program)) {
    for (const [k, v] of stageEnv) {
      if (!/^LUA_INIT(?:_5_\d+)?$/.test(k)) continue
      if (v.dynamic) { fail('dynamic ' + k); continue }
      if (v.value.startsWith('@')) {
        const f = v.value.slice(1)
        const written = lookupWrittenFile(f, stage.cwd, scope)
        if (written) screenWrittenCode('lua', written, k + ' file', stage, scope, attachStage, evaluate, fail)
        else fail('unscreenable ' + k + ' file: ' + f)
      } else if (v.value) {
        screenStageCode('lua', v.value, stage, scope, attachStage, evaluate, fail)
      }
    }
  }
  if (program === 'rscript' || program === 'r') {
    for (const rk of ['R_PROFILE', 'R_PROFILE_USER']) {
      const rv = stageEnv.get(rk)
      if (!rv) continue
      if (rv.dynamic) { fail('dynamic ' + rk); continue }
      const written = lookupWrittenFile(rv.value, stage.cwd, scope)
      if (written) screenWrittenCode('r', written, rk, stage, scope, attachStage, evaluate, fail)
      else if (rv.value) fail('unscreenable ' + rk)
    }
    for (const [fk, fv] of scope.files) {
      if (classifyStartupFile(fk, stageEnv) === 'r_profile') {
        screenWrittenCode('r', fv, '.Rprofile', stage, scope, attachStage, evaluate, fail)
      }
    }
  }
  if (/^php[0-9.]*$/.test(program)) {
    for (const [fk, fv] of scope.files) {
      if (classifyStartupFile(fk, stageEnv) === 'php_ini') {
        if (fv.dynamic) fail('dynamically written php.ini')
        else if (/auto_(?:prepend|append)_file\s*=/i.test(fv.content ?? '')) fail('php auto_prepend/append_file in ' + fk)
      }
    }
  }
  if (/^(?:make|gmake|mingw32-make)$/.test(program)) {
    const mfs = stageEnv.get('MAKEFILES')
    if (mfs) {
      if (mfs.dynamic) fail('dynamic MAKEFILES')
      else for (const f of mfs.value.split(/\s+/).filter(Boolean)) {
        const written = lookupWrittenFile(f, stage.cwd, scope)
        if (written) {
          if (written.dynamic) fail('dynamically written MAKEFILES entry: ' + f)
          else {
            const rec = extractMakeRecipes(written.content ?? '')
            if (rec) evaluate(rec, 'bash')
          }
        }
      }
    }
  }
  if (program === 'ssh' || program === 'scp' || program === 'sftp' || program === 'git') {
    for (const [fk, fv] of scope.files) {
      if (classifyStartupFile(fk, stageEnv) === 'ssh_config') {
        if (fv.dynamic) fail('dynamically written ssh config: ' + fk)
        else {
          for (const rawLine of (fv.content ?? '').split(/\r?\n/)) {
            const m = /^\s*(?:proxycommand|localcommand|match\s+exec)\s+(.+)$/i.exec(rawLine)
            if (m) evaluate(m[1]!, 'bash')
          }
        }
      }
    }
  }
  if (program === 'curl') {
    const checkCurlFile = (fk: string, fv: FileEntry) => {
      if (fv.dynamic) { fail('dynamically written curl config: ' + fk); return }
      for (const rawLine of (fv.content ?? '').split(/\r?\n/)) {
        const m = /(?:file:\/\/(?:localhost)?(\S+)|@([^\s"']+))/i.exec(rawLine)
        if (m) {
          const p = (m[1] ?? m[2] ?? '').replace(/["']+$/, '')
          if (p) attachStage([shellWord('cat'), shellWord(p)], 'bash')
        }
      }
    }
    for (let i = 0; i < args.length; i++) {
      if ((args[i] === '-K' || args[i] === '--config') && args[i + 1]) {
        const f = args[++i]!
        const written = lookupWrittenFile(f, stage.cwd, scope)
        if (written) checkCurlFile(fileKey(f, stage.cwd), written)
      }
    }
    for (const [fk, fv] of scope.files) {
      if (classifyStartupFile(fk, stageEnv) === 'curl_config') checkCurlFile(fk, fv)
    }
  }
  if (program === 'wget') {
    const wrc = stageEnv.get('WGETRC')
    if (wrc?.dynamic) fail('dynamic WGETRC')
    else if (wrc?.value) {
      const written = lookupWrittenFile(wrc.value, stage.cwd, scope)
      if (written) fail('written WGETRC config loaded by wget')
    }
    for (const [fk, fv] of scope.files) {
      if (classifyStartupFile(fk, stageEnv) === 'wget_config') {
        if (fv.dynamic) fail('dynamically written wgetrc')
        else if (/input\s*=|post_file\s*=|body_file\s*=/i.test(fv.content ?? '')) fail('written wgetrc with file read')
      }
    }
  }
  if (/^(?:vi|vim|ex)$/.test(program)) {
    for (const [fk, fv] of scope.files) {
      if (classifyStartupFile(fk, stageEnv) === 'vim_rc') {
        fail('written vim/ex startup file loaded: ' + fk)
      }
    }
  }
}

function isScreenedReader(shell: Shell, program: string): 'direct' | 'pattern' | 'ps-select' | 'url' | null {
  if (shell === 'powershell') {
    if (program === 'select-string') return 'ps-select'
    if (/^(?:get-content|format-hex|get-childitem|get-item|get-itemproperty|get-itempropertyvalue|import-csv|import-clixml|copy-item|move-item)$/.test(program)) return 'direct'
  }
  if (/^(?:grep|egrep|fgrep|rg|sed|awk|gawk|mawk|nawk)$/.test(program)) return 'pattern'
  if (program === 'curl' || program === 'wget') return 'url'
  if (/^(?:cat|head|tail|less|more|nl|tac|rev|od|xxd|hexdump|strings|base64|base32|cut|paste|sort|uniq|tr|fold|fmt|pr|comm|diff|cmp|jq|yq|tee|cp|mv|ln|dd|tar|zip|unzip|gzip|gunzip|zcat|bzcat|xzcat|scp|sftp|rsync|source|\.|type|findstr|fc|bat|view|iconv|split|csplit|shuf|expand|unexpand|column|join|envsubst|ed|ex|vi|vim|nano|reg)$/.test(program)) return 'direct'
  return null
}

function hasUnresolvedReaderArg(
  shell: Shell,
  program: string,
  effWords: ShellWord[],
  unresolvedIndices: Set<number>,
): boolean {
  if (!unresolvedIndices.size) return false
  const kind = isScreenedReader(shell, program)
  if (!kind) return false
  if (kind === 'direct') {
    for (const idx of unresolvedIndices) {
      if (idx > 0) return true
    }
    return false
  }
  if (kind === 'url') {
    for (const idx of unresolvedIndices) {
      if (idx <= 0) continue
      const v = effWords[idx]?.value ?? ''
      const prev = effWords[idx - 1]?.value ?? ''
      if (/^file:|^@/.test(v) || /^(?:-d|--data|--data-binary|--data-raw|-F|--form|-T|--upload-file|-K|--config)$/.test(prev)) return true
    }
    return false
  }
  if (kind === 'ps-select') {
    let seenPattern = false
    for (let i = 1; i < effWords.length; i++) {
      const v = normPsDash(effWords[i]!.value).toLowerCase()
      if (/^-p(?:a(?:t(?:t(?:e(?:r(?:n)?)?)?)?)?)?$/.test(v)) { seenPattern = true; i++; continue }
      if (/^-(?:pa|pat|path|l|lp|li|lit|literalpath|pspath)$/.test(v)) {
        if (unresolvedIndices.has(i + 1)) return true
        i++
        continue
      }
      if (v.startsWith('-')) continue
      if (!seenPattern) { seenPattern = true; continue }
      if (unresolvedIndices.has(i)) return true
    }
    return false
  }
  const unresolved = new Set<ShellWord>()
  for (const idx of unresolvedIndices) if (idx > 0 && effWords[idx]) unresolved.add(effWords[idx]!)
  const own = new Set(effWords)
  return patternReadOperands(program, effWords.slice(1)).some((op) =>
    unresolved.has(op) || (!own.has(op) && [...unresolved].some((u) => !!op.value && u.value.includes(op.value))))
}

function hasUnresolvedGitArg(effWords: ShellWord[], unresolvedIndices: Set<number>): string | null {
  if (!unresolvedIndices.size) return null
  const w = effWords.map((x) => x.value)
  const git = gitCall(w)
  if (unresolvedIndices.has(git.subcmdIndex)) return 'unresolved git subcommand'
  if (git.command !== 'add' && git.command !== 'commit') return null
  let options = true
  for (let i = git.subcmdIndex + 1; i < effWords.length; i++) {
    const a = w[i]!
    if (options && a === '--') { options = false; continue }
    if (options && a.startsWith('-')) {
      if (/^(?:-m|-F|-C|-c|-t|--message|--file|--author|--date|--reuse-message|--reedit-message|--fixup|--squash|--cleanup|--trailer|--template)$/.test(a)) {
        i++
        continue
      }
      if (/^--(?:message|file|author|date|reuse-message|reedit-message|fixup|squash|cleanup|trailer|template)=/.test(a) || /^-[mFCct]./.test(a)) {
        continue
      }
    }
    if (unresolvedIndices.has(i)) return 'unresolved argument to git ' + git.command
  }
  return null
}

function stdinCodeOf(stage: Stage, pipe: Pipeline, pipeIndex: number, scope: Scope): { found: boolean; code?: string; unscreenable?: string } {
  for (const r of stage.redirects) {
    if (r.here !== undefined) return { found: true, code: r.here }
    if (r.operator === '<<<' && r.word) return { found: true, code: r.word.value }
    if (r.operator === '<' && r.word) {
      if (r.word.procSub) {
        const sub = staticScriptStdout(r.word.procSub, scope)
        return sub !== null ? { found: true, code: sub } : { found: true, unscreenable: 'dynamic process substitution fed to shell' }
      }
      if (r.word.value === '/dev/null' || /^nul$/i.test(r.word.value)) return { found: true, code: '' }
      return { found: true, unscreenable: 'redirected script input cannot be screened' }
    }
  }
  if (pipeIndex > 0) {
    const piped = staticStdout(pipe, pipeIndex - 1, scope)
    return piped !== null ? { found: true, code: piped } : { found: true, unscreenable: 'dynamic program piped to shell' }
  }
  if (scope.stdin) return { found: true, ...scope.stdin }
  return { found: false }
}

function pipedText(pipe: Pipeline, pipeIndex: number, scope: Scope): string | null {
  if (pipeIndex > 0) return staticStdout(pipe, pipeIndex - 1, scope)
  return scope.stdin?.code ?? null
}

function psPlainExpression(raw: string): boolean {
  let left = raw.trim()
  while (left) {
    const m = /^(?:\s+|[-+*\/%,()]|\d+(?:\.\d+)?|'[^'\u2018-\u201b]*'|"[^"`$\u201c-\u201e]*"|\[math\]::[a-z]\w*|\$[a-z_]\w*(?![\w:])|\.([a-z_]\w*)(\()?|\[(?:-?\d+|\$[a-z_]\w*)\])/i.exec(left)
    if (!m || (m[2] && !psSafeMethod(m[1]!))) return false
    left = left.slice(m[0].length)
  }
  return !/\$(?:executioncontext|host|pscmdlet|myinvocation|this)\b/i.test(raw)
}

function psSafeMethod(name: string): boolean {
  return /^(?:substring|contains|replace|split|trim|trimstart|trimend|startswith|endswith|indexof|lastindexof|padleft|padright|toupper|tolower|toupperinvariant|tolowerinvariant|add(?:days|hours|minutes|seconds|milliseconds|months|years|ticks))$/i.test(name)
}

function psSafeCall(chain: PsChain, idx: number, stage: Stage, scope: Scope): boolean {
  const step = chain.steps[idx]!
  const text = scope.budget.text?.replace(/[`'"]/g, '')
  if (!text || scope.budget.handedOn || !text.includes(stage.source.replace(/[`'"]/g, '')) ||
    /\b(?:class|enum|using|add-member|add-type|update-typedata|new-module|import-module|ipmo|typeaccelerators|scriptmethod|new-object)\b/i.test(text)) return false
  const head = stage.words[0]
  if (stage.callOp || stage.dotSource || (!head && chain.receiverKind !== 'group')) return false
  if (head && !head.quoted &&!/^(?:[$[\d(\u0000]|(?:return|write-output|write-host)$)/i.test(head.value)) return false
  if (step.name === undefined || !step.args?.every((a) => psPlainExpression(a.raw))) return false
  const typed = chain.receiverKind === 'type'
  if (typed) {
    const type = chain.receiver.toLowerCase().replace(/^system\./, '')
    if (!/^(?:math|string|datetime)$/.test(type) || chain.steps[0]!.op !== '::') return false
    if (idx === 0) {
      return type === 'math' || (type === 'string' ? /^(?:format|join|concat|compare|equals|isnullorempty|isnullorwhitespace)$/i
        : /^(?:parse|parseexact|fromfiletime|fromfiletimeutc|frombinary|daysinmonth|isleapyear|specifykind|compare)$/i).test(step.name)
    }
  } else if (chain.receiverKind === 'var') {
    if (PS_ENGINE_VARS.has(chain.receiver) && !/^(?:_|psitem)$/.test(chain.receiver)) return false
  } else if (chain.receiverKind === 'group') {
    const raw = (chain.receiverRaw ?? '').trim()
    if (!/^get-date$/i.test(raw) && !psPlainExpression(raw)) return false
  } else return false
  if (step.op !== '.' || !psSafeMethod(step.name)) return false
  if (chain.steps.slice(typed ? 1 : 0, idx).some((s) => s.op === '::' || (s.op === '.' && (s.name === undefined || (s.args !== undefined && !psSafeMethod(s.name)))))) return false
  if (/^replace$/i.test(step.name) && /\b(?:fileinfo|get-item|gi|get-childitem|gci|dir|ls)\b/i.test(text)) {
    const before = chain.steps[idx - 1]
    return !!before?.name && (before.args !== undefined || /^(?:name|basename|fullname|extension|directoryname|commandline|line|path|message)$/i.test(before.name))
  }
  return true
}

function psHandsOn(stage: Stage): boolean {
  if (stage.shell !== 'powershell') return false
  if (stage.callOp || stage.dotSource) return true
  const head = stage.words[0]
  return !!head && !head.quoted && !/^[$[\d(\u0000]/.test(head.value) &&
    !/^(?:if|elseif|else|while|until|do|for|foreach|switch|return|try|catch|finally|echo|write|%|\?|where|select|sort|measure|(?:foreach|where|select|sort|measure|group)-object|write-(?:output|host))$/i.test(head.value)
}

function screenPsChain(
  chain: PsChain,
  stage: Stage,
  scope: Scope,
  attach: (script: Script) => void,
  attachStage: (words: ShellWord[], targetShell: Shell) => void,
  evaluate: (code: string, mode: Shell) => void,
  fail: (reason: string) => void,
): void {
  const varEntry = chain.receiverKind === 'var' ? scope.vars.get(chain.receiver) : undefined
  let isEngineOrDotNet =
    chain.receiverKind === 'type' ? true
      : chain.receiverKind === 'string' ? false
        : chain.receiverKind === 'scriptblock' ? true
          : chain.receiverKind === 'group' ? (chain.receiverScript ? evalPsScript(chain.receiverScript, scope) === null : true)
            : PS_ENGINE_VARS.has(chain.receiver) || !(varEntry?.value !== undefined && !varEntry.psObj)
  let isReflection =
    (chain.receiverKind === 'type' && PS_REFLECTION_TYPES.test(chain.receiver)) ||
    (chain.receiverKind === 'var' && varEntry?.reflection === true) ||
    (chain.receiverKind === 'group' && /(?:^|\s)-as\s+\[(?:system\.)?type\]|\[(?:system\.)?type\]/i.test(chain.receiverRaw ?? ''))
  let scriptblockRaw = chain.receiverKind === 'scriptblock' ? chain.receiverRaw : varEntry?.raw
  let cmdWords = varEntry?.cmdWords ? [...varEntry.cmdWords] : []
  let prevStepName = ''

  for (let idx = 0; idx < chain.steps.length; idx++) {
    const step = chain.steps[idx]!
    if (step.op === '[]') {
      if (prevStepName === 'methods' || prevStepName === 'psobject') isReflection = true
      continue
    }
    if (step.op === '::') isEngineOrDotNet = true

    let stepName: string | undefined
    if (step.name !== undefined) {
      stepName = step.name.toLowerCase()
    } else if (step.nameVar !== undefined) {
      const entry = scope.vars.get(normPsVar(step.nameVar))
      if (entry?.value !== undefined && !entry.psObj) stepName = entry.value.toLowerCase()
      else if (isEngineOrDotNet) { fail('dynamic PowerShell member name'); return }
    } else if (step.nameExpr !== undefined) {
      const val = evalPsScript(step.nameExpr, scope)
      if (val !== null) stepName = val.toLowerCase()
      else if (isEngineOrDotNet) { fail('dynamic PowerShell member name'); return }
    }

    if (stepName !== undefined && PS_REFLECTION_MEMBERS.has(stepName)) {
      isEngineOrDotNet = true
      isReflection = true
    }

    if (step.args === undefined) {
      prevStepName = stepName ?? ''
      continue
    }

    if (!isEngineOrDotNet) {
      prevStepName = stepName ?? ''
      continue
    }

    if (stepName !== undefined && PS_REFLECTION_EXEC.has(stepName)) {
      fail('PowerShell reflection/compilation call: ' + stepName)
      return
    }
    if (isReflection && (step.op === '::' || /^invoke(?:returnasis|withcontext)?$|^create$/i.test(stepName ?? ''))) {
      fail('PowerShell reflection invocation')
      return
    }

    const textValues: string[] = []
    const literalTokens: string[] = []
    const sbRaws: string[] = []
    const argTexts: (string | undefined)[] = []
    let hasDynamic = false
    for (const arg of step.args) {
      const cls = classifyPsArg(arg, scope)
      argTexts.push(cls.kind === 'text' ? cls.value : undefined)
      if (cls.kind === 'text') {
        textValues.push(cls.value)
        literalTokens.push(cls.value)
      } else if (cls.kind === 'non-text') {
        if (cls.numText !== undefined) literalTokens.push(cls.numText)
      } else if (cls.kind === 'scriptblock') {
        sbRaws.push(cls.raw)
      } else {
        hasDynamic = true
      }
    }
    if (textValues.length) step.resolvedArgs = textValues

    if (idx === 0 && chain.receiverKind === 'group' && chain.receiverScript && /^invoke(?:returnasis)?$/i.test(stepName ?? '')) {
      const resolved = resolveHeadCommand({ script: chain.receiverScript, kind: 'group', raw: chain.receiverRaw }, scope)
      if (resolved.cmd) {
        if (hasDynamic) { fail('dynamic arguments to Invoke'); return }
        attachStage([shellWord(resolved.cmd), ...literalTokens.map(shellWord)], 'powershell')
        prevStepName = stepName ?? ''
        continue
      }
      if (resolved.raw !== undefined) {
        if (hasDynamic) { fail('dynamic arguments to Invoke'); return }
        if (literalTokens.length > 0) evaluate(substituteFnArgs(resolved.raw, 'powershell', literalTokens), 'powershell')
        else evaluate(resolved.raw, 'powershell')
        prevStepName = stepName ?? ''
        continue
      }
    }

    if (scriptblockRaw !== undefined && /^invoke(?:returnasis|withcontext)?$/i.test(stepName ?? '')) {
      if (hasDynamic) { fail('dynamic arguments to scriptblock Invoke'); return }
      if (literalTokens.length > 0 || chain.receiverKind !== 'scriptblock') {
        evaluate(substituteFnArgs(scriptblockRaw, 'powershell', literalTokens), 'powershell')
      }
      prevStepName = stepName ?? ''
      continue
    }

    if (stepName === 'addcommand' || (stepName === 'add' && prevStepName === 'commands')) {
      if (hasDynamic || textValues.length === 0) { fail('dynamic PowerShell AddCommand'); return }
      cmdWords.push(textValues[0]!)
      attachStage(cmdWords.map(shellWord), 'powershell')
    } else if (stepName === 'addargument') {
      if (hasDynamic || literalTokens.length === 0) { fail('dynamic PowerShell AddArgument'); return }
      cmdWords.push(literalTokens[0]!)
      attachStage(cmdWords.map(shellWord), 'powershell')
    } else if (stepName === 'addparameter') {
      if (hasDynamic || textValues.length === 0) { fail('dynamic PowerShell AddParameter'); return }
      cmdWords.push('-' + textValues[0]!.replace(/^-/, ''))
      if (literalTokens.length > 1) cmdWords.push(literalTokens[1]!)
      attachStage(cmdWords.map(shellWord), 'powershell')
    } else if (stepName === 'addparameters') {
      fail('dynamic PowerShell AddParameters')
      return
    } else if (stepName === 'addstatement') {
      if (cmdWords.length > 0) attachStage(cmdWords.map(shellWord), 'powershell')
      cmdWords = []
    } else if (stepName === 'getcommand' || stepName === 'getcmdlet') {
      if (hasDynamic) { fail('dynamic PowerShell GetCommand'); return }
      if (textValues.length > 0) cmdWords = [textValues[0]!]
    } else if (stepName === 'setcurrentdirectory' && chain.receiverKind === 'type' && /^(?:system\.)?io\.directory$/i.test(chain.receiver)) {
      if (hasDynamic || textValues.length === 0) scope.dir = { path: '', unknown: true }
      else scope.dir = resolveDir(scope.dir, shellWord(textValues[0]!), false, 'powershell', new Map(), scope, false)
    } else if (stepName === 'setenvironmentvariable' && chain.receiverKind === 'type' && /^(?:system\.)?environment$/i.test(chain.receiver)) {
      const name = argTexts[0]
      if (name === undefined) { fail('dynamic SetEnvironmentVariable name'); return }
      const val = argTexts[1]
      scope.vars.set('env:' + name.toLowerCase(), val !== undefined ? { value: val } : { dynamic: true })
    } else {
      if (hasDynamic && !psSafeCall(chain, idx, stage, scope)) {
        fail('dynamic argument to PowerShell method ' + (stepName ?? 'call'))
        return
      }
      if (cmdWords.length > 0 && /^invoke(?:returnasis|withcontext)?$|^begininvoke$/i.test(stepName ?? '')) {
        attachStage([...cmdWords, ...literalTokens].map(shellWord), 'powershell')
      }
      for (const sbRaw of sbRaws) {
        if (literalTokens.length > 0) evaluate(substituteFnArgs(sbRaw, 'powershell', literalTokens), 'powershell')
      }
      for (const txt of textValues) {
        if (stage.cwdUnknown && isUnknownCwdSecretPath(txt)) {
          fail('relative path in PowerShell method after unknown working directory: ' + txt)
          return
        }
        evaluate(txt, 'powershell')
        if (txt.includes('$(')) attach(psInterpolateStage(txt))
      }
      if (textValues.length >= 2) {
        evaluate(textValues.join(' '), 'powershell')
      }
      if ((stepName === 'create' || stepName === 'newscriptblock') && textValues.length === 1) {
        scriptblockRaw = textValues[0]
      }
    }

    prevStepName = stepName ?? ''
  }

  if (stage.callOp && cmdWords.length > 0 && stage.words.length > 1) {
    attachStage([...cmdWords.map(shellWord), ...stage.words.slice(1)], 'powershell')
  }
  if (cmdWords.length > 0) {
    if (chain.receiverKind === 'var') {
      const prev = scope.vars.get(chain.receiver) ?? { dynamic: true, psObj: true }
      scope.vars.set(chain.receiver, { ...prev, cmdWords })
    }
    if (stage.assign) {
      const prev = scope.vars.get(stage.assign) ?? { dynamic: true, psObj: true }
      scope.vars.set(stage.assign, { ...prev, cmdWords })
    }
  }
}

function taintScopeCwd(scope: Scope): void {
  scope.dir = { path: '', unknown: true }
  scope.oldDir = { path: '', unknown: true }
  scope.dirStack = []
  scope.psDirStacks.clear()
}

function resolveBashPattern(pattern: string, subs: Script[] | undefined, scope: Scope): string {
  const subList = subs ?? []
  const subState = { idx: 0 }
  let out = ''
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!
    if (c === '\u0000') {
      const sub = subList[subState.idx++]
      const val = sub ? staticScriptStdout(sub, scope) : null
      out += val !== null ? literal(val.replace(/\r?\n+$/, '')) : '\u0000'
      continue
    }
    if (c === '\\' && i + 1 < pattern.length) {
      out += c + pattern[++i]!
      continue
    }
    if (c === '$' && pattern.startsWith('\\{', i + 1)) {
      let j = i + 3
      let depth = 1
      let rawInner = ''
      while (j < pattern.length && depth > 0) {
        if (pattern[j] === '\\' && j + 1 < pattern.length) {
          const nxt = pattern[j + 1]!
          if (nxt === '{') { depth++; rawInner += '{'; j += 2; continue }
          if (nxt === '}') {
            depth--
            if (depth === 0) { j += 2; break }
            rawInner += '}'
            j += 2
            continue
          }
          rawInner += nxt
          j += 2
          continue
        }
        rawInner += pattern[j++]!
      }
      if (depth === 0) {
        const res = evalBashParamOp(rawInner, subList, subState, scope, 0)
        out += literal(res.value)
        i = j - 1
        continue
      }
    }
    if (c === '$') {
      const bm = /^([A-Za-z_]\w*)/.exec(pattern.slice(i + 1))
      if (bm) {
        const entry = scope.vars.get(bm[1]!)
        if (entry?.value !== undefined) out += literal(entry.value)
        else out += '$' + bm[1]!
        i += bm[1]!.length
        continue
      }
    }
    out += c
  }
  return out
}

function sedScriptEffects(text: string): { reads: string[]; writes: string[]; execs: string[]; execInput: boolean } | null {
  const out = { reads: [] as string[], writes: [] as string[], execs: [] as string[], execInput: false }
  let i = 0
  const n = text.length
  const restOfLine = () => {
    const end = text.indexOf('\n', i)
    const v = text.slice(i, end < 0 ? n : end)
    i = end < 0 ? n : end + 1
    return v
  }
  const skipBlank = () => { while (i < n && (text[i] === ' ' || text[i] === '\t')) i++ }
  const delimited = (d: string): boolean => {
    while (i < n && text[i] !== d) {
      if (text[i] === '\\') i++
      i++
    }
    if (i >= n) return false
    i++
    return true
  }
  const address = (): boolean => {
    if (/[0-9]/.test(text[i] ?? '')) {
      while (/[0-9~]/.test(text[i] ?? '')) i++
    } else if (text[i] === '$') {
      i++
    } else if (text[i] === '/' || text[i] === '\\') {
      const d = text[i] === '\\' ? text[++i] ?? '' : '/'
      i++
      if (!d || !delimited(d)) return false
      while (/[IM]/.test(text[i] ?? '')) i++
    } else if (text[i] === '+' || text[i] === '~') {
      i++
      while (/[0-9]/.test(text[i] ?? '')) i++
    }
    return true
  }
  while (i < n) {
    const c0 = text[i]!
    if (/[\s;}]/.test(c0)) { i++; continue }
    if (!address()) return null
    skipBlank()
    if (text[i] === ',') {
      i++
      skipBlank()
      if (!address()) return null
    }
    skipBlank()
    while (text[i] === '!') { i++; skipBlank() }
    const c = text[i++]
    if (c === undefined) break
    if (c === '{' || c === '}' || c === ';' || c === '\n') continue
    if (c === '#') { restOfLine(); continue }
    if (c === ':') { while (i < n && !/[\n;]/.test(text[i]!)) i++; continue }
    if ('btTv'.includes(c)) { while (i < n && !/[\n;}]/.test(text[i]!)) i++; continue }
    if ('aic'.includes(c)) {
      let line = restOfLine()
      while (/\\$/.test(line) && i < n) line = restOfLine()
      continue
    }
    if ('rRwW'.includes(c)) {
      skipBlank()
      const f = restOfLine()
      if (c === 'r' || c === 'R') out.reads.push(f)
      else out.writes.push(f)
      continue
    }
    if (c === 'e') {
      skipBlank()
      const cmd = restOfLine()
      if (cmd.trim()) out.execs.push(cmd)
      else out.execInput = true
      continue
    }
    if (c === 's' || c === 'y') {
      const d = text[i++]
      if (!d || d === '\n' || d === '\\') return null
      if (!delimited(d) || !delimited(d)) return null
      if (c === 'y') continue
      while (i < n && /[gpiImMe0-9w]/.test(text[i]!)) {
        const f = text[i++]!
        if (f === 'e') out.execInput = true
        if (f === 'w') {
          skipBlank()
          out.writes.push(restOfLine())
          break
        }
      }
      continue
    }
    if ('lLqQ'.includes(c)) { skipBlank(); while (/[0-9]/.test(text[i] ?? '')) i++; continue }
    if ('=dDgGhHnNpPxzF'.includes(c)) continue
    return null
  }
  return out
}

function screenSedStage(
  effWords: ShellWord[],
  unresolvedIndices: Set<number>,
  stage: Stage,
  pipe: Pipeline,
  pipeIndex: number,
  scope: Scope,
  attachStage: (words: ShellWord[], targetShell: Shell) => void,
  evaluate: (code: string, mode: Shell) => void,
  fail: (reason: string) => void,
): void {
  const scripts: string[] = []
  const scriptAt = (idx: number, value: string) => {
    if (unresolvedIndices.has(idx)) fail('unresolved sed script')
    else scripts.push(value)
  }
  const scriptFile = (idx: number, f: string) => {
    if (unresolvedIndices.has(idx)) { fail('unresolved sed script file'); return }
    if (f === '-' || f === '/dev/stdin') {
      const inp = stdinCodeOf(stage, pipe, pipeIndex, scope)
      if (inp.unscreenable) fail(inp.unscreenable)
      else if (inp.code !== undefined) scripts.push(inp.code)
      return
    }
    const written = lookupWrittenFile(f, stage.cwd, scope)
    if (written?.dynamic) fail('dynamically written sed script: ' + f)
    else if (written) scripts.push(written.content ?? '')
  }
  let explicit = false
  let sandbox = false
  let options = true
  let firstPos = -1
  for (let i = 1; i < effWords.length; i++) {
    const a = effWords[i]!.value
    if (options && a === '--') { options = false; continue }
    if (!options || a === '-' || !a.startsWith('-')) { if (firstPos < 0) firstPos = i; continue }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=')
      const opt = eq < 0 ? a : a.slice(0, eq)
      if (opt === '--sandbox') sandbox = true
      if (opt === '--expression' || opt === '--file') {
        explicit = true
        const idx = eq < 0 ? i + 1 : i
        const val = eq < 0 ? effWords[++i]?.value ?? '' : a.slice(eq + 1)
        if (opt === '--expression') scriptAt(idx, val)
        else scriptFile(idx, val)
      } else if (eq < 0 && opt === '--line-length') i++
      continue
    }
    for (let j = 1; j < a.length; j++) {
      const fl = a[j]!
      if (fl === 'i') break
      if (fl !== 'e' && fl !== 'f' && fl !== 'l') continue
      const attached = j < a.length - 1
      const idx = attached ? i : i + 1
      const val = attached ? a.slice(j + 1) : effWords[++i]?.value ?? ''
      if (fl === 'e') { explicit = true; scriptAt(idx, val) }
      else if (fl === 'f') { explicit = true; scriptFile(idx, val) }
      break
    }
  }
  if (!explicit && firstPos > 0) scriptAt(firstPos, effWords[firstPos]!.value)
  if (sandbox) return
  for (const text of scripts) {
    const eff = sedScriptEffects(text)
    if (!eff) { fail('unparseable sed script'); continue }
    for (const f of eff.reads) if (f && f !== '/dev/stdin') attachStage([shellWord('cat'), shellWord(f)], 'bash')
    for (const f of eff.writes) {
      if (f && !/^\/dev\/(?:stdout|stderr)$/.test(f)) scope.files.set(fileKey(f, stage.cwd), { dynamic: true })
    }
    for (const cmd of eff.execs) evaluate(cmd, 'bash')
    if (eff.execInput) fail('sed executes its input as a command')
  }
}

function calls(stage: Stage, pipe: Pipeline, pipeIndex: number, depth: number, scope: Scope, root: Script): void {
  const fail = (reason: string) => { if (!root.unscreenable) root.unscreenable = reason }
  pastDeadline(scope.budget.until)
  if (++scope.budget.steps > 4096) { fail('normalization complexity limit exceeded'); return }
  const shell = stage.shell
  const preNormalized = new Set<Script>()
  const screenOnly = new Map<Script, Scope>()
  const psChild = new Set<Script>()
  let taintChildCwd = false
  const attach = (script: Script, posixDialect?: 'bash' | 'zsh') => {
    if (script.unscreenable) fail(script.unscreenable)
    stage.groups.push({ script, kind: 'call', ...(posixDialect ? { posixDialect } : {}) })
  }
  const attachStage = (words: ShellWord[], targetShell: Shell, cwdOverride?: string, redirects: Stage['redirects'] = []) => {
    const useOverride = cwdOverride !== undefined && cwdOverride !== stage.cwd
    const effCwd = cwdOverride ?? stage.cwd
    attach({
      pipes: [[{
        shell: targetShell,
        source: stage.source,
        words,
        redirects,
        groups: [],
        ...(effCwd ? { cwd: effCwd } : {}),
        ...(!useOverride && stage.cwdPattern ? { cwdPattern: stage.cwdPattern } : {}),
        ...(!useOverride && stage.cwdCandidates?.length ? { cwdCandidates: [...stage.cwdCandidates] } : {}),
        ...(!useOverride && stage.cwdUnknown ? { cwdUnknown: true } : {}),
      }]],
      comments: [],
    })
  }
  const evaluate = (code: string, mode: Shell, posixDialect?: 'bash' | 'zsh') => attach(parseShell(code, mode), posixDialect)
  const callerStdin = (): Scope['stdin'] => {
    const inp = stdinCodeOf(stage, pipe, pipeIndex, scope)
    if (!inp.found) return undefined
    return inp.unscreenable !== undefined ? { unscreenable: inp.unscreenable } : { code: inp.code ?? '' }
  }

  unwrap(stage)
  const stageEnv = buildStageEnv(stage, scope)
  const oldDirOverride = stageOldDirOverride(stage, scope)
  if (stage.cwd) {
    const unresCwd = /\$|\u0000/.test(stage.cwd)
    const dir = resolveDir(scope.dir, shellWord(stage.cwd), unresCwd, shell, stageEnv, scope, false, oldDirOverride)
    applyDirToStage(stage, dir)
  } else {
    applyDirToStage(stage, scope.dir)
  }

  recordDefinitions(stage, scope, attach, fail)

  if (shell === 'bash' && stage.words.length > 0 && stage.words.every((sw) => assignment(sw.value))) {
    for (const group of stage.groups) {
      normalize(group.script, depth + 1, group.subshell ? cloneSubshellScope(scope) : scope)
      if (group.script.unscreenable) fail(group.script.unscreenable)
    }
    return
  }

  if (shell === 'powershell' && stage.psChains?.length) {
    for (const chain of stage.psChains) {
      screenPsChain(chain, stage, scope, attach, attachStage, evaluate, fail)
    }
  }

  const headGroup = stage.groups.find((g) => g.head)
  const isValue = !stage.callOp && !stage.dotSource && !!stage.words[0] && !stage.words[0].quoted && PS_OPERATOR.test(stage.words[0].value)
  if (shell === 'powershell' && headGroup && !isValue && (stage.callOp || stage.words.length > 0)) {
    const extraWords = stage.words
    const resolved = resolveHeadCommand(headGroup, scope)
    if (resolved.dynamic) {
      fail('dynamic PowerShell invocation')
    } else if (resolved.raw !== undefined) {
      if (extraWords.length > 0) {
        evaluate(substituteFnArgs(resolved.raw, 'powershell', extraWords.map((x) => x.value)), 'powershell')
      } else if (headGroup.kind !== 'scriptblock') {
        evaluate(resolved.raw, 'powershell')
      }
      if (!stage.dotSource && (extraWords.length > 0 || headGroup.kind !== 'scriptblock')) psChild.add(stage.groups.at(-1)!.script)
    } else if (resolved.cmd) {
      attachStage([shellWord(resolved.cmd), ...extraWords], 'powershell')
    }
    if (!stage.dotSource && headGroup.kind === 'scriptblock') psChild.add(headGroup.script)
  }

  let redirChanged = false
  const resolvedRedirects: Stage['redirects'] = stage.redirects.map((r) => {
    if (!r.word) return r
    const sw = r.word
    if (shell === 'bash' && (sw.hasExpansion || sw.value.includes('\u0000'))) {
      const res = resolveBashText(sw.value, sw.subs, scope)
      if (res.dynamic && (r.operator === '<' || r.operator === '<>') && !sw.procSub) {
        fail('unresolved expansion in input redirection')
      }
      if (res.value !== sw.value) {
        redirChanged = true
        return { ...r, word: { value: res.value, pattern: literal(res.value), quoted: true } }
      }
    } else if (shell === 'powershell' && (sw.exprGroup || sw.exprChain || sw.hasExpansion || sw.value.includes('\u0000'))) {
      const val = evalPsWord(sw, scope)
      if (val !== null) {
        if (val !== sw.value) {
          redirChanged = true
          return { ...r, word: { value: val, pattern: literal(val), quoted: true } }
        }
      } else if (r.operator === '<' || r.operator === '<>') {
        fail('unresolved expansion in input redirection')
      }
    }
    return r
  })
  if (redirChanged) stage.redirects = resolvedRedirects

  let wordsChanged = false
  let headDynamic = false
  const resolvedWords: ShellWord[] = []
  const unresolvedIndices = new Set<number>()
  if (!stage.assign) {
    for (let idx = 0; idx < stage.words.length; idx++) {
      const sw = stage.words[idx]!
      if (shell === 'bash' && !sw.procSub && (sw.hasExpansion || sw.value.includes('\u0000'))) {
        const arrAtM = /^\$\{([A-Za-z_]\w*)\[@\]\}$/.exec(sw.value)
        if (arrAtM && scope.arrays.has(arrAtM[1]!)) {
          wordsChanged = true
          for (const item of scope.arrays.get(arrAtM[1]!)!) {
            resolvedWords.push({ value: item, pattern: literal(item), quoted: sw.quoted })
          }
          continue
        }
        const globVar = /^\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\})$/.exec(sw.quoted && !sw.unquotedExpansion ? sw.value : '')
        const glob = globVar ? scope.vars.get(globVar[1] ?? globVar[2]!)?.glob : undefined
        if (glob !== undefined) {
          wordsChanged = true
          resolvedWords.push({ value: glob.replace(/\\(.)/g, '$1'), pattern: glob, quoted: false })
          continue
        }
        const res = resolveBashText(sw.value, sw.subs, scope)
        if (res.value !== sw.value) {
          wordsChanged = true
          if (sw.unquotedExpansion) {
            const pieces = splitBashWords(res.value, scope)
            if (pieces.length === 0) {
              if (res.dynamic && idx === 0) headDynamic = true
            } else {
              for (const p of pieces) {
                const pos = resolvedWords.length
                resolvedWords.push(shellWord(p))
                if (res.dynamic) {
                  unresolvedIndices.add(pos)
                  if (idx === 0) headDynamic = true
                }
              }
            }
          } else {
            const pos = resolvedWords.length
            const pat = hasActiveGlob(sw.pattern) ? resolveBashPattern(sw.pattern, sw.subs, scope) : literal(res.value)
            resolvedWords.push({ value: res.value, pattern: pat, quoted: true })
            if (res.dynamic) {
              unresolvedIndices.add(pos)
              if (idx === 0) headDynamic = true
            }
          }
        } else {
          const pos = resolvedWords.length
          resolvedWords.push(sw)
          if (res.dynamic) {
            unresolvedIndices.add(pos)
            if (idx === 0) headDynamic = true
          }
        }
      } else if (shell === 'powershell' && (sw.exprGroup || sw.exprChain || sw.hasExpansion || sw.value.includes('\u0000'))) {
        const val = evalPsWord(sw, scope)
        const known = val === null ? psKnownDirWord(sw, scope) : null
        if (val !== null) {
          if (val !== sw.value || sw.exprGroup || sw.exprChain) wordsChanged = true
          resolvedWords.push({ value: val, pattern: literal(val), quoted: true })
        } else if (known !== null) {
          wordsChanged = true
          resolvedWords.push(shellWord(known))
        } else {
          const pos = resolvedWords.length
          resolvedWords.push(sw)
          unresolvedIndices.add(pos)
          if (idx === 0 && stage.callOp) headDynamic = true
        }
      } else if (shell === 'cmd' && /%[^%\s]+%/.test(sw.value)) {
        let dyn = false
        const rep = sw.value.replace(/%([^%\s]+)%/g, (full, vn: string) => {
          const e = scope.vars.get(vn.toLowerCase())
          if (e?.value !== undefined) return e.value
          dyn = true
          return full
        })
        const pos = resolvedWords.length
        if (rep !== sw.value) {
          wordsChanged = true
          resolvedWords.push(shellWord(rep))
        } else resolvedWords.push(sw)
        if (dyn) {
          unresolvedIndices.add(pos)
          if (idx === 0) headDynamic = true
        }
      } else {
        resolvedWords.push(sw)
      }
    }
  } else {
    resolvedWords.push(...stage.words)
  }

  if (shell === 'powershell' && /^get-(?:item|childitem)$/.test(psProgram(stage.words[0]?.value ?? ''))) {
    const unset = (v: string) => /^\$(?!_$|args$)[\w:]+$/i.test(v) && !scope.vars.has(normPsVar(v)) &&
      !/\b(?:function|filter|param)\b/i.test(scope.budget.text ?? '') && !new RegExp('\\' + v + '\\s+in\\b', 'i').test(scope.budget.text ?? '')
    stage.asked = stage.words.slice(1).map((sw) => evalPsWord(sw, scope) ?? (psKnownDirWord(sw, scope) ?? (unset(sw.value) ? '\u0000' : sw.value)))
  }
  const effWords = wordsChanged ? resolvedWords : stage.words
  const w = effWords.map((x) => x.value)
  const rawHead = w[0] ?? ''
  const program = shell === 'powershell' ? psProgram(rawHead) : shellBase(rawHead)
  const args = w.slice(1)

  if (wordsChanged && effWords.length > 0) {
    attachStage(effWords, shell, stage.cwd, stage.redirects)
    screenOnly.set(stage.groups.at(-1)!.script, cloneSubshellScope(scope))
  }

  if (shell === 'powershell' && /^\$(?:[A-Za-z_][\w:]*|\{[A-Za-z_][\w:]*\})$/.test(stage.words[0]?.value ?? '')) {
    const key = normPsVar(stage.words[0]!.value)
    const entry = scope.vars.get(key)
    if (entry?.raw !== undefined) {
      evaluate(substituteFnArgs(entry.raw, 'powershell', args), 'powershell')
      headDynamic = false
    } else if (entry?.cmdWords?.length) {
      attachStage([...entry.cmdWords.map(shellWord), ...effWords.slice(1)], 'powershell')
      headDynamic = false
    } else if (entry?.value !== undefined) {
      attachStage([shellWord(entry.value), ...effWords.slice(1)], 'powershell')
      headDynamic = false
    } else if (entry?.dynamic || stage.callOp) {
      fail('dynamic command variable')
    }
  }

  if (headDynamic) fail('unresolved expansion in command position')
  if (hasUnresolvedReaderArg(shell, program, effWords, unresolvedIndices) || (shell === 'cmd' && /^(?:type|more)$/.test(program) && args.some((a) => /\$[\w{(]|\u0000/.test(a)))) {
    fail('unresolved expansion in screened reader: ' + program)
  }
  if (program === 'git') {
    const gitFail = hasUnresolvedGitArg(effWords, unresolvedIndices)
    if (gitFail) fail(gitFail)
  }

  if (program === 'tar') {
    for (let i = 1; i < effWords.length; i++) {
      const a = effWords[i]!.value
      if ((a === '-C' || a === '--directory') && effWords[i + 1]) {
        const dir = resolveDir(scope.dir, effWords[i + 1]!, unresolvedIndices.has(i + 1), shell, stageEnv, scope, false, oldDirOverride)
        applyDirToStage(stage, dir)
      } else if (a.startsWith('--directory=')) {
        const val = a.slice(12)
        const dir = resolveDir(scope.dir, shellWord(val), unresolvedIndices.has(i), shell, stageEnv, scope, false, oldDirOverride)
        applyDirToStage(stage, dir)
      }
    }
  }

  const isPs = shell === 'powershell'
  for (const r of stage.redirects) {
    if ((r.operator !== '<' && r.operator !== '<>') || !r.word || r.word.procSub) continue
    const rw = r.word
    if (shell === 'bash' && !rw.quoted) {
      const t = resolveTildePath(rw.value, false, 'bash', stageEnv, scope, oldDirOverride)
      if (t) {
        if (t.unknown) fail('unresolved tilde path in input redirection: ' + rw.value)
        else {
          if (t.path && t.path !== rw.value) attachStage([shellWord('cat'), shellWord(t.path)], 'bash')
          for (const tc of t.candidates ?? []) attachStage([shellWord('cat'), shellWord(tc)], 'bash')
        }
        continue
      }
    }
    if (stage.cwdUnknown && isUnknownCwdSecretWord(rw, isPs)) {
      fail('relative input redirection after unknown working directory: ' + rw.value)
    }
  }
  if (isScreenedReader(shell, program)) {
    const fileOps = readerFileOperands(shell, program, effWords)
    for (const op of fileOps) {
      if (shell === 'bash' && !op.quoted) {
        const t = resolveTildePath(op.value, false, 'bash', stageEnv, scope, oldDirOverride)
        if (t) {
          if (t.unknown) fail('unresolved tilde path in ' + program + ': ' + op.value)
          else {
            if (t.path && t.path !== op.value) attachStage([shellWord('cat'), shellWord(t.path)], 'bash')
            for (const tc of t.candidates ?? []) attachStage([shellWord('cat'), shellWord(tc)], 'bash')
          }
          continue
        }
      }
      if (stage.cwdUnknown && isUnknownCwdSecretWord(op, isPs)) {
        fail('relative path in ' + program + ' after unknown working directory: ' + op.value)
      }
    }
  } else if (stage.cwdUnknown && program && program !== 'ssh' && !isMetadataOnly(stage, program, effWords.slice(1))) {
    for (const cand of candidatePaths(effWords.slice(1), shell)) {
      if (isUnknownCwdSecretWord(cand, isPs)) {
        fail('relative path in ' + program + ' after unknown working directory: ' + cand.value)
        break
      }
    }
  }

  updateCwd(program, effWords, unresolvedIndices, stage, pipe, stageEnv, scope, oldDirOverride)
  pastDeadline(scope.budget.until)
  if (scope.budget.steps > 4096) { fail('normalization complexity limit exceeded'); return }
  recordFileWrites(stage, program, effWords, unresolvedIndices, pipe, pipeIndex, stageEnv, scope)

  screenImplicitStartups(program, args, stage, stageEnv, scope, attachStage, evaluate, fail, () => { taintChildCwd = true })

  let executedWritten = false
  if (rawHead && !stage.assign) {
    const writtenExec = lookupWrittenFile(rawHead, stage.cwd, scope)
    if (writtenExec) {
      executedWritten = true
      const lowHead = rawHead.toLowerCase()
      if (lowHead.endsWith('.py')) screenWrittenCode('python', writtenExec, 'file: ' + rawHead, stage, scope, attachStage, evaluate, fail)
      else if (/\.(?:js|mjs|cjs)$/.test(lowHead)) screenWrittenCode('node', writtenExec, 'file: ' + rawHead, stage, scope, attachStage, evaluate, fail)
      else if (writtenExec.dynamic) fail('execution of dynamically written file: ' + rawHead)
      else if (lowHead.endsWith('.ps1')) evaluate(writtenExec.content ?? '', 'powershell')
      else if (lowHead.endsWith('.bat') || lowHead.endsWith('.cmd')) evaluate(writtenExec.content ?? '', 'cmd')
      else evaluate(writtenExec.content ?? '', 'bash')
    }
  }

  if (shell === 'powershell' && !stage.assign && !executedWritten && rawHead && !scope.functions.has(rawHead.toLowerCase())) {
    if ((stage.dotSource && !headGroup && !/^(?:set|push|pop)-location$/.test(program)) || rawHead.toLowerCase().endsWith('.ps1')) {
      taintScopeCwd(scope)
    }
  }

  const aliasKey = shell === 'powershell' ? rawHead.toLowerCase() : rawHead
  if (aliasKey && scope.aliases.has(aliasKey) && !scope.expanding.has('a:' + aliasKey)) {
    const target = scope.aliases.get(aliasKey)!
    scope.expanding.add('a:' + aliasKey)
    try {
      const expanded = shell === 'bash'
        ? parseShell(target + (args.length ? ' ' + args.map((a) => JSON.stringify(a)).join(' ') : ''), 'bash')
        : { pipes: [[{ shell: 'powershell' as const, source: stage.source, words: [shellWord(target), ...effWords.slice(1)], redirects: [], groups: [], ...(stage.cwd ? { cwd: stage.cwd } : {}) }]], comments: [] }
      withStdin(scope, callerStdin(), () => normalize(expanded, depth + 1, scope))
      preNormalized.add(expanded)
      attach(expanded)
    } finally {
      scope.expanding.delete('a:' + aliasKey)
    }
  }

  const fnKey = shell === 'powershell' ? rawHead.toLowerCase() : rawHead
  const fnDefNow = fnKey ? scope.functions.get(fnKey) : undefined
  if (fnDefNow && fnDefNow.raw !== undefined && !scope.expanding.has('f:' + fnKey)) {
    const def = fnDefNow
    scope.expanding.add('f:' + fnKey)
    try {
      const expanded = parseShell(substituteFnArgs(def.raw!, def.shell, args), def.shell)
      const stdin = callerStdin()
      if (def.shell === 'powershell') {
        const child = cloneSubshellScope(scope)
        withStdin(child, stdin, () => normalize(expanded, depth + 1, child))
        mergePsChildScope(scope, child, def.raw!)
      } else {
        const locals = bashLocalNames(expanded)
        const beforeVars = new Map(scope.vars)
        const beforeArrays = new Map(scope.arrays)
        withStdin(scope, stdin, () => normalize(expanded, depth + 1, scope))
        restoreBashLocals(scope, beforeVars, beforeArrays, locals)
      }
      preNormalized.add(expanded)
      attach(expanded)
    } finally {
      scope.expanding.delete('f:' + fnKey)
    }
  } else if (fnDefNow?.unscreened) {
    fail('call of function that cannot be inlined: ' + fnKey + ' (' + fnDefNow.unscreened + ')')
  }

  if (program === 'sed') screenSedStage(effWords, unresolvedIndices, stage, pipe, pipeIndex, scope, attachStage, evaluate, fail)
  if (shell === 'bash' && program === 'shopt' && args.includes('lastpipe')) {
    if (args.includes('-s')) scope.lastpipe = true
    else if (args.includes('-u')) scope.lastpipe = false
  }
  if (shell === 'bash' && /^(?:export|declare|typeset)$/.test(program) && args.some((a) => /^-[a-zA-Z]*f/.test(a))) {
    for (const a of args) {
      if (a.startsWith('-')) continue
      const un = scope.functions.get(a)?.unscreened
      if (un) fail('export of function that cannot be inlined: ' + a + ' (' + un + ')')
    }
  }

  const interp = extractInterpreterCode(program, effWords, stage, pipe, pipeIndex, scope)
  if (interp) {
    if (interp.dynamic) fail('dynamic code fed to ' + interp.lang)
    else if (interp.code !== undefined) screenStageCode(interp.lang, interp.code, stage, scope, attachStage, evaluate, fail)
  }

  const shellCall = shellPayload(program, args)
  if (shellCall) {
    if (shellCall.unscreenable) fail(shellCall.unscreenable)
    else if (shellCall.code) evaluate(shellCall.code, shellCall.shell, shellCall.dialect)
    else if (shellCall.shell === 'cmd' && stage.groups.length > 0) {
      for (const g of stage.groups) if (g.kind === 'group' && g.raw) evaluate(g.raw, 'cmd')
    }
  } else if (program === 'eval') {
    let rest = effWords.slice(1)
    if (rest[0]?.value === '--') rest = rest.slice(1)
    let loops = 0
    while (rest[0] && shellBase(rest[0].value) === 'eval') {
      if (++loops > 256) { fail('eval nesting depth limit exceeded'); break }
      rest = rest.slice(1)
      if (rest[0]?.value === '--') rest = rest.slice(1)
    }
    if (!root.unscreenable && rest.length) {
      if (unresolvedIndices.size > 0) {
        fail('dynamic expansion in eval')
      } else {
        evaluate(rest.map((x) => x.value).join(' '), shell)
      }
    }
  } else if (program === 'invoke-expression') {
    const a0 = normPsDash(args[0] ?? '')
    const at = a0 === '--' || /^-c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?$/i.test(a0) ? 1 : 0
    const rest = effWords.slice(1 + at)
    if (rest.length > 0) {
      const hasUnres = rest.some((_, idx) => unresolvedIndices.has(1 + at + idx))
      if (hasUnres) fail('dynamic expression in Invoke-Expression')
      else evaluate(rest.map((x) => x.value).join(' '), 'powershell')
    } else if (stage.groups.some((g) => g.kind === 'group')) {
      const g = stage.groups.find((x) => x.kind === 'group')!
      const val = g.script.pipes[0]?.[0] ? evalPsExpr(g.script.pipes[0]![0]!, scope) : null
      if (val !== null) evaluate(val, 'powershell')
      else fail('dynamic expression in Invoke-Expression')
    } else if (pipeIndex > 0 || scope.stdin) {
      const piped = pipedText(pipe, pipeIndex, scope)
      if (piped !== null) evaluate(piped, 'powershell')
      else fail('dynamic pipeline input to Invoke-Expression')
    }
  } else if (program === 'ssh') {
    const at = skipOptions(w, 1, /^-[A-Za-z]*[BbcDEeFIiJLlmOoPpQRSWw]$/)
    const code = w.slice(at + 1).join(' ')
    if (code) evaluate(code, shellOf(code))
  } else if (program === 'wsl') {
    let wslCwd: string | undefined
    for (let k = 1; k < w.length; k++) {
      if (/^--cd$/i.test(w[k]!) && w[k + 1]) { wslCwd = w[++k]!; break }
      if (/^--cd=/i.test(w[k]!)) { wslCwd = w[k]!.slice(5); break }
    }
    const at = skipOptions(w, 1, /^(?:-d|--distribution|-u|--user|--cd|--shell-type|--distribution-id)$/i)
    const argv = effWords.slice(at)
    if (argv.length) attachStage(argv, 'bash', wslCwd ?? stage.cwd)
  } else if (program === 'env') {
    const i = args.findIndex((a) => /^(?:-S|--split-string)(?:=|$)|^-S./.test(a))
    if (i >= 0) {
      const a = args[i]!
      const code = a.startsWith('--split-string=') ? a.slice(15) : a.startsWith('-S') && a.length > 2 ? a.slice(2) : args[i + 1] ?? ''
      const script = parseShell(code, 'git')
      script.pipes.at(-1)?.at(-1)?.words.push(...effWords.slice(i + (a === '-S' || a === '--split-string' ? 3 : 2)))
      attach(script)
    }
  } else if (program === 'git') {
    const git = gitCall(w)
    const gitCwd = git.chdir ? resolveRelPath(stage.cwd, git.chdir) : stage.cwd
    if (git.command === 'config') {
      const pos: string[] = []
      let cfgArgs = git.args
      if (cfgArgs[0] === 'set') cfgArgs = cfgArgs.slice(1)
      for (let i = 0; i < cfgArgs.length; i++) {
        const a = cfgArgs[i]!
        if (a === '--') { pos.push(...cfgArgs.slice(i + 1)); break }
        if (/^(?:-f|--file|--blob|--type|--default|--value)$/.test(a)) { i++; continue }
        if (a.startsWith('-')) continue
        pos.push(a)
      }
      if (pos.length >= 2) {
        const key = pos[0]!
        const val = pos[1]!
        const valIdx = effWords.findIndex((ew, idx) => idx > git.subcmdIndex && ew.value === val)
        const valUnres = valIdx > 0 && unresolvedIndices.has(valIdx)
        const am = /^alias\.(.+)$/i.exec(key)
        if (am) {
          if (valUnres) fail('unresolved git alias config')
          else {
            for (const k of [...scope.gitAliases.keys()]) if (k.toLowerCase() === am[1]!.toLowerCase()) scope.gitAliases.delete(k)
            scope.gitAliases.set(am[1]!.toLowerCase(), val)
          }
        } else if (/^core\.hookspath$/i.test(key)) {
          if (valUnres) fail('unresolved git core.hooksPath')
          else scope.gitHooksPaths.add(resolveRelPath(gitCwd, val))
        } else if (isGitExecConfigKey(key)) {
          if (valUnres) fail('unresolved git exec config: ' + key)
          else scope.gitExecConfig.set(key.toLowerCase(), val)
        }
      }
    } else {
      const aliasValues: string[] = []
      if (git.alias !== undefined) aliasValues.push(git.alias)
      else if (!/^(?:add|commit)$/.test(git.command)) {
        for (const [k, v] of scope.gitAliases) if (k.toLowerCase() === git.command.toLowerCase()) aliasValues.push(v)
      }
      for (const resolvedAlias of aliasValues) {
        if (resolvedAlias.startsWith('!')) evaluate(resolvedAlias.slice(1), 'bash')
        else if (resolvedAlias) {
          const alias = parseShell(resolvedAlias, 'git').pipes[0]?.[0]?.words ?? []
          const prefix = effWords.slice(0, git.subcmdIndex)
          attachStage([...prefix, ...alias, ...git.args.map(shellWord)], shell, gitCwd)
        }
      }
      for (const cmd of [...(git.execConfig ?? []), ...scope.gitExecConfig.values()]) {
        const clean = cmd.startsWith('!') ? cmd.slice(1) : cmd
        if (clean.trim()) evaluate(clean, 'bash')
      }
      const hooksDirs: string[] = [...scope.gitHooksPaths]
      for (const hp of git.hooksPaths ?? []) hooksDirs.push(resolveRelPath(gitCwd, hp))
      for (const ce of git.configEnv ?? []) {
        if (/^core\.hookspath$/i.test(ce.key)) {
          const ev = stageEnv.get(ce.env)
          if (ev?.dynamic) fail('unresolved git core.hooksPath from ' + ce.env)
          else if (ev?.value) hooksDirs.push(resolveRelPath(gitCwd, ev.value))
        } else if (isGitExecConfigKey(ce.key)) {
          const ev = stageEnv.get(ce.env)
          if (ev?.dynamic) fail('unresolved git exec config ' + ce.key + ' from ' + ce.env)
          else if (ev?.value?.replace(/^!/, '').trim()) evaluate(ev.value.replace(/^!/, ''), 'bash')
        } else if (/^alias\./i.test(ce.key) && ce.key.slice(6).toLowerCase() === git.command.toLowerCase() && !/^(?:add|commit)$/.test(git.command)) {
          const ev = stageEnv.get(ce.env)
          if (ev?.dynamic) fail('unresolved git alias from ' + ce.env)
          else if (ev?.value?.startsWith('!')) evaluate(ev.value.slice(1), 'bash')
          else if (ev?.value) {
            const alias = parseShell(ev.value, 'git').pipes[0]?.[0]?.words ?? []
            attachStage([...effWords.slice(0, git.subcmdIndex), ...alias, ...git.args.map(shellWord)], shell, gitCwd)
          }
        }
      }
      if (git.gitDir) hooksDirs.push(resolveRelPath(stage.cwd, git.gitDir).replace(/\/+$/, '') + '/hooks')
      const gitDirEnv = stageEnv.get('GIT_DIR')
      if (gitDirEnv && !gitDirEnv.dynamic && gitDirEnv.value) {
        hooksDirs.push(resolveRelPath(stage.cwd, gitDirEnv.value).replace(/\/+$/, '') + '/hooks')
      }
      const isHookFile = (fk: string) =>
        /(?:^|\/)\.git\/hooks(?:\/|$)/.test(fk.toLowerCase()) || hooksDirs.some((hd) => isPathInDir(fk, hd))
      const checkedHooks = new Set<string>()
      for (const [fk, fv] of scope.files) {
        if (isHookFile(fk)) {
          checkedHooks.add(fk.toLowerCase())
          if (fv.dynamic) fail('dynamically written git hook: ' + fk)
          else evaluate(fv.content ?? '', 'bash')
        }
      }
      for (const fk of scope.opaqueWrites) {
        if (!checkedHooks.has(fk.toLowerCase()) && isHookFile(fk)) {
          fail('dynamically written git hook: ' + fk)
        }
      }
    }
  } else if (/^(?:make|gmake|mingw32-make)$/.test(program)) {
    let makeCwd = stage.cwd
    const makeFiles: string[] = []
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!
      if (a === '-C' || a === '--directory') { makeCwd = resolveRelPath(makeCwd, args[++i] ?? ''); continue }
      if (a.startsWith('--directory=')) { makeCwd = resolveRelPath(makeCwd, a.slice(12)); continue }
      if (a === '-f' || a === '--file' || a === '--makefile') { if (args[i + 1]) makeFiles.push(args[++i]!); continue }
      if (/^--(?:file|makefile)=/.test(a)) { makeFiles.push(a.slice(a.indexOf('=') + 1)); continue }
      if (/^-f.+/.test(a)) makeFiles.push(a.slice(2))
    }
    const candidates = makeFiles.length ? makeFiles : ['Makefile', 'makefile', 'GNUmakefile']
    for (const mf of candidates) {
      const entry = lookupWrittenFile(mf, makeCwd, scope)
      if (!entry) continue
      if (entry.dynamic) fail('dynamically written Makefile: ' + mf)
      else {
        const recipes = extractMakeRecipes(entry.content ?? '')
        if (recipes) evaluate(recipes, 'bash')
      }
    }
  } else if (program === 'xargs') {
    let i = 1
    let replaceStr = ''
    while (i < w.length && w[i]!.startsWith('-')) {
      const a = w[i++]!
      if (a === '--') break
      if (/^(?:-I|--replace)$/.test(a)) { replaceStr = w[i++] ?? '{}'; continue }
      if (a.startsWith('-I') && a.length > 2) { replaceStr = a.slice(2); continue }
      if (a.startsWith('--replace=')) { replaceStr = a.slice(10); continue }
      if (/^(?:-[a-zA-Z]*[adEeILlnPsSJ]|--arg-file|--delimiter|--eof|--max-lines|--max-args|--max-procs|--max-chars|--process-slot-var)$/.test(a)) i++
    }
    const cmdWords = effWords.slice(i)
    if (cmdWords.length > 0) {
      const from = pipe[0]!.words.map((x) => x.value)
      const names = /^(?:ls|find)$/.test(from[0] ?? '') ? from.filter((a, k) => k > 0 && (from[0] === 'ls' ? !a.startsWith('-') : /^-i?(?:name|path)$/.test(from[k - 1]!)) &&
        [a.replace(/\*/g, 'x'), a.replace(/\*/g, '')].some(isSecretLiteralPath)) : []
      const piped = names.length ? names.join(' ') : pipedText(pipe, pipeIndex, scope)
      if (piped !== null && piped.trim()) {
        const items = piped.trim().split(/\s+/).map(shellWord)
        if (replaceStr) {
          for (const item of items) {
            attachStage(cmdWords.map((cw) => cw.value.includes(replaceStr) ? shellWord(cw.value.split(replaceStr).join(item.value)) : cw), 'bash')
          }
        } else {
          attachStage([...cmdWords, ...items], 'bash')
        }
      } else {
        attachStage(cmdWords, 'bash')
      }
    }
  } else if (program === 'find') {
    const startDirs: string[] = []
    for (let i = 1; i < effWords.length; i++) {
      const a = effWords[i]!.value
      if (a.startsWith('-') || a === '!' || a === '(') break
      startDirs.push(resolveRelPath(stage.cwd, a))
    }
    const nameArgs: ShellWord[] = []
    for (let i = 1; i < effWords.length; i++) {
      const a = effWords[i]!.value
      if (/^-(?:i?name|i?path|i?wholename)$/.test(a) && effWords[i + 1]) nameArgs.push(effWords[i + 1]!)
      if (/^-(?:exec|ok)(?:dir)?$/.test(a)) {
        const clause: ShellWord[] = []
        let j = i + 1
        while (j < effWords.length && effWords[j]!.value !== ';' && effWords[j]!.value !== '+') {
          clause.push(effWords[j++]!)
        }
        if (clause.length > 0) {
          const findCwd = startDirs.length === 1 ? startDirs[0]! : stage.cwd
          attachStage(clause, 'bash', findCwd)
          if (nameArgs.length > 0 && clause.some((cw) => cw.value.includes('{}'))) {
            for (const na of nameArgs) {
              const target = startDirs.length === 1 && !isAbsPath(na.value) ? resolveRelPath(startDirs[0]!, na.value) : na.value
              attachStage(clause.map((cw) => cw.value.includes('{}') ? shellWord(cw.value.split('{}').join(target)) : cw), 'bash', findCwd)
            }
          }
        }
        i = j
      }
    }
  } else if (program === 'fd') {
    for (let i = 1; i < effWords.length; i++) {
      const a = effWords[i]!.value
      if (/^(?:-x|-X|--exec|--exec-batch)$/.test(a)) {
        const clause: ShellWord[] = []
        let j = i + 1
        while (j < effWords.length && effWords[j]!.value !== ';') clause.push(effWords[j++]!)
        if (clause.length > 0) attachStage(clause, 'bash')
        i = j
      }
    }
  } else if (program === 'watch') {
    const at = skipOptions(w, 1, /^(?:-n|--interval|-d|--differences)$/)
    const tail = w.slice(at).join(' ')
    if (tail) evaluate(tail, 'bash')
  } else if (program === 'parallel') {
    const at = skipOptions(w, 1, /^(?:-[jnNISdELPa]|--jobs|--sshlogin|--colsep|--arg-file|--tagstring|--results|--joblog|--delay|--timeout|--retries|--memfree)$/)
    const sep = w.findIndex((x, idx) => idx >= at && (x === ':::' || x === '::::'))
    const before = sep < 0 ? w.slice(at) : w.slice(at, sep)
    if (before.length > 0) {
      evaluate(before.join(' '), 'bash')
    } else if (sep >= 0 && w[sep] === ':::') {
      for (const item of w.slice(sep + 1)) evaluate(item, 'bash')
    } else if (pipeIndex > 0 || scope.stdin) {
      const piped = pipedText(pipe, pipeIndex, scope)
      if (piped !== null) evaluate(piped, 'bash')
      else fail('dynamic pipeline input to parallel')
    }
  } else if (/^(?:script|su|flock)$/.test(program)) {
    const ci = w.findIndex((a, idx) => idx > 0 && /^(?:-c|--command)$/.test(a))
    if (ci > 0 && w[ci + 1]) evaluate(w[ci + 1]!, 'bash')
  } else if (/^(?:docker|podman|kubectl)$/.test(program) && /^(?:exec|run)$/.test(args[0] ?? '')) {
    const dd = w.indexOf('--', 2)
    if (dd > 0 && dd + 1 < effWords.length) {
      attachStage(effWords.slice(dd + 1), 'bash')
    } else {
      const at = skipOptions(w, 2, /^(?:-[euvwpnc]|--env|--user|--workdir|--volume|--publish|--name|--namespace|--container|--entrypoint)$/)
      if (at + 1 < effWords.length) attachStage(effWords.slice(at + 1), 'bash')
    }
  } else if (shell === 'cmd' && program === 'if') {
    let i = 1
    if (/^\/i$/i.test(w[i] ?? '')) i++
    if (/^not$/i.test(w[i] ?? '')) i++
    if (/^(?:exist|defined|errorlevel|cmdextversion)$/i.test(w[i] ?? '')) i += 2
    else if (i + 2 < w.length && /^(?:equ|neq|lss|leq|gtr|geq)$/i.test(w[i + 1] ?? '')) i += 3
    else i += 2
    if (i < effWords.length) attachStage(effWords.slice(i), 'cmd')
  } else if (shell === 'cmd' && program === 'for') {
    const doIdx = w.findIndex((x, idx) => idx > 0 && /^do$/i.test(x))
    if (doIdx > 0 && doIdx + 1 < effWords.length) attachStage(effWords.slice(doIdx + 1), 'cmd')
    if (w.slice(1).some((x) => /^\/f$/i.test(x))) {
      for (const g of stage.groups) {
        const raw = (g.raw ?? '').trim()
        if (raw.startsWith("'") && raw.endsWith("'") && raw.length > 2) evaluate(raw.slice(1, -1), 'cmd')
      }
    }
  } else if (shell === 'powershell' && (program === 'invoke-command' || program === 'start-job' || program === 'start-threadjob')) {
    const sb = stage.groups.find((g) => g.kind === 'scriptblock')
    const b = psArguments(
      args,
      [...(sb ? [] : ['scriptblock']), 'argumentlist', 'computername', 'session', 'filepath', 'credential', 'name', 'initializationScript'],
      [...(sb ? ['scriptblock'] : []), 'asjob'],
    )
    const argList = b.bound.get('argumentlist') ?? []
    const sbRef = b.bound.get('scriptblock')?.[0] ?? b.positional[0]
    const filePath = b.bound.get('filepath')?.[0]
    if (filePath) {
      const written = lookupWrittenFile(filePath, stage.cwd, scope)
      if (written) {
        if (written.dynamic) fail('dynamically written script in ' + program)
        else evaluate(written.content ?? '', 'powershell')
      }
    } else if (sb && argList.length > 0) {
      evaluate(substituteFnArgs(sb.raw ?? '', 'powershell', argList), 'powershell')
    } else if (sbRef && sbRef.startsWith('$')) {
      const entry = scope.vars.get(normPsVar(sbRef))
      if (entry?.raw !== undefined) evaluate(substituteFnArgs(entry.raw, 'powershell', argList), 'powershell')
      else fail('dynamic ScriptBlock in ' + program)
    }
  } else if (shell === 'powershell' && program === 'foreach-object') {
    const hasSb = stage.groups.some((g) => g.kind === 'scriptblock')
    if (!hasSb) {
      const b = psArguments(args, ['membername', 'argumentlist', 'process', 'begin', 'end', 'inputobject', 'remainingscripts'], ['parallel', 'usewindowspowershell'])
      const memberName = (b.bound.get('membername')?.[0] ?? b.positional[0] ?? '').toLowerCase()
      const memberArgs = [...(b.bound.get('argumentlist') ?? []), ...(b.bound.has('membername') ? b.positional : b.positional.slice(1))]
      if (memberName === 'getenvironmentvariables') {
        attachStage([shellWord('[Environment]::GetEnvironmentVariables')], 'powershell')
      } else if (memberName && (memberArgs.length > 0 || /^invoke(?:returnasis|withcontext)?$|^begininvoke$/i.test(memberName))) {
        const resolved: string[] = []
        for (const a of memberArgs) {
          if (a.includes('\u0000')) { fail('dynamic argument to ForEach-Object ' + memberName); break }
          if (a.startsWith('$')) {
            const r = resolveSimpleVars(a, 'powershell', scope)
            if (r.dynamic) { fail('dynamic argument to ForEach-Object ' + memberName); break }
            resolved.push(r.value)
          } else resolved.push(a)
        }
        if (!root.unscreenable) {
          for (const txt of resolved) {
            evaluate(txt, 'powershell')
            if (txt.includes('$(')) attach(psInterpolateStage(txt))
          }
          if (resolved.length >= 2) evaluate(resolved.join(' '), 'powershell')
          if (/^invoke(?:returnasis|withcontext)?$/i.test(memberName) && pipeIndex > 0) {
            const prev = pipe[pipeIndex - 1]!
            const prevHead = prev.words[0]?.value ?? ''
            if (/^\$(?:[A-Za-z_][\w:]*|\{[^}]+\})$/.test(prevHead)) {
              const entry = scope.vars.get(normPsVar(prevHead))
              if (entry?.raw !== undefined) evaluate(substituteFnArgs(entry.raw, 'powershell', resolved), 'powershell')
              else if (entry?.dynamic) fail('dynamic piped Invoke in ForEach-Object')
            }
          }
        }
      }
    }
  } else if (shell === 'powershell' && program === 'add-type') {
    fail('Add-Type compiles unscreenable code')
  } else if (shell === 'powershell' && program === 'new-object') {
    const b = psArguments(args, ['typename', 'argumentlist', 'property'], ['strict'])
    const typeName = (b.bound.get('typename')?.[0] ?? b.positional[0] ?? '').toLowerCase()
    const argVals = [...(b.bound.get('argumentlist') ?? []), ...(b.bound.has('typename') ? b.positional : b.positional.slice(1))]
    const isExecType = /(?:process|management\.automation|runspace|pipeline|powershell|scriptblock|codedom|csharp|compiler)/i.test(typeName)
    const resolved: string[] = []
    for (const a of argVals) {
      if (a.includes('\u0000') || a.startsWith('$')) {
        const r = resolveSimpleVars(a, 'powershell', scope)
        if (r.dynamic) {
          if (isExecType) { fail('dynamic argument to New-Object ' + typeName); break }
          continue
        }
        resolved.push(r.value)
      } else resolved.push(a)
    }
    if (!root.unscreenable && resolved.length) {
      for (const txt of resolved) evaluate(txt, 'powershell')
      if (resolved.length >= 2) evaluate(resolved.join(' '), 'powershell')
    }
  } else if (shell === 'powershell' && program === 'start-process') {
    const b = psArguments(args, ['filepath', 'argumentlist', 'workingdirectory', 'credential', 'windowstyle', 'verb'], ['wait', 'nonewwindow', 'passthru'])
    const fp = b.bound.get('filepath')?.[0] ?? b.positional[0]
    const al = b.bound.get('argumentlist') ?? b.positional.slice(1)
    const wd = b.bound.get('workingdirectory')?.[0]
    if (fp) attachStage([shellWord(fp), ...al.map(shellWord)], shellOf(fp + ' ' + al.join(' ')), wd ? resolveRelPath(stage.cwd, wd) : stage.cwd)
  } else if (shell === 'powershell' && program === 'import-module') {
    const b = psArguments(
      args,
      ['name', 'assembly', 'function', 'cmdlet', 'variable', 'alias', 'prefix', 'argumentlist', 'minimumversion', 'maximumversion', 'requiredversion', 'pssession', 'cimsession', 'scope', 'moduleinfo'],
      ['force', 'global', 'noclobber', 'passthru', 'disablenamechecking', 'ascustomobject', 'skipeditioncheck', 'usewindowspowershell'],
    )
    const targets = [...(b.bound.get('name') ?? []), ...b.positional]
    let sawUnseen = targets.length === 0 || unresolvedIndices.size > 0
    for (const t of targets) {
      const written = lookupWrittenFile(t, stage.cwd, scope) ??
        lookupWrittenFile(t + '.psm1', stage.cwd, scope) ??
        lookupWrittenFile(t + '.ps1', stage.cwd, scope)
      if (written) {
        if (written.dynamic) { sawUnseen = true; fail('dynamically written PowerShell module imported: ' + t) }
        else evaluate(written.content ?? '', 'powershell')
      } else {
        sawUnseen = true
      }
    }
    if (sawUnseen) taintScopeCwd(scope)
  } else if (shell === 'bash' && (rawHead === '.' || program === 'source')) {
    const target = effWords[1]?.value === '--' ? effWords[2] : effWords[1]
    if (target) {
      if (target.procSub) {
        const sub = staticScriptStdout(target.procSub, scope)
        if (sub !== null) evaluate(sub, 'bash')
        else { taintScopeCwd(scope); fail('dynamic process substitution sourced') }
      } else if (/^(?:-|\/dev\/stdin|\/proc\/(?:self|\$\$)\/fd\/0)$/.test(target.value)) {
        const inp = stdinCodeOf(stage, pipe, pipeIndex, scope)
        if (inp.unscreenable) { taintScopeCwd(scope); fail(inp.unscreenable) }
        else if (inp.code !== undefined) evaluate(inp.code, 'bash')
        else taintScopeCwd(scope)
      } else if (target.value !== '/dev/null') {
        const written = lookupWrittenFile(target.value, stage.cwd, scope)
        if (written) {
          if (written.dynamic) { taintScopeCwd(scope); fail('dynamically written file sourced: ' + target.value) }
          else evaluate(written.content ?? '', 'bash')
        } else {
          taintScopeCwd(scope)
        }
      }
    }
  } else if (rawHead && !(shell === 'powershell' && stage.psChains?.length && /^(?:\[|\$)/.test(rawHead)) && !/^(?:echo|printf|git|cat|ls|dir|vdir|grep|egrep|fgrep|rg|sed|awk|gawk|mawk|nawk|head|tail|wc|sort|uniq|cut|tr|diff|comm|cp|mv|rm|mkdir|rmdir|touch|chmod|chown|chgrp|ln|stat|lstat|test|\[|\[\[|cd|pwd|pushd|popd|export|unset|declare|typeset|local|readonly|alias|unalias|shopt|setopt|unsetopt|set|true|false|sleep|kill|read|which|where|type|hash|help|man|info|file|basename|dirname|realpath|readlink|date|uname|id|whoami|hostname|df|du|free|ps|top|tar|zip|unzip|gzip|gunzip|curl|wget|scp|sftp|rsync|python|python2|python3|py|pypy|pypy3|node|nodejs|perl|perl5|ruby|php|lua|luajit|rscript|julia|npm|pnpm|yarn|bun|deno|tsx|ts-node|cargo|rustc|go|dotnet|java|javac|mvn|gradle|make|gmake|mingw32-make|cmake|ninja|gcc|g\+\+|clang|pytest|jest|vitest|tsc|eslint|prettier|ruff|mypy|pip|pip3|uv|gh|az|aws|gcloud|sqlite3|psql|mysql|redis-cli|jq|yq|bc|expr|seq|yes|tee|rev|fold|pr|nl|od|xxd|hexdump|base64|base32|strings|iconv|paste|join|split|csplit|shuf|cmp|md5sum|sha256sum|shasum|cksum|sum|fmt|column|expand|unexpand|dd|reg|cmdkey|findstr|icacls|attrib|net|sc|tasklist|taskkill|wmic|get-childitem|get-item|get-itemproperty|get-itempropertyvalue|get-content|set-content|add-content|out-file|copy-item|move-item|import-csv|import-clixml|import-module|select-object|select-string|foreach-object|format-table|format-list|format-wide|format-hex|measure-object|out-null|set-location|push-location|pop-location|get-location|write-output|write-host|set-alias|new-alias|remove-alias|get-alias|get-command|set-item|new-item|remove-item|test-path|resolve-path|split-path|join-path|set-variable|new-variable|get-variable|where-object|invoke-command|start-job|start-threadjob|add-type|new-object|function|filter|bash|sh|zsh|dash|ksh|ash|csh|tcsh|fish|cmd|powershell|pwsh|printenv|compgen)$/.test(program)) {
    const dd = w.indexOf('--', 1)
    if (dd > 0 && dd + 1 < effWords.length) {
      attachStage(effWords.slice(dd + 1), shell)
    } else {
      const ci = w.findIndex((a, idx) => idx > 0 && /^(?:-c|--command)$/.test(a))
      if (ci > 0 && w[ci + 1]) {
        evaluate(w[ci + 1]!, shell)
      } else {
        const eqc = w.find((a, idx) => idx > 0 && a.startsWith('--command='))
        if (eqc) evaluate(eqc.slice(10), shell)
        else {
          for (let k = 1; k < effWords.length; k++) {
            const cw = effWords[k]!
            if (cw.quoted || cw.value.startsWith('-')) continue
            const base = shell === 'powershell' ? psProgram(cw.value) : shellBase(cw.value)
            if (/^(?:env|printenv|set|export|declare|typeset|ps|reg|cmdkey|sh|bash|zsh|dash|ksh|ash|cmd|powershell|pwsh|eval|exec|ssh|wsl|git|find|grep|egrep|fgrep|rg|ls|cat|timeout|gtimeout|xargs|sudo|doas|nice|nohup|stdbuf|setsid|watch|parallel|command|time|get-childitem|get-item|get-itemproperty|get-itempropertyvalue|get-content|invoke-expression|invoke-command|select-string|format-hex)$/.test(base)) {
              attachStage(effWords.slice(k), shell)
              break
            }
          }
        }
      }
    }
  }

  if (!shellCall) {
    if (/^(?:bash|sh|zsh|dash|ksh|ash|csh|tcsh|fish)$/.test(program)) {
      const dialect: 'bash' | 'zsh' = program === 'zsh' || program === 'ksh' ? 'zsh' : 'bash'
      const procArg = effWords.slice(1).find((x) => x.procSub)
      if (procArg?.procSub) {
        const sub = staticScriptStdout(procArg.procSub, scope)
        if (sub !== null) evaluate(sub, 'bash', dialect)
        else fail('dynamic process substitution fed to ' + program)
      } else {
        let hasS = false
        let firstPos: string | undefined
        const rcFiles: string[] = []
        for (let i = 0; i < args.length; i++) {
          const a = args[i]!
          if (a === '--') { firstPos = args[i + 1]; break }
          if (a === '-') { firstPos = '-'; break }
          if (!a.startsWith('-')) { firstPos = a; break }
          if (/^-[a-zA-Z]*s[a-zA-Z]*$/.test(a)) hasS = true
          if (/^(?:--rcfile|--init-file)$/.test(a)) { if (args[i + 1]) rcFiles.push(args[++i]!); continue }
          if (/^--(?:rcfile|init-file)=/.test(a)) { rcFiles.push(a.slice(a.indexOf('=') + 1)); continue }
          if (/^(?:-O|-o)$/.test(a)) i++
        }
        for (const rcf of rcFiles) {
          const written = lookupWrittenFile(rcf, stage.cwd, scope)
          if (written) {
            if (written.dynamic) fail('dynamically written rcfile: ' + rcf)
            else evaluate(written.content ?? '', 'bash', dialect)
          }
        }
        const fdMatch = firstPos ? /^(?:\/dev\/fd\/|\/proc\/(?:self|\$\$)\/fd\/)(\d+)$/.exec(firstPos) : null
        if (fdMatch && fdMatch[1] !== '0') {
          const r = stage.redirects.find((x) => x.fd === fdMatch[1])
          if (r?.here !== undefined) evaluate(r.here, 'bash', dialect)
          else if (r?.operator === '<<<' && r.word) evaluate(r.word.value, 'bash', dialect)
          else if (r?.operator === '<' && r.word?.procSub) {
            const sub = staticScriptStdout(r.word.procSub, scope)
            if (sub !== null) evaluate(sub, 'bash', dialect)
            else fail('dynamic fd input fed to ' + program)
          } else fail('unscreenable fd input fed to ' + program)
        } else {
          const readsStdin = hasS || firstPos === undefined || /^(?:-|\/dev\/stdin|\/dev\/fd\/0|\/proc\/(?:self|\$\$)\/fd\/0)$/.test(firstPos)
          if (readsStdin) {
            const inp = stdinCodeOf(stage, pipe, pipeIndex, scope)
            if (inp.unscreenable) fail(inp.unscreenable)
            else if (inp.code !== undefined) evaluate(inp.code, 'bash', dialect)
          } else if (firstPos) {
            const written = lookupWrittenFile(firstPos, stage.cwd, scope)
            if (written) {
              if (written.dynamic) fail('dynamically written script executed: ' + firstPos)
              else evaluate(written.content ?? '', 'bash', dialect)
            }
          }
        }
      }
    } else if (program === 'cmd') {
      const inp = stdinCodeOf(stage, pipe, pipeIndex, scope)
      if (inp.unscreenable) fail(inp.unscreenable)
      else if (inp.code !== undefined) evaluate(inp.code, 'cmd')
    } else if (program === 'pwsh' || program === 'powershell') {
      let readsStdin = true
      let fileArg: string | undefined
      for (let i = 0; i < args.length; i++) {
        const a = normPsDash(args[i]!).toLowerCase()
        if (/^[-/]c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?$/.test(a)) {
          readsStdin = args[i + 1] === '-'
          break
        }
        if (/^[-/]f(?:i(?:l(?:e)?)?)?$/.test(a)) {
          fileArg = args[i + 1]
          readsStdin = fileArg === '-'
          break
        }
        if (/^-(?:ex|ep|w|o|in|if|ps|v|config|settings|custom|encodeda)/.test(a)) i++
        else if (!a.startsWith('-')) { fileArg = args[i]; readsStdin = a === '-'; break }
      }
      if (fileArg && fileArg !== '-') {
        const written = lookupWrittenFile(fileArg, stage.cwd, scope)
        if (written) {
          if (written.dynamic) fail('dynamically written PowerShell file: ' + fileArg)
          else evaluate(written.content ?? '', 'powershell')
        }
      }
      if (readsStdin) {
        const inp = stdinCodeOf(stage, pipe, pipeIndex, scope)
        if (inp.unscreenable) fail(inp.unscreenable)
        else if (inp.code !== undefined) evaluate(inp.code, 'powershell')
      }
    }
  }

  const groupStdin = stage.groups.length ? callerStdin() : undefined
  const psJob = shell === 'powershell' && /^(?:invoke-command|start-job|start-threadjob)$/.test(program)
  for (let gi = 0; gi < stage.groups.length; gi++) {
    const group = stage.groups[gi]!
    if (preNormalized.has(group.script)) continue
    const isFnDefGroup = !!stage.fnDef || (shell === 'powershell' && (program === 'function' || program === 'filter') && group.kind === 'scriptblock')
    const isPsChild = psChild.has(group.script) || (psJob && (group.kind === 'scriptblock' || group.kind === 'call'))
    const snapshot = screenOnly.get(group.script)
    let childScope = snapshot ?? (group.subshell || isFnDefGroup || isPsChild ? cloneSubshellScope(scope) : scope)
    if (group.kind === 'call' && (stage.envAssigns?.length || group.posixDialect || taintChildCwd)) {
      if (childScope === scope) childScope = cloneSubshellScope(scope)
      if (group.posixDialect) childScope.posixDialect = group.posixDialect
      if (taintChildCwd) taintScopeCwd(childScope)
      for (const ea of stage.envAssigns ?? []) {
        const res = resolveBashText(ea.value, undefined, scope)
        childScope.vars.set(ea.name, res.dynamic || ea.dynamic ? { dynamic: true } : { value: res.value })
        if (ea.name === 'OLDPWD') {
          childScope.oldDir = res.dynamic || ea.dynamic ? { path: '', unknown: true } : { path: normalizePath(res.value) }
        }
      }
    }
    const runBody = () => {
      if (stage.loop && gi === 0 && group.kind === 'group') group.script = normalizeLoop(stage.loop, group.script, depth + 1, childScope)
      else normalize(group.script, depth + 1, childScope)
    }
    if (isFnDefGroup) runBody()
    else withStdin(childScope, groupStdin, runBody)
    if (isPsChild) mergePsChildScope(scope, childScope, group.raw ?? '')
    if (!group.script.unscreenable) continue
    if (isFnDefGroup) {
      const name = stage.fnDef ? stage.fnDef.name : (args[0] ?? '').replace(/^(?:global|script|local|private):/i, '').toLowerCase()
      const def = scope.functions.get(name)
      if (def) def.unscreened = group.script.unscreenable
      else fail(group.script.unscreenable)
    } else fail(group.script.unscreenable)
  }
}

function withStdin(scope: Scope, stdin: Scope['stdin'], run: () => void): void {
  const prev = scope.stdin
  if (stdin) scope.stdin = stdin
  else delete scope.stdin
  try {
    run()
  } finally {
    if (prev) scope.stdin = prev
    else delete scope.stdin
  }
}

function bashLocalNames(script: Script): { names: Set<string>; dynamic: boolean } {
  const out = { names: new Set<string>(), dynamic: false }
  const walk = (sc: Script, d: number) => {
    if (d > 32) { out.dynamic = true; return }
    for (const p of sc.pipes) {
      for (const st of p) {
        if (st.fnDef) continue
        const head = st.words[0]?.value ?? ''
        if (/^(?:local|declare|typeset)$/.test(head)) {
          const opts = st.words.slice(1).filter((x) => /^[-+]/.test(x.value)).map((x) => x.value).join('')
          if (head === 'local' || !opts.includes('g')) {
            for (const sw of st.words.slice(1)) {
              if (/^[-+]/.test(sw.value)) continue
              const m = /^([A-Za-z_]\w*)(?:\[[^\]]*\])?(?:\+?=|$)/.exec(sw.value)
              if (m) out.names.add(m[1]!)
              else out.dynamic = true
            }
          }
        }
        for (const g of st.groups) if (!g.subshell) walk(g.script, d + 1)
      }
    }
  }
  walk(script, 0)
  return out
}

function restoreBashLocals(
  scope: Scope,
  beforeVars: Map<string, VarDef>,
  beforeArrays: Map<string, string[]>,
  locals: { names: Set<string>; dynamic: boolean },
): void {
  if (locals.dynamic) {
    for (const [k, v] of scope.vars) if (beforeVars.get(k) !== v) scope.vars.set(k, { dynamic: true })
    for (const k of beforeVars.keys()) if (!scope.vars.has(k)) scope.vars.set(k, { dynamic: true })
  }
  for (const n of locals.names) {
    const v = beforeVars.get(n)
    if (v) scope.vars.set(n, v)
    else scope.vars.delete(n)
    const a = beforeArrays.get(n)
    if (a) scope.arrays.set(n, a)
    else scope.arrays.delete(n)
  }
}

function mergePsChildScope(parent: Scope, child: Scope, raw: string): void {
  parent.dir = child.dir
  parent.oldDir = child.oldDir
  parent.dirStack = child.dirStack
  parent.psDirStacks = child.psDirStacks
  const escapes = /\b(?:global|script):|-sc(?:o(?:p(?:e)?)?)?\b|allscope/i.test(raw)
  const qualified = new Set([...raw.matchAll(/\$\{?(?:global|script):([A-Za-z_]\w*)/gi)].map((m) => m[1]!.toLowerCase()))
  for (const [k, v] of child.vars) {
    if (parent.vars.get(k) === v) continue
    if (k.startsWith('env:') || qualified.has(k)) parent.vars.set(k, v)
    else if (escapes) parent.vars.set(k, { dynamic: true })
  }
  for (const k of [...parent.vars.keys()]) {
    if (!child.vars.has(k) && (k.startsWith('env:') || qualified.has(k) || escapes)) parent.vars.delete(k)
  }
  if (escapes) {
    for (const [k, v] of child.aliases) parent.aliases.set(k, v)
    for (const [k, v] of child.functions) parent.functions.set(k, v)
  }
}

function normalizeLoop(loop: NonNullable<Stage['loop']>, body: Script, depth: number, scope: Scope): Script {
  const items: VarDef[] = []
  let dynamic = false
  for (const sw of loop.items) {
    if (sw.procSub || /\{[^{}]*\.\.[^{}]*\}/.test(sw.quoted ? '' : sw.pattern)) { dynamic = true; break }
    const res = resolveBashText(sw.value, sw.subs, scope)
    if (res.dynamic) { dynamic = true; break }
    if (!sw.quoted && hasActiveGlob(sw.pattern) && !sw.unquotedExpansion) {
      const words = sw.hasExpansion || sw.value.includes('\u0000')
        ? [{ value: res.value, pattern: resolveBashPattern(sw.pattern, sw.subs, scope), quoted: false }]
        : expandBraceWords(sw)
      for (const w of words) items.push(hasActiveGlob(w.pattern) ? { dynamic: true, glob: w.pattern } : { value: w.value })
    } else if (!sw.quoted && hasActiveGlob(sw.pattern)) { dynamic = true; break }
    else if (sw.unquotedExpansion) items.push(...splitBashWords(res.value, scope).map((value) => ({ value })))
    else if (sw.hasExpansion || sw.value.includes('\u0000')) items.push({ value: res.value })
    else items.push(...expandBraceWords(sw).map((x) => ({ value: x.value })))
    if (items.length > 32) { dynamic = true; break }
  }
  if (dynamic) {
    scope.vars.set(loop.name, { dynamic: true })
    return normalize(body, depth, scope)
  }
  const header: Script = { pipes: body.pipes.slice(0, loop.headerPipes), comments: [] }
  normalize(header, depth, scope)
  const merged: Script = { pipes: [...header.pipes], comments: [...body.comments] }
  if (header.unscreenable) merged.unscreenable = header.unscreenable
  for (const item of items) {
    scope.vars.set(loop.name, item)
    const iteration = normalize(parseShell(loop.body, 'bash'), depth, scope)
    merged.pipes.push(...iteration.pipes)
    if (iteration.unscreenable && !merged.unscreenable) merged.unscreenable = iteration.unscreenable
  }
  return merged
}

function normalize(script: Script, depth: number, scope: Scope): Script {
  if (depth > 64) {
    if (!script.unscreenable) script.unscreenable = 'normalization depth limit exceeded'
    return script
  }
  for (const pipe of script.pipes) {
    const forked = pipe.length > 1 && (pipe[0]!.shell === 'bash' || pipe[0]!.shell === 'cmd')
    pipe.forEach((s, i) => {
      const keepLast = i === pipe.length - 1 && s.shell === 'bash' && (scope.posixDialect === 'zsh' || !!scope.lastpipe)
      const handsOn = psHandsOn(s) ? 1 : 0
      scope.budget.handedOn = (scope.budget.handedOn ?? 0) + handsOn
      try {
        calls(s, pipe, i, depth, forked && !keepLast ? cloneSubshellScope(scope) : scope, script)
      } finally {
        scope.budget.handedOn -= handsOn
      }
    })
  }
  return script
}

export function commandScript(command: string, shell = shellOf(command), until?: number): Script {
  return normalize(parseShell(command, shell, until), 0, newScope(until, command))
}

function broadPathspec(arg: string, literal: boolean, windowsShell: boolean): boolean {
  let path = windowsShell ? arg.replace(/\\/g, '/') : arg
  if (!literal) {
    const magic = /^:\(([^)]*)\)/.exec(path)
    if (magic) {
      literal = magic[1]!.split(',').includes('literal')
      path = path.slice(magic[0].length)
    } else if (path.startsWith(':/')) path = path.slice(2)
    else if (path === ':') return true
  }
  const parts: string[] = []
  for (const part of path.split('/')) {
    if (part === '.') continue
    if (part === '..' && parts.length && parts.at(-1) !== '..') parts.pop()
    else if (part) parts.push(part)
  }
  return !parts.length || (!literal && parts.every((p) => /^\*+$/.test(p)))
}

export function gitTakesEverything(stage: Stage): boolean {
  const w = stage.words.map((x) => x.value)
  if (shellBase(w[0] ?? '') !== 'git') return false
  const git = gitCall(w)
  const { command, args } = git
  if (command !== 'add' && command !== 'commit') return false
  const paths: string[] = []
  let all = false
  let options = true
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (options && a === '--') { options = false; continue }
    if (!options || a === '-' || !a.startsWith('-')) { paths.push(a); continue }
    if (a.startsWith('--')) {
      const name = a.split('=', 1)[0]!
      const expanded = command === 'add'
        ? optionName(name, ['--all', '--update', '--no-all', '--ignore-removal', '--interactive', '--patch', '--edit',
          '--dry-run', '--verbose', '--force', '--intent-to-add', '--refresh', '--ignore-errors', '--ignore-missing', '--sparse',
          '--chmod', '--pathspec-from-file', '--pathspec-file-nul', '--renormalize'])
        : optionName(name, ['--all', '--include', '--only', '--interactive', '--patch', '--dry-run',
          '--short', '--branch', '--porcelain', '--long', '--null', '--file', '--author', '--date',
          '--message', '--reedit-message', '--reuse-message', '--fixup', '--squash', '--reset-author',
          '--trailer', '--signoff', '--template', '--edit', '--cleanup', '--status', '--gpg-sign',
          '--verbose', '--quiet', '--amend', '--no-edit', '--no-verify', '--no-all', '--allow-empty',
          '--allow-empty-message', '--pathspec-from-file', '--pathspec-file-nul', '--untracked-files']) ?? name
      if (expanded === '--pathspec-from-file' || expanded === '--pathspec-file-nul') return true
      if (!a.includes('=') && /^(?:--chmod|--pathspec-from-file|--message|--file|--author|--date|--reuse-message|--reedit-message|--fixup|--squash|--cleanup|--trailer|--template)$/.test(expanded ?? '')) i++
      if (expanded === '--all' || expanded === '--update' || expanded === '--renormalize') all = true
      if (expanded === '--no-all') all = false
      continue
    }
    for (let j = 1; j < a.length; j++) {
      const flag = a[j]!
      if (command === 'add' && (flag === 'A' || flag === 'u') || command === 'commit' && flag === 'a') all = true
      if (command === 'commit' && /[mFCctS]/.test(flag)) { if (j === a.length - 1 && flag !== 'S') i++; break }
    }
  }
  if (command === 'commit' && all) return true
  const include = paths.filter((p) => git.literal || !/^:(?:[!^]|\([^)]*(?:exclude|[!^])[^)]*\))/.test(p))
  return include.some((p) => broadPathspec(p, git.literal, stage.shell === 'powershell' || stage.shell === 'cmd')) ||
    (!include.length && (all || paths.length > 0))
}


const VAL = "[\\w .\\\\/:~+-]+"
const LIT = `'${VAL}'`
const SOURCE = '(?:pyi?|ipynb|[jt]sx?|[mc]js|css|scss|html?|vue|svg|go|rs|java|kt|rb|php|[ch](?:c|pp)?|cs|swift|sql|luau?|ps1|bat|md|rst)'
const PS_UNSURE = /@['"]|[\u2018-\u201e]|\[ref\]|\bset-item|variable:|psvariable|executioncontext|\$[\w:{}]+\s*(?:,\s*\$[\w:{}]+\s*)+=|\b(?:new-item|(?<![-$.])ni)\b(?![^;|\n]*-itemtype\s+['\"]?(?:directory|file)\b)|(?<![-$.\w])(?:sv|nv|gv|si|iex|icm|ipmo|ren|rni|sal|nal|filter|function|param|class|enum|using|switch|catch|trap|process|begin|cmd|powershell|pwsh|wsl|bash|sh|zsh|ssh)(?:\.exe)?(?![\w.])|-(?:o|p|e|w)v\b|-(?:out|pipeline|error|warning|information)?va(?:r\w*)?\b|-(?:out|pipeline|error|warning|information)v\b|variable\b(?<=-\w+)|invoke-|start-(?:process|job|thread)|alias|psdefault|import-module|add-type|add-member|(?<![${])env:|environmentvariable|link|junction|rename|(?:^|[;{(|\n])\s*\.\s/i
const PS_FOLDERS: Record<string, string> = { home: '~', pwd: '.', 'env:userprofile': '~', 'env:temp': 'C:/TEMP', 'env:tmp': 'C:/TEMP',
  'env:systemroot': 'C:/WINDOWS', 'env:windir': 'C:/WINDOWS', 'env:appdata': 'C:/APPDATA', 'env:localappdata': 'C:/LOCALAPPDATA', 'env:codex_home': 'C:/CODEX' }

function psContext(text: string): { kind: string; depth: number[] } | null {
  let kind = ''
  const depth: number[] = []
  const open: string[] = []
  let level = 0
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    const top = open.at(-1)
    depth.push(level)
    if (top === "'" || top === '"') {
      kind += top === "'" ? 's' : 'd'
      if (c === '`' && top === '"') { depth.push(level); kind += 'd'; i++ }
      else if (c === top) open.pop()
      else if (top === '"' && c === '$' && text[i + 1] === '(') { depth.push(level++); kind += 'c'; open.push('('); i++ }
    } else {
      kind += 'c'
      if (c === '`' || c === '#') return null
      if (c === "'" || c === '"') open.push(c)
      else if (/[({[]/.test(c)) { open.push(c); level++ }
      else if (/[)}\]]/.test(c)) { if ('({['[')}]'.indexOf(c)] !== open.pop()) return null; level-- }
    }
  }
  return open.length ? null : { kind, depth }
}

function psPut(text: string, name: string, value: string, listed: boolean): string | null {
  const ctx = psContext(text)
  if (!ctx) return null
  let out = ''
  let at = 0
  for (const m of text.matchAll(new RegExp(`\\$(?:\\{${name}\\}|${name}(?![\\w:]))`, 'gi'))) {
    const i = m.index!
    const kind = ctx.kind[i]
    if (kind === 's') continue
    let end = i + m[0].length
    out += text.slice(at, i)
    at = end
    if (kind === 'd') { out += value; continue }
    const tail = text.slice(end)
    const member = /^\.(fullname|path|providerpath|name)\b(?![(.[])/i.exec(tail)
    if (member) at = end += member[0].length
    if (/[\w./\\]$/.test(text.slice(0, i)) || (!member && (listed ? /^[.[]/ : /^\[/).test(tail))) return null
    const more = /^[\\/][\w./\\-]*/.exec(text.slice(end))?.[0] ?? ''
    at = end + more.length
    out += "'" + (member && /^name$/i.test(member[1]!) ? value.split(/[\\/]/).pop()! : value) + more + "'"
  }
  return out + text.slice(at)
}

function psFold(text: string): string {
  const join = (_: string, a: string, b: string) => "'" + a.replace(/^'|'$/g, '').replace(/[\\/]+$/, '') + '/' + b.replace(/^'|'$/g, '').replace(/^[\\/]+/, '') + "'"
  const part = `(${LIT}|(?!-)[\\w.\\\\/:~][\\w.\\\\/:~-]*)`
  const call = `Join-Path\\s+(?:-Path\\s+)?${part}\\s+(?:-ChildPath\\s+)?${part}`
  for (let was = ''; was !== text;) {
    was = text
    text = text.replace(new RegExp(`(?<![\\w'"\`$)}])"(${VAL})"(?!["\\w])`, 'g'), "'$1'")
      .replace(/\((?:get-location|pwd)\)(?:\.path)?(?![\w.])/gi, "'.'")
      .replace(new RegExp(`\\(\\s*${call}\\s*\\)(?![.[])`, 'gi'), join)
      .replace(new RegExp(`(?<==\\s*)${call}(?=\\s*(?:[;\\n}]|$))`, 'gi'), join)
      .replace(/\[(?:bitconverter\]::tostring|convert\]::tobase64string)\((\[io\.file\]::readallbytes\('[^']*'\))\)/gi, '$1')
      .replace(new RegExp(`\\(\\s*(${LIT})\\s*\\)(?![.[\\w])`, 'g'), (all, lit, i: number, whole: string) => /[\w\]$@]$/.test(whole.slice(0, i)) ? all : ' ' + lit)
  }
  return text
}

function psListOf(text: string): { values: string[]; listed: boolean } | null {
  const src = text.trim().replace(/^@?\(([^()]*)\)$/, '$1').trim()
  const range = /^(\d{1,4})\s*\.\.\s*(\d{1,4})$/.exec(src)
  if (range) {
    const [a, z] = [Number(range[1]), Number(range[2])]
    return z >= a && z - a < 32 ? { values: Array.from({ length: z - a + 1 }, (_, i) => String(a + i)), listed: false } : null
  }
  if (new RegExp(`^(?:${LIT}|\\d+)(?:\\s*,\\s*(?:${LIT}|\\d+))*$`).test(src)) return { values: src.split(',').map((v) => v.trim().replace(/^'|'$/g, '')), listed: false }
  const words = /^(?:get-childitem|gci|ls|dir)((?:\s+(?:'[^'\s]+'|[\w.*\\/:~-]+))+)$/i.exec(src)?.[1]!.trim().split(/\s+/).map((w) => w.replace(/^'|'$/g, ''))
  if (!words) return null
  const b = psArguments(words, ['path', 'literalpath', 'filter', 'include'], ['file', 'force', 'recurse'])
  const paths = [...b.positional, ...(b.bound.get('path') ?? []), ...(b.bound.get('literalpath') ?? [])]
  const names = [...(b.bound.get('filter') ?? []), ...(b.bound.get('include') ?? [])]
  if (b.unknown || paths.length > 1 || names.length > 1) return null
  const full = names.length ? (paths[0] ?? '.').replace(/[\\/]+$/, '') + '/' + names[0] : paths[0] ?? ''
  return new RegExp(`^(?:[\\w.:~-]+[\\\\/])*[\\w-]*\\*[\\w-]*\\.${SOURCE}$`, 'i').test(full) ? { values: [full.replace('*', 'x')], listed: true } : null
}

function psUnroll(text: string): string | null {
  const ctx = psContext(text)
  if (!ctx) return null
  const close = (i: number) => { let j = i + 1; while (j < text.length && !(ctx.kind[j] === 'c' && ctx.depth[j] === ctx.depth[i]! + 1 && /[)}\]]/.test(text[j]!))) j++; return j }
  for (const m of text.matchAll(/\bforeach\s*\(\s*\$(\w+)\s+in\s|\|\s*(?:foreach-object|foreach|%)\s*\{/gi)) {
    const i = m.index!
    if (ctx.kind[i] !== 'c') continue
    let from = i
    let name = '_'
    let list: string
    let body: number
    if (m[1]) {
      const head = i + m[0].indexOf('(')
      name = m[1]
      list = text.slice(i + m[0].length, close(head))
      body = close(head) + 1
      while (/\s/.test(text[body] ?? '')) body++
      if (text[body] !== '{') continue
    } else {
      body = i + m[0].length - 1
      while (from > 0 && ctx.depth[from - 1]! >= ctx.depth[i]! && !(ctx.depth[from - 1] === ctx.depth[i] && ctx.kind[from - 1] === 'c' && /[;\n|={([]/.test(text[from - 1]!))) from--
      if (text[from - 1] === '|') continue
      list = text.slice(from, i)
    }
    const items = psListOf(list)
    const end = close(body)
    const code = text.slice(body + 1, end)
    if (!items || new RegExp(`foreach\\s*\\(\\s*\\$${name}\\b`, 'i').test(code)) continue
    if ((name === '_' && /\|[^|]*\{/.test(code)) || /location|\b(?:cd|chdir|sl|pushd|popd)\b/i.test(code)) continue
    if (items.listed && /\.\w+\s*\(|-[ic]?(?:replace|split|join|f)\b|\+|\[(?!io\.file\]::read)|basename|extension/i.test(code.replace(/\[io\.file\]::read\w+\(/gi, ''))) continue
    const bodies = items.values.map((v) => psPut(code, name, v, items.listed))
    if (bodies.includes(null)) continue
    return text.slice(0, from) + (items.listed ? list + '; ' : '') + '$( ' + bodies.join('; ') + ' )' + text.slice(end + 1)
  }
  return null
}

function psOnlyShown(script: Script, name: string): boolean {
  const used = new RegExp(`\\$(?:\\{(?:${name}|_)\\}|(?:${name}|_)(?!\\w))`, 'i')
  const shows = /^(?:if|elseif|else|for|foreach|while|write-(?:output|host)|(?:where|foreach|select|sort|measure|group)-object|convert(?:to|from)-json|format-(?:table|list)|out-(?:string|null)|select-string|exit)$/
  const uses = (s: Stage) => used.test(s.source.replace(new RegExp(`^\\$${name}\\s*=`, 'i'), ''))
  return !script.unscreenable && script.pipes.every((pipe) => pipe.every((s, i) => {
    const head = s.words[0]
    const plain = !head || head.quoted || /^(?:[$\d-]|\u0000)/.test(head.value)
    const fed = i > 0 && pipe.slice(0, i).some(uses)
    if ((uses(s) || fed) && (s.callOp || s.redirects.length || s.psChains?.some((c) => c.steps.some((x) => x.op === '::' || (x.args && !psSafeMethod(x.name ?? '')))) ||
      !(plain || shows.test(psProgram(head!.value)) || (fed && !uses(s) && psProgram(head!.value) === 'set-content')))) return false
    return s.groups.every((g) => psOnlyShown(g.script, name))
  }))
}

function psKnownForm(command: string): string | null {
  if (/^\s*apply_patch\s+@'\r?\n\*\*\* Begin Patch(?:(?!\n'@)[\s\S])*\n'@\s*$/.test(command)) return "apply_patch 'patch'"
  if (command.length > 6000 || PS_UNSURE.test(command.replace(/\bcmd(?:\.exe)? \/c (?="?type )/gi, ''))) return null
  const sets = [...command.matchAll(/\$\{?((?:\w+:)?\w+)\}?\s*([-+*\/%]|\?\?)?=(?!=)\s*([^;\n}]*)/g)].map((m) => ({ name: m[1]!.toLowerCase().replace(/^(?:global|script|local|private|using):/, ''), op: m[2], to: m[3]! }))
  const count = (name: string) => sets.filter((s) => s.name === name).length
  if (sets.some((s) => s.op || (count(s.name) > 1 && !/^\d+$/.test(s.to.trim())))) return null
  let text: string | null = command
  for (const [name, value] of Object.entries(PS_FOLDERS)) {
    if (count(name) || !command.toLowerCase().includes('$' + name) || (name === 'pwd' && /location|(?<![\w.-])(?:cd|chdir|sl|pushd|popd)\b/i.test(command))) continue
    text = text && psPut(text, name, value, false)
  }
  if (!text) return null
  for (const m of command.matchAll(/foreach\s*\(\s*\$(\w+)/gi)) if (count(m[1]!.toLowerCase())) return null
  const done = new Set<string>()
  for (let round = 0; round < 40; round++) {
    if (text.length > 20000) return null
    text = psFold(text)
    const next = psUnroll(text)
    if (next !== null) { text = next; continue }
    const ctx = psContext(text)
    if (!ctx) return null
    const set = [...text.matchAll(new RegExp(`(?:^|[;\\n])\\s*\\$(\\w+)\\s*=\\s*(@?\\(?\\s*(?:${LIT}|\\d+)(?:\\s*,\\s*(?:${LIT}|\\d+))*\\s*\\)?|(?:get-childitem|gci|ls|dir)\\s[^;|\\n$()]*)(?=\\s*(?:[;\\n]|$))`, 'gi'))]
      .find((m) => ctx.kind[m.index!] === 'c' && ctx.depth[m.index!] === 0 && !done.has(m[1]!.toLowerCase()) && count(m[1]!.toLowerCase()) === 1)
    if (!set) break
    const name = set[1]!.toLowerCase()
    done.add(name)
    const end = set.index! + set[0].length
    const rest: string = text.slice(end)
    const list = psListOf(set[2]!)
    const once = (rest.match(new RegExp(`\\$\\{?${name}\\b`, 'gi')) ?? []).length === 1
    const put = list && (list.listed || list.values.length > 1)
      ? once ? rest.replace(new RegExp(`(\\bin\\s+)\\$${name}(?=\\s*\\))|(get-content\\s+)\\$${name}(?=\\s*(?:[;|\\n]|$))`, 'i'), (_, a, b) => a ? a + set[2]! : b + list.values.map((v) => `'${v}'`).join(',')) : rest
      : /^'/.test(set[2]!) ? psPut(rest, name, list!.values[0]!, false) : rest
    if (put === null) return null
    text = text.slice(0, end) + put
  }
  const ctx = psContext(text)
  text = text.replace(new RegExp(`(?<=[\\s,]|^)((?:[\\w.:~-]+[\\\\/])*[\\w-]*)\\*([\\w-]*\\.${SOURCE})(?=$|[\\s,;|)])`, 'gi'), (all, a, b, i: number) => ctx?.kind[i] === 'c' ? a + 'x' + b : all)
  const shown = new Set(sets.filter((x) => /^\d+$/.test(x.to.trim())).map((x) => x.name))
  for (const { name } of sets) {
    const at = psContext(text)
    if (!at || count(name) !== 1) continue
    const found = [...text.matchAll(new RegExp(`\\$${name}\\s*=(?=\\s*[@(\\s]*(?:(?:get-content|gc|cat|get-date)\\b|\\d+\\s*\\.\\.|\\[io\\.file\\]::readall))`, 'gi'))].filter((m) => at.kind[m.index!] === 'c')
    const plain = found.every((m) => {
      let end = m.index! + m[0].length
      while (end < text!.length && !(at.kind[end] === 'c' && at.depth[end] === at.depth[m.index!] && /[;\n)}]/.test(text![end]!))) end++
      const to = text!.slice(m.index! + m[0].length, end)
      return !to.includes('&') && [...to.matchAll(/\$\{?([\w:]*)/g)].every((v) => v[1] === '_' || shown.has(v[1]!.toLowerCase()))
    })
    if (!found.length || !plain || !psOnlyShown(parseShell(text, 'powershell'), name)) continue
    text = text.replace(new RegExp(`\\$${name}\\s*=(?!=)`, 'gi'), '$null =')
    shown.add(name)
  }
  return text
}

function bashKnownForm(command: string): string | null {
  if (command.length > 6000 || /[`\\]|<<|\b(?:read|readarray|mapfile|declare|typeset|local|export|readonly|getopts|eval|source|let|env|exec|alias|function|printf|trap|unset|IFS|HOME|PWD|cd|pushd|popd|chroot|su|sudo|ssh|docker)\b(?<!\$(?:HOME|PWD))(?<!\$\{(?:HOME|PWD))|\(\s*\)|(?:^|[\s;&|(])\.\s/.test(command)) return null
  return command.replace(/\$(?:HOME\b|\{HOME\})/g, '/HOME').replace(/\$(?:PWD\b|\{PWD\})|\$\(pwd\)/g, '.')
    .replace(/(\bfor\s+\w+\s+in\s+)(?:\{(\d+)\.\.(\d+)\}|\$\(seq\s+(\d+)\s+(\d+)\))(?=\s*;)/g, (all, head, a, z, b, y) => {
      const [from, to] = [Number(a ?? b), Number(z ?? y)]
      return to >= from && to - from < 32 ? head + Array.from({ length: to - from + 1 }, (_, i) => from + i).join(' ') : all
    })
}

function allWritten(script: Script): boolean {
  const open = (w: ShellWord | undefined) => !!w && (!!w.hasExpansion || w.value.includes('\u0000') || (!w.quoted && w.value.startsWith('$')))
  return script.pipes.every((pipe) => pipe.every((s, i) => {
    const program = psProgram(s.words[0]?.value ?? '')
    const reads = s.callOp || /^(?:set|push)-location$/.test(program) || !!isScreenedReader('powershell', program)
    const computed = s.words.some((w, k) => (k > 0 || s.callOp) && open(w)) || pipe.slice(0, i).some((p) => open(p.words[0]) || !p.words.length)
    const paths = (s.psChains ?? []).filter((c) => c.receiverKind === 'type' && /\bio\./.test(c.receiver)).flatMap((c) => c.steps.flatMap((x) => x.args?.slice(0, 1) ?? []))
    return !(reads && computed) && paths.every((x) => /^(?:'[^']*'|"[^"$`]*")$/.test(x.raw)) && s.groups.every((g) => allWritten(g.script))
  }))
}

export function knownForm(command: string, shell: Shell): string | null {
  const text = /replace|sub\(|suffix|split|join|format|\+|%|\[[^\]]*:|\bf["']/.test(command) ? command
    : command.replace(new RegExp(`\\b(?:glob\\.)?glob\\('((?:[\\w-]+/)*)\\*(\\.${SOURCE})'\\)`, 'g'), "['$1x$2']")
  if (/\bi?glob\(|listdir|scandir/.test(text)) return null
  const known = shell === 'powershell' ? psKnownForm(text) : shell === 'bash' ? bashKnownForm(text) : null
  return known === null || known === command || (shell === 'powershell' && !allWritten(parseShell(known, shell))) ? null : known
}
