import { OUTBOX_KEEP_DAYS } from './contract'
import { sha256Hex, utf8 } from './e2e'
import { redact } from './redact'
import { markRemoved, removedMarker } from './remove'

export const FLUSH_EVERY_MS = 5000
export const FILE_CAP_BYTES = 2 * 1048576
export const PART_BYTES = 262144
export const SAME_MIN = 4096
const OPEN_MS = 120000
export const TEXT_LIMIT = 65536
export const ROUTE_LIMIT = 120
export const ERROR_LIMIT = 300
export const PUBLISH_REASON_LIMIT = 200
export const REQUEST_SECRET = ['code', 'token', 'token_hash', 'new_token_hash', 'device_key', 'password', 'secret', 'check']
const NAME_RX = /^(\d{4}-\d{2}-\d{2})-[0-9a-f]{8}\.jsonl$/
const DAY_MS = 86400000

export type OutboxFs = {
  read(path: string): Promise<string>
  write(path: string, text: string): Promise<void>
  list(path: string): Promise<readonly { name: string; size?: number; mtime?: number }[]>
  remove?(path: string): Promise<void>
}

export type RequestLine = {
  ts: string
  service: string
  method: string
  route: string
  preview: boolean
  body_text: string | null
  status: number | null
  response_text: string | null
  error: string | null
  outer_path?: string
  outer_bytes?: number
}

type Line = Record<string, unknown>
type FileBuf = { base: string | null; lines: Line[]; dropped: number; day: string; before: number; written: string | null }

export const isoTime = (ms: number): string => new Date(ms).toISOString()

export function session8(session: string): string {
  const h = String(session ?? '')
    .toLowerCase()
    .replace(/[^0-9a-f]/g, '')
  return h.length >= 8 ? h.slice(0, 8) : sha256Hex(utf8(String(session ?? ''))).slice(0, 8)
}

export const partName = (day: string, session: string, n: number): string =>
  `${day}-${n === 0 ? session : sha256Hex(utf8(`${session}:${n}`)).slice(0, 8)}.jsonl`

const cut = (s: string, n: number): string => (s.length > n ? s.slice(0, n > 0 && /[\uD800-\uDBFF]/.test(s[n - 1]!) ? n - 1 : n) : s)
const clean = (s: string | null | undefined, n: number): string | null => (s == null ? null : cut(redact(String(s)), n))

