import type { KV } from './store'
import { KEEP_DAYS, localDay, RECEIPT_PREFIX, sessionKey, type RunUsage } from './counters'
import { plusDays } from './pyfmt'
import { cheaper, riskyBlocked } from './summary'
import { isRemoved } from './remove'
import { overheadTokens, runSaving } from './local_savings'
import { onFinished } from './quiet'
import { PRICES } from './prices'

const MAX_EVENTS = 500

type Hold = 'steps' | 'jobs' | 'failures'
type Kind = Hold | 'cheaper' | 'risky' | 'repeat' | 'restored' | 'stopped' | 'restarted'
export type Fact = [number, Kind, number | null]
type Day = { rows: Fact[]; limited: boolean }
type Run = { row: Fact; day: string }
type Book = {
  store: KV; session: string; suffix: string; methods: () => Promise<string | null>
  days: Map<string, Day & { loaded?: boolean }>; runs: Map<string, Run>; flags: Set<string>
  hold: Fact | null; writes: Promise<void>; dirty: Set<string>; failed: boolean
}
let active: Book | null = null

export function startReceipt(store: KV, session: string, methods: Book['methods']): void {
  onFinished(receiptResolved)
  active = session ? { store, session, suffix: ':' + sessionKey(session), methods, days: new Map(), runs: new Map(),
    flags: new Set(), hold: null, writes: Promise.resolve(), dirty: new Set(), failed: false } : null
}

export function clearReceiptMemory(): void {
  if (active) startReceipt(active.store, active.session, active.methods)
}

function decode(value: unknown, day: string): Day {
  const v = value as Partial<Day> | null
  const raw = Array.isArray(v?.rows) ? v.rows : []
  const rows: Fact[] = []
  for (const r of raw.slice(-MAX_EVENTS)) {
    if (!Array.isArray(r) || r.length !== 3) continue
    const [at, k, n] = r
    if (!Number.isSafeInteger(at) || localDay(at) !== day) continue
    if (!['steps', 'jobs', 'failures', 'cheaper', 'risky', 'repeat', 'restored', 'stopped', 'restarted'].includes(k)) continue
    if (k === 'cheaper' ? n !== null && !Number.isSafeInteger(n) : !Number.isInteger(n) || n < 1 || n > 999999) continue
    rows.push([at, k, n])
  }
  return { rows, limited: v?.limited === true || raw.length > MAX_EVENTS }
}

function schedule(b: Book, day: string): void {
  if (b.dirty.has(day)) return
  b.dirty.add(day)
  b.writes = b.writes.then(async () => {
    const key = RECEIPT_PREFIX + day + b.suffix
    const record = b.days.get(day)
    if (!record || isRemoved() || b !== active) { b.dirty.delete(day); return }
    if (!record.loaded) {
      const prev = decode(await b.store.get(key), day)
      record.limited ||= prev.limited || prev.rows.length + record.rows.length > MAX_EVENTS
      record.rows = [...prev.rows, ...record.rows].slice(-MAX_EVENTS)
      record.loaded = true
    }
    b.dirty.delete(day)
    if (!isRemoved() && b === active) await b.store.set(key, { rows: record.rows.slice(), limited: record.limited })
  }).catch(() => { b.dirty.delete(day); b.failed = true })
}

function append(row: Fact, copies = 1): Run | null {
  const b = active
  if (!b || isRemoved() || copies < 1) return null
  const day = localDay(row[0])
  let record = b.days.get(day)
  if (!record) {
    record = { rows: [], limited: false }
    b.days.set(day, record)
    for (const d of b.days.keys()) if (d < plusDays(day, -KEEP_DAYS)) b.days.delete(d)
  }
  if (record.rows.length + copies > MAX_EVENTS) record.limited = true
  for (let i = 0; i < Math.min(copies, MAX_EVENTS); i++) record.rows.push(row)
  if (record.rows.length > MAX_EVENTS) record.rows.splice(0, record.rows.length - MAX_EVENTS)
  schedule(b, day)
  return { row, day }
}

