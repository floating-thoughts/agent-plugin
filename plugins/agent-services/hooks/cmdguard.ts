import type { EngineInterface } from 'claude-code'
import { receiptEvent } from './receipt'
import { overNext, overOut, overrideLets } from './override'
import { onRulesClear, RX_INPUT_MAX, RX_SOURCE_MAX, rulesLive, rulesTable } from './rules'
import { vaultMask } from './vault'
import { auditRecord } from './audit_log'
import { envguardCheck } from './envguard'
import { commandScript, gitTakesEverything, psProgram, shellBase } from './shell_parse'
import type { Pipeline, Script, Stage } from './shell_parse'

type Obj = Record<string, any>
type CommandRule = { id: string; scope?: 'command' | 'stage'; unquote?: boolean; pattern: string; flags?: string; when?: string; reason: string }
type UrlRule = { host?: string; port?: string; path?: string; else?: string }
type Table = {
  commands?: CommandRule[]
  mail?: { tools?: string; url_keys?: string; hosts?: string[]; urls?: UrlRule[]; tab_free?: string; tab_reset?: string; reason?: string }
  spawn_background?: boolean
  promise?: { patterns?: string[]; for_user?: string[]; ends?: string[]; reason?: string }
}

let mailTabs = new Set<string>()
let mailEver = new Set<string>()
let fronted = new Map<string, string>()
onRulesClear(() => {
  mailTabs = new Set<string>()
  mailEver = new Set<string>()
  fronted = new Map<string, string>()
})

function table(): Table | null {
  const t = rulesTable<Table>('cmdguard')
  return t && typeof t === 'object' ? t : null
}

function rx(source: string | undefined, flags = ''): RegExp | null {
  if (typeof source !== 'string' || source.length > RX_SOURCE_MAX) return null
  try {
    return new RegExp(source, flags)
  } catch {
    return null
  }
}

function fill(text: string, key: string, value: string): string {
  return text.split(`{${key}}`).join(value)
}


type LiteralWords = { powershell?: boolean; commas?: boolean }

