
import { sha256 } from './noble.js'
import type { Clock, KV, Random } from './engine_types'
import { localDayMs as localDay } from './pyfmt'

export const COUNTER_PREFIX = 'cnt:'
export const OPEN_PREFIX = 'cnt_open:'
export const RECEIPT_PREFIX = 'receipt:'
export const KEEP_DAYS = 90
export const MAX_ROUTE_ROWS = 100
export const MAX_INDEX_ROWS = 500
export const MAX_COMPACT_ROWS = 50
export const MAX_STEPS = 4000
export const MAX_STEP_MODELS = 10

const DAY_MS = 86400000
const enc = new TextEncoder()
const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')

export type CompactStart = {
  model: string
  before_tokens: number
  after_tokens: number | null
  window_tokens: number
  threshold_tokens: number | null
  compact_usd: number | null
}
type CompactRow = { start: CompactStart | null; models: string[]; steps: [number, number][] }
export type RunUsage = { input: number; output: number; cache_read: number; cache_write: number }
type RouteRow = [number, number, number, number, number]
export type DayRecord = {
  v: 1
  day: string
  route: Record<string, RouteRow>
  index: Record<string, number>
  compact: Record<string, CompactRow>
}
export type DayCounters = {
  route: { model: string; long: boolean; main_model?: string; turns: number; input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number }[]
  index: { model: string; file_tokens: number; reads: number }[]
  compact: { ref: string; start: CompactStart | null; models: string[]; steps: [number, number][] }[]
}

export function estimateTokens(text: string): number {
  if (typeof text !== 'string') throw new Error('text')
  let cjk = 0
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if ((c >= 0x3000 && c <= 0x9fff) || (c >= 0xff00 && c <= 0xffef)) cjk++
  }
  return Math.floor(cjk + (text.length - cjk) / 4 + 0.5)
}

export const sessionKey = (session: string): string => hex(sha256(enc.encode(session))).slice(0, 32)

export { localDay }

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0
const needCount = (v: unknown, name: string): void => {
  if (!isCount(v)) throw new Error(name)
}
const needOptCount = (v: unknown, name: string): void => {
  if (v !== null && v !== undefined && !isCount(v)) throw new Error(name)
}
const needStr = (v: unknown, name: string): void => {
  if (typeof v !== 'string' || !v) throw new Error(name)
}

const emptyRecord = (day: string): DayRecord => ({ v: 1, day, route: {}, index: {}, compact: {} })

function asRecord(v: unknown, day: string): DayRecord {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return emptyRecord(day)
  const r = v as Partial<DayRecord>
  const obj = (x: unknown): boolean => !!x && typeof x === 'object' && !Array.isArray(x)
  if (r.v !== 1 || !obj(r.route) || !obj(r.index) || !obj(r.compact)) return emptyRecord(day)
  const out: DayRecord = { v: 1, day, route: r.route as DayRecord['route'], index: r.index as DayRecord['index'], compact: r.compact as DayRecord['compact'] }
  return out
}


function addStep(row: CompactRow, context: number, model: string): void {
  if (row.steps.length >= MAX_STEPS) return
  let i = row.models.indexOf(model)
  if (i < 0) {
    if (row.models.length >= MAX_STEP_MODELS) return
    i = row.models.push(model) - 1
  }
  row.steps.push([context, i])
}

export type CountersOptions = {
  clock: Clock
  random: Random
  dayOf?: (ms: number) => string
  isLong?: (model: string, prompt: number) => boolean
}

export class Counters {
  private readonly store: KV
  private readonly clock: Clock
  private readonly random: Random
  private readonly dayOf: (ms: number) => string
  private readonly isLong: (model: string, prompt: number) => boolean
  private readonly records = new Map<string, Promise<DayRecord | null>>()
  private readonly opens = new Map<string, Promise<string | null>>()
  private readonly writes = new Map<string, Promise<void>>()

  constructor(store: KV, opts: CountersOptions) {
    this.store = store
    this.clock = opts.clock
    this.random = opts.random
    this.dayOf = opts.dayOf ?? localDay
    this.isLong = opts.isLong ?? (() => false)
  }

  private record(session: string, now: number): { key: string; rec: Promise<DayRecord | null> } {
    const day = this.dayOf(now)
    const key = COUNTER_PREFIX + day + ':' + sessionKey(session)
    let rec = this.records.get(key)
    if (!rec) {
      const p: Promise<DayRecord | null> = this.store.get(key).then((v) => asRecord(v, day), () => {
        if (this.records.get(key) === p) this.records.delete(key)
        return null
      })
      rec = p
      this.records.set(key, rec)
    }
    return { key, rec }
  }