export function receiptEvent(kind: 'risky' | 'repeat' | 'restored', count = 1): void {
  if (kind === 'risky') riskyBlocked(count)
  append([Date.now(), kind, 1], count)
}

export function receiptSpawn(id: string, model: unknown): void {
  const b = active
  if (!b || !id || !cheaper(model) || b.runs.has(id)) return
  const run = append([Date.now(), 'cheaper', null])
  if (!run) return
  b.runs.set(id, run)
  if (b.runs.size > MAX_EVENTS) b.runs.delete(b.runs.keys().next().value!)
}

export function receiptUsage(id: string, model: string, u: RunUsage, main: string | null, requests: RunUsage[] = [u]): void {
  const b = active
  const run = b?.runs.get(id)
  if (!b || !run) return
  b.runs.delete(id)
  b.writes = b.writes.then(async () => {
    const entries = requests.map((u) => ({ model, counts: { input: u.input, output: u.output, cacheRead: u.cache_read, cacheWrite5m: u.cache_write, cacheWrite1h: 0 } }))
    const price = runSaving(entries, main, PRICES, overheadTokens(await b.methods()))
    if (!price || !Number.isFinite(price.usd)) return
    run.row[2] = Math.round(price.usd * 1e6)
    schedule(b, run.day)
  }).catch(() => { b.failed = true })
}

export function receiptHeld(kind: Hold, count: number): void {
  if (active && !isRemoved() && count > 0) active.hold = [Date.now(), kind, count]
}

export function receiptResetHold(): void {
  if (active) active.hold = null
}

export function receiptWork(): (() => void) | undefined {
  const hold = active?.hold
  if (hold) return () => {
    if (active?.hold !== hold) return
    active.hold = null
    append(hold)
  }
}

export function receiptFlag(id: string): void {
  const flags = active?.flags
  if (!flags || !id || isRemoved()) return
  flags.add(id)
  if (flags.size > MAX_EVENTS) flags.delete(flags.values().next().value!)
}

export function receiptResolved(id: string, how: 'stopped' | 'finished' | 'restarted' = 'finished'): void {
  if (active?.flags.delete(id) && how !== 'finished') append([Date.now(), how, 1])
}

export async function receiptIdle(): Promise<void> {
  const b = active
  if (!b) return
  let pending
  do { pending = b.writes; await pending } while (pending !== b.writes)
}

export type Scope = 'session' | 'today' | 'week'
export async function receiptFacts(store: KV, session: string, scope: Scope): Promise<Day & { failed: boolean }> {
  await receiptIdle()
  const today = localDay(Date.now())
  const first = plusDays(today, scope === 'week' ? -6 : scope === 'today' ? 0 : -KEEP_DAYS)
  const suffix = ':' + sessionKey(session)
  const rows: Fact[] = []
  let limited = false
  let failed = active?.failed ?? false
  for (const key of await store.keys()) {
    if (!key.startsWith(RECEIPT_PREFIX) || (scope === 'session' && !key.endsWith(suffix))) continue
    const day = key.slice(RECEIPT_PREFIX.length, RECEIPT_PREFIX.length + 10)
    if (day < first || day > today || !/^\d{4}-\d\d-\d\d:[0-9a-f]{32}$/.test(key.slice(RECEIPT_PREFIX.length))) continue
    try {
      const rec = decode(await store.get(key), day)
      rows.push(...rec.rows)
      limited ||= rec.limited
    } catch { failed = true }
  }
  return { rows: rows.sort((a, b) => a[0] - b[0]), limited, failed }
}

export async function deliveryReceipt(): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    if (!active || isRemoved()) return ''
    const result = await Promise.race([
      receiptFacts(active.store, active.session, 'session'),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 150) }),
    ])
    if (!result || result.failed || !result.rows.length) return ''
    const { rows, limited } = result
    return `This session recorded ${limited ? 'at least ' : ''}${rows.length} background action${rows.length === 1 ? '' : 's'}. See /agent-services receipt list.`
  } catch { return '' }
  finally { if (timer !== undefined) clearTimeout(timer) }
}