export function commandsOf(command: string, literal?: LiteralWords): string[] {
  const text = command
    .replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2\s*(?=\n|$)/g, (s: string, _q: string, _w: string, at: number, all: string) =>
      /(?:^|[\s|;&(/])(?:(?:ba|da|z|k)?sh|pwsh|powershell)(?:\.exe)?(?:\s+-\S+)*\s*$/i.test(all.slice(all.lastIndexOf('\n', at - 1) + 1, at)) ||
      /^[^\n]*\|\s*(?:(?:ba|da|z|k)?sh|pwsh|powershell)\b/i.test(s)
        ? s
        : '<<HEREDOC')
    .replace(/@(['"])[ \t]*\r?\n[\s\S]*?\r?\n\1@/g, "'Q'")
    .replace(/"[^"]*"/g, (s) => (s.includes('\n') && !/\$\(|`/.test(s) ? '"Q"' : s))
    .replace(/((?:^|\s)(?:-m|--message)(?:\s+|=))'[^']*'/g, (s, head: string) => (s.includes('\n') ? `${head}'Q'` : s))
  const separators = literal ? /\n|;|&&|\|\||(?<![<>&])&(?![&>])|\$\(|[()`]/ : /\n|;|&&|\|\||(?<![>&])&(?![&>])|\$\(|[()`]/
  return splitOutsideQuotes(text, separators, literal)
    .map((s) => s.trim())
    .filter(Boolean)
}

export function splitOutsideQuotes(text: string, sep: RegExp, literal?: LiteralWords): string[] {
  const separators = ';&|(), \t\r\n$`<>'
  const protect = (span: string) => span.replace(literal ? /[;&|(), \t\r\n$`<>]/g : /[;&|()]/g,
    (c) => String.fromCharCode(0xe000 + separators.indexOf(c)))
  const restore = literal ? /[\ue000-\ue00d]/g : /[\ue000-\ue004]/g
  const escape = literal?.powershell ? '`' : '\\'
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    if (c === escape) {
      const span = text.slice(i, i + 2)
      out += literal ? protect(span) : span
      i++
      continue
    }
    if (literal && (c === '`' || text.startsWith('$(', i))) {
      const end = shellExpansionEnd(text, i)
      out += protect(text.slice(i, end + 1))
      i = end
      continue
    }
    let j = -1
    if (c === '"' || c === "'") {
      j = text.indexOf(c, i + 1)
      if (literal && c === '"') {
        for (j = i + 1; j < text.length && text[j] !== c; j++) if (text[j] === escape) j++
        if (j >= text.length) j = -1
      }
    }
    if (j < 0) {
      out += c
      continue
    }
    const span = text.slice(i, j + 1)
    out += !literal && c === '"' && /\$\(|`/.test(span) ? span : protect(span)
    i = j
  }
  return out.split(sep).map((s) => s.replace(restore, (x) => separators[x.charCodeAt(0) - 0xe000]!))
}

function shellExpansionEnd(text: string, start: number): number {
  const backtick = text[start] === '`'
  let depth = 1
  let quote = ''
  for (let i = start + (backtick ? 1 : 2); i < text.length; i++) {
    const c = text[i]!
    if (c === '\\' && quote !== "'") { i++; continue }
    if (backtick && c === '`') return i
    if (quote) { if (c === quote) quote = ''; continue }
    if (c === '"' || c === "'") quote = c
    if (!backtick && c === '(') depth++
    if (!backtick && c === ')' && --depth === 0) return i
  }
  return text.length - 1
}

export function wordsOf(stage: string): string[] {
  const out: string[] = []
  for (const m of stage.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) out.push(m[1] ?? m[2] ?? m[3] ?? '')
  return out
}

export function programBase(token: string): string {
  const last = token.split(/[\\/]/).pop() ?? ''
  return last.toLowerCase().replace(/\.(?:exe|cmd|bat|ps1|sh|py|js|mjs)$/, '')
}

export function programWords(stage: string, literal?: LiteralWords): string[] {
  const text = stage.replace(/^\s*&\s*/, '')
  let toks = literal ? splitOutsideQuotes(text, literal.commas ? /[\s,]+/ : /\s+/, literal).filter(Boolean) : wordsOf(text)
  while (toks.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[0]!) || /^(?:sudo|env|time|nohup|command|exec|npx|bunx|call)$/i.test(toks[0]!))) toks = toks.slice(1)
  return toks
}

export function shellLine(words: string[]): string | null {
  const low = words.map((t) => t.toLowerCase())
  const prog = low.length ? programBase(low[0]!) : ''
  if (prog === 'cmd') {
    const i = low.findIndex((a, k) => k > 0 && /^\/[ck]$/.test(a))
    return i > 0 && i + 1 < words.length ? words.slice(i + 1).join(' ') : null
  }
  if (!/^(?:bash|sh|zsh|dash|ksh|pwsh|powershell)$/.test(prog)) return null
  for (let i = 1; i < low.length; i++) {
    const a = low[i]!
    if (/^-(?:c|command)$/.test(a) || (/^(?:bash|sh|zsh|dash|ksh)$/.test(prog) && /^-[a-z]*c[a-z]*$/.test(a))) return i + 1 < words.length ? words[i + 1]! : null
    if (!a.startsWith('-')) return null
  }
  return null
}

function stageText(stage: Stage): string {
  const token = (value: string): string => /^[^\s"'|;&<>]+$/.test(value) ? value : JSON.stringify(value)
  const [program, ...args] = stage.words
  const glued = /^dir((?:\/[^\s/]+)+)$/i.exec(program?.value ?? '')
  if (glued) return ['dir', glued[1], ...args.map((a) => token(a.value))].join(' ')
  return [
    ...(program ? [stage.shell === 'powershell' ? psProgram(program.value) : shellBase(program.value), ...args.map((a) => token(a.value))] : []),
    ...stage.redirects.map((r) => r.fd + r.operator + (r.word ? ' ' + token(r.word.value) : '')),
  ].join(' ')
}

function ruleHeadMatches(rule: CommandRule, text: string): boolean {
  const m = /^\^(\(\?:[a-zA-Z0-9_|?-]+\)|[a-zA-Z0-9_?-]+)/.exec(rule.pattern)
  if (!m) return true
  const head = rx(`^${m[1]}(?:\\s|$)`, rule.flags ?? '')
  return head ? head.test(text.slice(0, 128)) : true
}

function ruleMatch(rule: CommandRule, pipe: Pipeline): string | null {
  if (rule.id === 'takes_everything') return pipe.find(gitTakesEverything)?.source ?? null
  if (rule.id === 'cat_without_input') {
    const stage = pipe[0]
    return pipe.length === 1 && stage?.shell === 'bash' && stage.words.length === 1 &&
      shellBase(stage.words[0]!.value) === 'cat' && stage.redirects.length === 1 &&
      /^(?:>|>>)$/.test(stage.redirects[0]!.operator) ? stage.source : null
  }
  const re = rx(rule.pattern, rule.flags ?? '')
  if (!re) return null
  if (rule.scope === 'stage') {
    return pipe.find((s) => {
      const text = stageText(s)
      return text.length > RX_INPUT_MAX ? re.test(text.slice(0, RX_INPUT_MAX)) || ruleHeadMatches(rule, text) : re.test(text)
    })?.source ?? null
  }
  const full = pipe.map(stageText).join(' | ')
  const matched = full.length > RX_INPUT_MAX ? re.test(full.slice(0, RX_INPUT_MAX)) || ruleHeadMatches(rule, full) : re.test(full)
  return matched ? pipe.map((s) => s.source).join(' | ') : null
}

function matches(script: Script): { rule: CommandRule; command: string }[] {
  const rules = table()?.commands
  if (!Array.isArray(rules)) return []
  const pipes = [...script.pipes]
  for (const pipe of pipes) for (const stage of pipe) for (const g of stage.groups) pipes.push(...g.script.pipes)
  const out: { rule: CommandRule; command: string }[] = []
  for (const rule of rules) {
    for (const pipe of pipes) {
      const hit = ruleMatch(rule, pipe)
      if (hit !== null) {
        out.push({ rule, command: hit })
        break
      }
    }
  }
  if (script.unscreenable && !out.length) {
    out.push({
      rule: {
        id: 'unscreenable',
        pattern: '',
        when: 'always',
        reason: 'agent-services note: "{command}" cannot be screened statically (too deeply nested, too long, or dynamic command input), so it was refused.',
      },
      command: script.unscreenable,
    })
  }
  return out
}

export function commandRule(command: string): { id: string; command: string; when: string } | null {
  const m = matches(commandScript(String(command ?? '')))[0]
  return m ? { id: m.rule.id, command: m.command, when: m.rule.when ?? 'always' } : null
}

export async function cmdguardBash($: EngineInterface, e: Obj, next: (e: Obj) => Promise<any>): Promise<any> {
  let refusal: Obj | null
  try {
    refusal = await cmdguardRefusal($, e)
  } catch {
    refusal = { deny: 'agent-services note: the safety check could not process this command, so it was not run. Running the same command again may pass.' }
  }
  return refusal ?? next(e)
}

async function cmdguardRefusal($: EngineInterface, e: Obj): Promise<Obj | null> {
  const { script, deny: env } = await envguardCheck($, e)
  if (env !== null || script === null) {
    void cmdguardAudit($, e).catch(() => {})
    return { deny: env ?? '' }
  }
  try {
    await rulesLive()
    let others: boolean | null = null
    for (const { rule, command: hit } of matches(script)) {
      if (rule.when === 'others_running') {
        if (others === null) {
          const list: Obj[] = await Promise.resolve($.agent.list()).catch(() => [])
          others = (Array.isArray(list) ? list : []).some((a) => a?.status === 'running' && a?.id !== e?.agentId)
        }
        if (!others) continue
      }
      await cmdguardAudit($, e)
      return { deny: fill(String(rule.reason ?? ''), 'command', vaultMask(hit)) }
    }
  } catch {}
  return null
}

async function cmdguardAudit($: EngineInterface, e: Obj): Promise<void> {
  try {
    const { tool, agentId, tool_use_id: _call, ...input } = e && typeof e === 'object' && !Array.isArray(e) ? e : ({} as Obj)
    let session = ''
    try {
      session = String((await $.session.id()) ?? '')
    } catch {}
    let at = Date.now()
    try {
      const n = Number(await $.clock.now())
      if (Number.isFinite(n)) at = n
    } catch {}
    await auditRecord($, { at, session, agent: typeof agentId === 'string' ? agentId : null, rule: 'command_guard', kind: overrideLets(true) ? 'grant' : 'refuse', tool: String(tool ?? ''), input })
  } catch {}
}

export function installCmdguard(on: any): void {
  on('tool.call', { tool: ['Bash', 'PowerShell', 'Monitor'] }, async ($: EngineInterface, e: Obj, n: any) => {
    const o = overNext(n)
    const own = await cmdguardBash($, e, o.next)
    const answer = await overOut(own, o, e, 'deny', true)
    if (!o.called && own?.deny !== undefined && answer === own) receiptEvent('risky')
    return answer
  })
    .catch(($: EngineInterface, e: Obj, next: any) => next(e))
}


function hostOf(raw: string): { host: string; path: string; port: string } | null {
  const s = raw.trim().replace(/[\t\r\n]/g, '')
  const scheme = /^(?:https?|ftp):|^[a-z][a-z0-9+.-]*:\/\//i.test(s)
  const relative = /^[\\/]{2}/.test(s)
  if (!s || (!scheme && !relative && /^[\\/]/.test(s))) return null
  try {
    const u = new URL(scheme ? s : relative ? `https:${s}` : `https://${s}`)
    const host = u.hostname.replace(/\.$/, '')
    if (!host || (!scheme && !relative && !host.includes('.'))) return null
    return { host, port: u.port, path: u.pathname }
  } catch {
    return null
  }
}

export function isMailUrl(raw: string): boolean {
  const mail = table()?.mail
  const u = typeof raw === 'string' ? hostOf(raw) : null
  if (!mail || u === null) return false
  if ((mail.hosts ?? []).some((h) => {
    const host = hostOf(`https://${h}`)?.host
    return host && (u.host === host || u.host.endsWith(`.${host}`))
  })) return true
  for (const r of mail.urls ?? []) {
    const hostOk = r.host === undefined || (rx(r.host, 'i')?.test(u.host) ?? false)
    const portOk = r.port === undefined || (rx(r.port)?.test(u.port) ?? false)
    if (!hostOk || !portOk) continue
    if (r.path === undefined || (rx(r.path, 'i')?.test(u.path) ?? false)) return true
    if (r.else !== 'next') return false
  }
  return false
}

export function urlsIn(input: unknown): string[] {
  const keys = rx(table()?.mail?.url_keys, 'i')
  const out: string[] = []
  const walk = (v: unknown, key: string, depth: number): void => {
    if (depth > 6) return
    if (typeof v === 'string') {
      if (keys?.test(key)) out.push(v)
      for (const m of v.matchAll(/https?:[^\s"'`<>)\]}]+/gi)) {
        out.push(m[0])
        let rest = m[0].slice(1)
        try {
          rest = decodeURIComponent(rest)
        } catch {}
        for (const n of rest.matchAll(/https?:[^\s"'`<>)\]}]+/gi)) out.push(n[0])
      }
    } else if (Array.isArray(v)) {
      v.forEach((x) => walk(x, key, depth + 1))
    } else if (v !== null && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) walk(x, k, depth + 1)
    }
  }
  walk(input, '', 0)
  return out
}

function tabsShown(text: string): { id: number | string; mail: boolean; active: boolean }[] {
  const out: { id: number | string; mail: boolean; active: boolean }[] = []
  const s = String(text ?? '')
  const hits = [...s.matchAll(/tab\s*_?id[\\"']*\s*[:=]\s*[\\"']*([\w.-]+)/gi)].filter((m) => !/^(null|undefined|true|false)$/i.test(m[1]!))
  hits.forEach((m, i) => {
    const end = i + 1 < hits.length ? hits[i + 1]!.index! : Math.min(s.length, m.index! + 600)
    const part = s.slice(m.index!, end)
    out.push({
      id: /^\d+$/.test(m[1]!) ? Number(m[1]) : m[1]!,
      mail: urlsIn(part).some(isMailUrl),
      active: /\b(?:is_?active|active)[\\"']*\s*[:=]\s*true\b/i.test(part),
    })
  })
  return out
}

export function mailTabsIn(text: string): (number | string)[] {
  return tabsShown(text).filter((t) => t.mail).map((t) => t.id)
}

function tabIdOf(e: Obj): string | null {
  const v = e?.tabId ?? e?.tab_id
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : null
}

const familyOf = (tool: string): string => (tool.includes('__') ? tool.slice(0, tool.lastIndexOf('__')) : tool)

function stepsOf(e: Obj): { tool: string; tab: string | null; history: boolean }[] {
  const tool = String(e?.tool ?? '')
  const history = (x: Obj): boolean => /^\s*(?:back|forward)\s*$/i.test(String(x?.url ?? ''))
  if (!Array.isArray(e?.actions)) return [{ tool, tab: tabIdOf(e), history: history(e) }]
  return e.actions.map((a: Obj) => ({
    tool: `${familyOf(tool)}__${String(a?.name ?? a?.tool ?? '')}`,
    tab: tabIdOf(a?.input ?? a),
    history: history(a?.input ?? a),
  }))
}

const onFronted = (tool: string): boolean =>
  /Claude_Browser__/.test(tool) && !/__(?:tabs_\w+|preview_\w+|browser_batch|resize_window)$/.test(tool)

function mailTool(e: Obj): boolean {
  return typeof e?.tool === 'string' && (rx(table()?.mail?.tools)?.test(e.tool) ?? false)
}

function pageKey(s: { tool: string; tab: string | null }): string | null {
  return s.tab === null && s.tool.includes('__') && !/Claude_Browser__|__tabs?_/.test(s.tool) ? `${familyOf(s.tool)}:page` : null
}

export function mailDeny(e: Obj): string | null {
  try {
    const mail = table()?.mail
    if (!mail || !mailTool(e)) return null
    const reason = (what: string) => fill(String(mail.reason ?? ''), 'what', what)
    const { tool: _tool, agentId: _agent, tool_use_id: _call, ...input } = e
    const url = urlsIn(input).find(isMailUrl)
    if (url !== undefined) return reason(url)
    const free = rx(mail.tab_free, 'i')
    const reset = rx(mail.tab_reset, 'i')
    const seen = new Set(mailTabs)
    for (const s of stepsOf(e)) {
      const family = familyOf(s.tool)
      const key = s.tab !== null ? `${family}:${s.tab}` : onFronted(s.tool) ? fronted.get(family) ?? null : null
      if (free?.test(s.tool) ?? false) {
        if (key !== null && s.history && mailEver.has(key)) seen.add(key)
        else if (key !== null && ((reset?.test(s.tool) ?? false) || /tabs_close/i.test(s.tool))) seen.delete(key)
        else if (key === null) seen.delete(pageKey(s) ?? '')
        continue
      }
      const page = pageKey(s)
      if (page !== null && seen.has(page) && !/__browser_(?:close|install|resize|tabs)$/.test(s.tool)) return reason('the page it shows')
      if (key !== null && seen.has(key)) return reason(`tab ${key.slice(family.length + 1)}`)
      if (s.tab === null && key === null && onFronted(s.tool) && [...seen].some((k) => k.startsWith(`${family}:`))) {
        return reason('the fronted tab')
      }
    }
    return null
  } catch {
    return null
  }
}

export function mailAfter(e: Obj, done: unknown): void {
  try {
    const mail = table()?.mail
    if (!mail || !mailTool(e)) return
    const family = familyOf(String(e.tool))
    for (const s of stepsOf(e)) {
      const key = s.tab !== null ? `${family}:${s.tab}` : onFronted(s.tool) ? fronted.get(family) ?? null : null
      if (key !== null && s.history && mailEver.has(key)) mailTabs.add(key)
      else if (key !== null && (rx(mail.tab_reset, 'i')?.test(s.tool) ?? false)) mailTabs.delete(key)
      else if (key === null && /navigat/i.test(s.tool)) mailTabs.delete(pageKey(s) ?? '')
      if (/tabs_select|switch_to_tab/i.test(s.tool)) {
        if (s.tab !== null) fronted.set(family, `${family}:${s.tab}`)
        else fronted.delete(family)
      }
      if (/tabs_create/i.test(s.tool) && e.foreground === true) fronted.delete(family)
      if (/tabs_close/i.test(s.tool) && key !== null) {
        mailTabs.delete(key)
        mailEver.delete(key)
        if (fronted.get(family) === key) fronted.delete(family)
      }
    }
    const shown = JSON.stringify(done) ?? ''
    const at = /\bpage url[\\"'*]*\s*:\s*[\\"'*]*(https?:[^\s"'`<>\\]+)/i.exec(shown)?.[1]
    const page = at === undefined ? null : pageKey(stepsOf(e).pop() ?? { tool: '', tab: null })
    if (page !== null && isMailUrl(at!)) mailTabs.add(page)
    else if (page !== null) mailTabs.delete(page)
    for (const t of tabsShown(shown)) {
      if (t.mail) mailTabs.add(`${family}:${t.id}`)
      if (t.mail) mailEver.add(`${family}:${t.id}`)
      if (t.active) fronted.set(family, `${family}:${t.id}`)
    }
  } catch {}
}

export function mailReset(): void {
  mailTabs = new Set<string>()
  mailEver = new Set<string>()
  fronted = new Map<string, string>()
}


export function spawnBackground(e: Obj): Obj {
  if (table()?.spawn_background !== true || !e || e.parentAgentId !== undefined || e.isTeammate || e.background) return e
  return { ...e, background: true }
}


function joined(list: string[] | undefined, flags: string): RegExp | null {
  const parts = (list ?? []).filter((p) => typeof p === 'string' && rx(p, flags) !== null)
  if (!parts.length) return null
  try {
    return new RegExp(parts.join('|'), flags)
  } catch {
    return null
  }
}

export function promisedWork(text: string): string | null {
  const p = table()?.promise
  const said = String(text ?? '').trim().slice(-RX_INPUT_MAX)
  const body = said.replace(/^[ \t]*>.*$/gm, '').replace(/"[^"\n]*"|\u201c[^\u201d\n]*\u201d/g, '')
  const promise = joined(p?.patterns, 'i')
  if (!p || !promise || body === '' || joined(p.for_user, 'i')?.test(said)) return null
  const m = promise.exec(body)
  if (!m) return null
  const ends = (p.ends ?? []).filter((x) => typeof x === 'string' && x !== '')
  let start = 0
  for (const x of ends) {
    const i = m.index > 0 ? body.lastIndexOf(x, m.index - 1) : -1
    if (i >= 0) start = Math.max(start, i + x.length)
  }
  const stops = ends.map((x) => body.indexOf(x, m.index)).filter((i) => i >= 0)
  const end = stops.length ? Math.min(...stops) + 1 : body.length
  const quote = body.slice(start, end).trim()
  return quote.length > 120 ? `${quote.slice(0, 120)}...` : quote
}

export function stopSendBack(e: Obj, done: Obj): Obj {
  try {
    const reason = table()?.promise?.reason
    if (!reason || !done || done.block !== undefined || e?.stop_hook_active) return done
    const tasks: Obj[] = Array.isArray(e?.background_tasks) ? e.background_tasks : []
    if (tasks.some((t) => /running|pending/i.test(String(t?.status ?? '')))) return done
    const quote = promisedWork(String(e?.last_assistant_message ?? ''))
    return quote === null ? done : { ...done, block: fill(reason, 'quote', quote) }
  } catch {
    return done
  }
}