  private write(key: string, value: unknown): Promise<void> {
    const prev = this.writes.get(key) ?? Promise.resolve()
    const next = prev.then(() => (value === undefined ? this.store.delete(key) : this.store.set(key, value)))
      .finally(() => listed.delete(this.store))
    const settled = next.catch(() => undefined)
    this.writes.set(key, settled)
    return next
  }

  private async change(session: string, fn: (r: DayRecord) => void): Promise<void> {
    const { key, rec } = this.record(session, this.clock())
    const r = await rec
    if (r === null) return
    fn(r)
    await this.write(key, r)
  }

  private open(session: string): Promise<string | null> {
    const k = sessionKey(session)
    let p = this.opens.get(k)
    if (!p) {
      const q: Promise<string | null> = this.store.get(OPEN_PREFIX + k).then(
        (v) => (v && typeof v === 'object' && typeof (v as { ref?: unknown }).ref === 'string' ? (v as { ref: string }).ref : null),
        () => {
          if (this.opens.get(k) === q) this.opens.delete(k)
          return null
        },
      )
      p = q
      this.opens.set(k, p)
    }
    return p
  }

  private async setOpen(session: string, ref: string | null): Promise<void> {
    const k = sessionKey(session)
    this.opens.set(k, Promise.resolve(ref))
    await this.write(OPEN_PREFIX + k, ref === null ? undefined : { ref, ts: this.clock() })
  }

  async route(session: string, model: string, u: RunUsage, mainModel: string | null = null, requests: RunUsage[] = [u]): Promise<void> {
    needStr(session, 'session')
    needStr(model, 'model')
    for (const q of requests) for (const n of ['input', 'output', 'cache_read', 'cache_write'] as const) needCount(q[n], n)
    const main = typeof mainModel === 'string' && mainModel && !mainModel.includes('\t') ? '\t' + mainModel : ''
    await this.change(session, (r) => {
      let run = 1
      for (const q of requests) {
        const k = model + '\t' + (this.isLong(model, q.input + q.cache_read + q.cache_write) ? '1' : '0') + main
        let row = r.route[k]
        if (!row) {
          if (Object.keys(r.route).length >= MAX_ROUTE_ROWS) continue
          r.route[k] = row = [0, 0, 0, 0, 0]
        }
        row[0] += run
        run = 0
        row[1] += q.input
        row[2] += q.output
        row[3] += q.cache_read
        row[4] += q.cache_write
      }
    })
  }

  async compaction(session: string, c: { model: string; before: number | null; after: number | null; window: number;
    threshold?: number | null; compact_usd?: number | null }): Promise<string | null> {
    needStr(session, 'session')
    needStr(c.model, 'model')
    needOptCount(c.before, 'before')
    needOptCount(c.after, 'after')
    needCount(c.window, 'window')
    needOptCount(c.threshold, 'threshold')
    const usd = c.compact_usd
    if (usd !== null && usd !== undefined && !(typeof usd === 'number' && Number.isFinite(usd) && usd >= 0)) {
      throw new Error('compact_usd')
    }
    if (c.before === null || c.before === undefined) {
      await this.stop(session)
      return null
    }
    const ref = hex(this.random(8))
    const before = c.before
    await this.setOpen(session, ref)
    await this.change(session, (r) => {
      const row = r.compact[ref] ?? (r.compact[ref] = { start: null, models: [], steps: [] })
      row.start = {
        model: c.model, before_tokens: before,
        after_tokens: c.after !== null && c.after !== undefined && c.after < before ? c.after : null,
        window_tokens: c.window, threshold_tokens: c.threshold ?? null,
        compact_usd: usd !== null && usd !== undefined && usd > 0 ? usd : null,
      }
    })
    return ref
  }

  async stop(session: string): Promise<void> {
    needStr(session, 'session')
    await this.setOpen(session, null)
  }

  async request(session: string, model: string, u: { input: number; cache_read: number; cache_write: number }): Promise<boolean> {
    needStr(session, 'session')
    needStr(model, 'model')
    for (const n of ['input', 'cache_read', 'cache_write'] as const) needCount(u[n], n)
    const ref = await this.open(session)
    if (ref === null) return false
    await this.change(session, (r) => {
      const row = r.compact[ref] ?? (r.compact[ref] = { start: null, models: [], steps: [] })
      addStep(row, u.input + u.cache_read + u.cache_write, model)
    })
    return true
  }