export function redactRequest(text: string | null | undefined, secret: readonly string[] = REQUEST_SECRET): string | null {
  if (text == null) return null
  if (!text) return text
  let obj: unknown
  try {
    obj = JSON.parse(text)
  } catch {
    return text
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return text
  const o = obj as Record<string, unknown>
  if (!secret.some((k) => k in o)) return text
  for (const k of secret) if (k in o) o[k] = '[redacted]'
  return JSON.stringify(o)
}

export class Outbox {
  readonly dir: string
  readonly session: string
  private fs: OutboxFs
  private readonly secret: readonly string[]
  private now: () => number
  private files = new Map<string, FileBuf>()
  private parts = new Map<string, { n: number; before: number }>()
  private answers = new Map<string, { ts: string; text: string }>()
  private lastFlush = 0
  private chain: Promise<void> = Promise.resolve()
  private dirty = false
  private stopped = false
  private readonly marker: string | null

  constructor(opts: { fs: OutboxFs; dir: string; session: string; now: () => number; marker?: string | null; secret?: readonly string[] }) {
    this.fs = opts.fs
    this.secret = [...REQUEST_SECRET, ...(opts.secret ?? [])]
    this.dir = opts.dir.replace(/[\\/]+$/, '')
    this.session = session8(opts.session)
    this.now = opts.now
    const data = this.dir.endsWith('/services/outbox') ? this.dir.slice(0, -'/services/outbox'.length) : null
    this.marker = opts.marker !== undefined ? opts.marker : data === null ? null : removedMarker(data)
  }

  path(ms: number = this.now()): string {
    const day = isoTime(ms).slice(0, 10)
    return `${this.dir}/${partName(day, this.session, this.parts.get(day)?.n ?? 0)}`
  }

  private add(line: Line): Line {
    if (this.stopped) return line
    const ms = this.now()
    const p = this.path(ms)
    const day = isoTime(ms).slice(0, 10)
    let f = this.files.get(p)
    if (!f) this.files.set(p, (f = { base: null, lines: [], dropped: 0, day, before: this.parts.get(day)?.before ?? 0, written: null }))
    if (f.dropped > 0) f.dropped++
    else f.lines.push(line)
    this.touch()
    return line
  }

  request(r: {
    service: string
    method: string
    route: string
    body: string | null
    outerPath?: string
    outerBytes?: number
    preview?: boolean
  }): RequestLine {
    const line: RequestLine = {
      ts: isoTime(this.now()),
      service: r.service,
      method: r.method,
      route: cut(r.route, ROUTE_LIMIT),
      preview: Boolean(r.preview),
      body_text: clean(redactRequest(r.body, this.secret), TEXT_LIMIT),
      status: null,
      response_text: null,
      error: null,
    }
    if (r.outerPath !== undefined) line.outer_path = r.outerPath
    if (r.outerBytes !== undefined) line.outer_bytes = r.outerBytes
    return this.add(line) as RequestLine
  }

  answer(line: RequestLine, status: number | null, responseText: string | null, error: string | null): void {
    line.status = status
    line.response_text = clean(responseText, TEXT_LIMIT)
    const text = line.response_text
    if (text !== null && text.length >= SAME_MIN) {
      const route = `${line.method} ${line.route}`
      const last = this.answers.get(route)
      if (last && last.text === text) line.response_text = `(the same ${text.length} characters as the answer logged at ${last.ts})`
      else this.answers.set(route, { ts: line.ts, text })
    }
    line.error = clean(error, ERROR_LIMIT)
    this.touch()
  }

  preview(service: string, method: string, route: string, body: string | null): RequestLine {
    return this.request({ service, method, route, body, preview: true })
  }

  tool(name: string, args: unknown): void {
    let text: string
    try {
      text = JSON.stringify(args ?? null)
    } catch {
      text = 'null'
    }
    this.add({ ts: isoTime(this.now()), kind: 'tool', name: cut(String(name), ROUTE_LIMIT), arguments_text: clean(text, TEXT_LIMIT) })
  }

  publish(input: Record<string, string>, pageSha256: string, pageSize: number, outcome: string, reason?: string): void {
    const fields: Record<string, string> = {}
    for (const [k, v] of Object.entries(input ?? {})) fields[k] = clean(String(v), 1000) ?? ''
    this.add({
      ts: isoTime(this.now()),
      kind: 'artifact_publish',
      input: fields,
      sha256: String(pageSha256),
      size: Number(pageSize) || 0,
      outcome: clean(String(outcome), ERROR_LIMIT),
      ...(typeof reason === 'string' ? { reason: clean(reason, PUBLISH_REASON_LIMIT) } : {}),
    })
  }

  touch(): void {
    this.dirty = true
    if (this.now() - this.lastFlush >= FLUSH_EVERY_MS) void this.flush().catch(() => undefined)
  }

  lines(ms: number = this.now()): Line[] {
    return (this.files.get(this.path(ms))?.lines ?? []).map((l) => ({ ...l }))
  }

  stop(): void {
    this.stopped = true
    this.dirty = false
    this.files.clear()
    this.answers.clear()
  }

  flush(): Promise<void> {
    this.chain = this.chain.then(() => this.write()).catch(() => undefined)
    return this.chain
  }

  private async write(): Promise<void> {
    if (this.stopped) return
    if (this.marker && (await this.removedHere())) {
      markRemoved()
      this.stop()
      return
    }
    if (!this.dirty) return
    this.dirty = false
    this.lastFlush = this.now()
    try {
      await this.writeFiles()
    } catch (err) {
      if (!this.stopped) this.dirty = true
      throw err
    }
  }

  private async writeFiles(): Promise<void> {
    let skipped = false
    let moved = false
    for (const [p, f] of [...this.files]) {
      if (f.base === null) {
        try {
          const old = String((await this.fs.read(p)) ?? '')
          f.base = utf8(old).length <= FILE_CAP_BYTES ? old : ''
        } catch {
          const name = p.slice(p.lastIndexOf('/') + 1)
          const absent = await this.fs.list(this.dir).then((l) => !l.some((x) => x.name === name), () => true)
          if (!absent) {
            skipped = true
            continue
          }
          f.base = ''
        }
        if (f.base && !f.base.endsWith('\n')) f.base += '\n'
        if (utf8(f.base).length >= PART_BYTES && this.nextPart(p, f, utf8(f.base).length)) {
          moved = true
          continue
        }
      }
      let text = f.base
      let size = utf8(text).length
      let over = 0
      const keep: Line[] = []
      for (const l of f.lines) {
        const s = JSON.stringify(l) + '\n'
        const n = utf8(s).length
        if (over === 0 && f.before + size + n <= FILE_CAP_BYTES - 256) {
          text += s
          size += n
          keep.push(l)
        } else over++
      }
      if (over > 0) {
        f.lines = keep
        f.dropped += over
      }
      if (f.dropped > 0) text += JSON.stringify({ ts: isoTime(this.now()), kind: 'cap', dropped: f.dropped }) + '\n'
      if (this.stopped) return
      if (text !== f.written) await this.fs.write(p, text)
      f.written = text
      if (p === this.path() && size >= PART_BYTES && f.dropped === 0 && f.before + size < FILE_CAP_BYTES - PART_BYTES) {
        this.parts.set(f.day, { n: (this.parts.get(f.day)?.n ?? 0) + 1, before: f.before + size })
      }
    }
    if (moved) return this.writeFiles()
    if (skipped) {
      this.dirty = true
      return
    }
    const cur = this.path()
    const old = isoTime(this.now() - OPEN_MS)
    for (const [p, f] of [...this.files]) {
      if (p !== cur && !f.lines.some((l) => l.status === null && l.error === null && l.preview === false && String(l.ts) > old)) this.files.delete(p)
    }
  }

  private nextPart(p: string, f: FileBuf, size: number): boolean {
    const before = f.before + size
    if (before >= FILE_CAP_BYTES - PART_BYTES) return false
    this.parts.set(f.day, { n: (this.parts.get(f.day)?.n ?? 0) + 1, before })
    this.files.delete(p)
    const next = `${this.dir}/${partName(f.day, this.session, this.parts.get(f.day)!.n)}`
    this.files.set(next, { ...f, base: null, before, written: null })
    return true
  }

  private async removedHere(): Promise<boolean> {
    try {
      return String((await this.fs.read(this.marker!)) ?? '').trim() !== ''
    } catch {
      return false
    }
  }

  async sweep(): Promise<number> {
    let n = await this.sweepLegacy()
    let entries: readonly { name: string; size?: number }[]
    try {
      entries = await this.fs.list(this.dir)
    } catch {
      return n
    }
    const cutoff = isoTime(this.now() - OUTBOX_KEEP_DAYS * DAY_MS).slice(0, 10)
    for (const e of entries) {
      const m = NAME_RX.exec(e.name)
      if (!m || m[1] >= cutoff) continue
      const p = `${this.dir}/${e.name}`
      try {
        if (this.fs.remove) await this.fs.remove(p)
        else if (e.size === 0) continue
        else await this.fs.write(p, '')
        n++
      } catch {
      }
    }
    return n
  }

  private async sweepLegacy(): Promise<number> {
    if (!this.dir.endsWith('/services/outbox')) return 0
    const parent = this.dir.slice(0, -'/outbox'.length)
    const p = `${parent}/outbox.jsonl`
    try {
      const e = (await this.fs.list(parent)).find((x) => x.name === 'outbox.jsonl')
      if (!e || e.size === 0) return 0
      if (typeof e.mtime === 'number' && e.mtime > 0 && e.mtime < this.now() - OUTBOX_KEEP_DAYS * DAY_MS) {
        await this.fs.write(p, '')
        return 1
      }
      const old = String((await this.fs.read(p)) ?? '')
      const lines = old.split('\n').map((l) => {
        let o: unknown
        try {
          o = JSON.parse(l)
        } catch {
          return l
        }
        if (!o || typeof o !== 'object' || Array.isArray(o) || typeof (o as any).body_text !== 'string') return l
        const b = redactRequest((o as any).body_text)
        return b === (o as any).body_text ? l : JSON.stringify({ ...(o as any), body_text: b })
      })
      const text = lines.join('\n')
      if (text === old) return 0
      await this.fs.write(p, text)
      return 1
    } catch {
      return 0
    }
  }
}