  async flush(): Promise<void> {
    await Promise.all([...this.writes.values()])
  }
}


const LIST_MS = 1000
const listed = new WeakMap<KV, { at: number; keys: Promise<string[]> }>()

export function storeKeys(store: KV): Promise<string[]> {
  const now = Date.now()
  const held = listed.get(store)
  if (held && now >= held.at && now - held.at < LIST_MS) return held.keys
  const keys = store.keys()
  listed.set(store, { at: now, keys })
  keys.catch(() => listed.delete(store))
  return keys
}

export async function readDay(store: KV, day: string): Promise<DayCounters> {
  const prefix = COUNTER_PREFIX + day + ':'
  const route = new Map<string, RouteRow>()
  const index = new Map<string, number>()
  const compact = new Map<string, CompactRow>()
  let keys: string[] = []
  try {
    keys = await storeKeys(store)
  } catch {
  }
  for (const key of keys) {
    if (!key.startsWith(prefix)) continue
    let v: unknown
    try {
      v = await store.get(key)
    } catch {
      continue
    }
    const r = asRecord(v, day)
    for (const [k, row] of Object.entries(r.route)) {
      if (!Array.isArray(row) || row.length !== 5 || !row.every(isCount)) continue
      const have = route.get(k) ?? [0, 0, 0, 0, 0]
      route.set(k, have.map((x, i) => x + row[i]!) as RouteRow)
    }
    for (const [k, n] of Object.entries(r.index)) if (isCount(n)) index.set(k, (index.get(k) ?? 0) + n)
    for (const [ref, row] of Object.entries(r.compact)) {
      if (!row || typeof row !== 'object' || !Array.isArray(row.models) || !Array.isArray(row.steps)) continue
      const have = compact.get(ref) ?? { start: null, models: [], steps: [] }
      if (have.start === null && row.start) have.start = row.start
      for (const s of row.steps) {
        const m = Array.isArray(s) ? row.models[s[1] as number] : undefined
        if (typeof m === 'string' && isCount(s[0])) addStep(have, s[0], m)
      }
      compact.set(ref, have)
    }
  }
  const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)
  const routeRows = [...route.entries()]
    .map(([k, row]) => {
      const [model = '', long = '', main = ''] = k.split('\t')
      return { model, long: long === '1', main, row }
    })
    .sort((a, b) => cmp(a.model, b.model) || Number(a.long) - Number(b.long) || cmp(a.main, b.main))
    .slice(0, MAX_ROUTE_ROWS)
    .map(({ model, long, main, row }) => ({
      model, long, ...(main ? { main_model: main } : {}),
      turns: row[0], input_tokens: row[1], output_tokens: row[2], cache_read_tokens: row[3], cache_write_tokens: row[4],
    }))
  const indexRows = [...index.entries()]
    .map(([k, reads]) => {
      const t = k.lastIndexOf('\t')
      return { model: k.slice(0, t), file_tokens: Number(k.slice(t + 1)), reads }
    })
    .sort((a, b) => cmp(a.model, b.model) || a.file_tokens - b.file_tokens)
    .slice(0, MAX_INDEX_ROWS)
  const compactRows = [...compact.keys()].sort(cmp).slice(0, MAX_COMPACT_ROWS).map((ref) => ({ ref, ...compact.get(ref)! }))
  const out: DayCounters = { route: routeRows, index: indexRows, compact: compactRows }
  return out
}

export async function sweep(store: KV, nowMs: number, dayOf: (ms: number) => string = localDay): Promise<number> {
  const cutoffDay = dayOf(nowMs - KEEP_DAYS * DAY_MS)
  let n = 0
  try {
    for (const key of await store.keys()) {
      let old = false
      if (key.startsWith(COUNTER_PREFIX) || key.startsWith(RECEIPT_PREFIX)) {
        const start = key.indexOf(':') + 1
        const day = key.slice(start, start + 10)
        old = /^\d{4}-\d{2}-\d{2}$/.test(day) && day < cutoffDay
      } else if (key.startsWith(OPEN_PREFIX)) {
        const v = await store.get(key)
        const ts = v && typeof v === 'object' ? (v as { ts?: unknown }).ts : undefined
        old = typeof ts !== 'number' || ts < nowMs - KEEP_DAYS * DAY_MS
      }
      if (old) {
        await store.delete(key)
        n++
      }
    }
  } catch {
  }
  return n
}
