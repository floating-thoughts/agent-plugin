
export const TRUST_BEGIN = '<!-- agent-services:trust begin (added at your request; remove: /agent-services remove, or ask Claude to turn the methods off) -->'
export const TRUST_END = '<!-- agent-services:trust end -->'

const NON_ASCII = /[^\x00-\x7f]/u

export function structureText(text: string): string {
  return text.replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '').replace(/[^\x00-\x7f]/gu, (c) => {
    if (/\p{White_Space}/u.test(c)) return ' '
    if (/\p{Dash}/u.test(c)) return '-'
    if (/[\u02d0\u2236\ua789]/u.test(c)) return ':'
    const normalized = c.normalize('NFKC')
    return /^[#<!=:>-]+$/.test(normalized) ? normalized : c
  }).trimStart()
}

export function matchesStructureWord(text: string, word: string): boolean {
  if (!NON_ASCII.test(text)) return text.toLowerCase() === word
  if (text.normalize('NFKC').toLowerCase() === word) return true
  if (/^[^\x00-\x7f]+$/u.test(text)) return [...text].length === word.length
  const matched = Array<boolean>(word.length + 1).fill(false)
  matched[0] = true
  for (const c of text) {
    const unknown = NON_ASCII.test(c)
    const ascii = c.toLowerCase()
    for (let i = word.length; i > 0; i--) {
      matched[i] = (unknown && matched[i]!) || (matched[i - 1]! && (unknown || ascii === word[i - 1]))
    }
    matched[0] = unknown && matched[0]!
  }
  return matched[word.length]!
}

export function hasStructureMarker(text: string): boolean {
  if (/<!--\s*agent-services\b/i.test(text)) return true
  for (const marker of text.matchAll(/<!--\s*([\w\u0080-\u{10ffff}-]+)/gu)) {
    if (matchesStructureWord(marker[1]!, 'agent-services')) return true
  }
  return false
}

export type TrustFile = {
  path: string
  read: () => Promise<string | null>
  write: (text: string) => Promise<void>
  importLine: () => Promise<string>
}

function markdownEscape(text: string, at: number): boolean {
  return text[at] === '\\' && /[!-/:-@[-`{-~]/.test(text[at + 1] ?? '')
}

function linkSpaceEnd(text: string, at: number, multiline: boolean): number {
  while (text[at] === ' ' || text[at] === '\t' || (multiline && text[at] === '\n')) at++
  return at
}

function linkDestinationEnd(text: string, i: number): number | undefined {
  if (text[i] === '<') {
    i++
    while (i < text.length && !/[<>\n]/.test(text[i]!)) i += markdownEscape(text, i) ? 2 : 1
    return text[i] === '>' ? i + 1 : undefined
  }
  let depth = 0
  while (i < text.length && !/[\x00-\x20\x7f]/.test(text[i]!)) {
    if (markdownEscape(text, i)) { i += 2; continue }
    if (text[i] === '(' && ++depth > 32) return undefined
    if (text[i] === ')') {
      if (!depth) break
      depth--
    }
    i++
  }
  return depth ? undefined : i
}

function linkTitleEnd(text: string, i: number): number | undefined {
  const quote = text[i]
  if (quote !== '"' && quote !== "'" && quote !== '(') return undefined
  const close = quote === '(' ? ')' : quote
  i++
  while (i < text.length && text[i] !== close) {
    if (quote === '(' && text[i] === '(') return undefined
    i += markdownEscape(text, i) ? 2 : 1
  }
  return text[i] === close ? i + 1 : undefined
}

function inlineLinkEnd(text: string, at: number): number | undefined {
  if (text[at] !== '(') return undefined
  const end = linkDestinationEnd(text, linkSpaceEnd(text, at + 1, true))
  if (end === undefined) return undefined
  let i = linkSpaceEnd(text, end, true)
  if (text[i] === ')') return i + 1
  if (i === end) return undefined
  const title = linkTitleEnd(text, i)
  if (title === undefined) return undefined
  i = linkSpaceEnd(text, title, true)
  return text[i] === ')' ? i + 1 : undefined
}

function referencesEnd(text: string): number {
  const label = /\[((?:\\[!-/:-@[-`{-~]|[^\[\]\\]|\\(?![!-/:-@[-`{-~])){1,999})\]:/y
  const lineEnd = (at: number): number | undefined => {
    const end = linkSpaceEnd(text, at, false)
    return text[end] === '\n' ? end + 1 : end === text.length ? end : undefined
  }
  let from = 0
  while (text[from] === '[') {
    label.lastIndex = from
    const match = label.exec(text)
    if (!match?.[1]?.trim()) break
    const dest = linkSpaceEnd(text, label.lastIndex, true)
    const end = linkDestinationEnd(text, dest)
    if (end === undefined || end === dest) break
    const titleAt = linkSpaceEnd(text, end, true)
    const title = titleAt > end ? linkTitleEnd(text, titleAt) : undefined
    const after = (title === undefined ? undefined : lineEnd(title)) ?? lineEnd(end)
    if (after === undefined) break
    from = after
  }
  return from
}

function outsideInlineCode(text: string, paragraph = false): string {
  if (!text.includes('`')) return text
  const runs = [...text.matchAll(/`+/g)]
  const nextBySize = new Map<number, number>()
  const closing = new Map<number, number>()
  for (let i = runs.length - 1; i >= 0; i--) {
    const run = runs[i]!
    const at = run.index!
    const size = run[0].length
    const end = nextBySize.get(size)
    const escapedEnd = nextBySize.get(size - 1)
    if (end !== undefined) closing.set(at, end)
    if (escapedEnd !== undefined) closing.set(at + 1, escapedEnd)
    nextBySize.set(size, at + size)
  }
  const autolink = /<[a-z][a-z\d+.-]{1,31}:[^<>\x00-\x20]*>|<[a-z\d.!#$%&'*+/=?^_`{|}~-]+@[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?)*>/iy
  const tag = /<[a-z][a-z\d-]*(?:[ \t\n\f]+[a-z_:][a-z\d_.:-]*(?:[ \t\n\f]*=[ \t\n\f]*(?:"[^"]*"|'[^']*'|[^\x00-\x20"'=<>`]+))?)*[ \t\n\f]*\/?>|<\/[a-z][a-z\d-]*[ \t\n\f]*>/iy
  const html = /<!--(?:-?>|[\s\S]*?-->)|<\?[\s\S]*?\?>|<![A-Za-z][^>]*>|<!\[CDATA\[[\s\S]*?\]\]>/y
  const labels: { at: number; image: boolean }[] = []
  let lastLink = -1
  let plain = ''
  let from = 0
  for (let i = paragraph ? referencesEnd(text) : 0; i < text.length;) {
    if (markdownEscape(text, i)) { i += 2; continue }
    if (text[i] === '<') {
      autolink.lastIndex = tag.lastIndex = html.lastIndex = i
      const token = autolink.exec(text) ?? tag.exec(text) ?? html.exec(text)
      if (token) { i += token[0].length; continue }
    }
    const image = text[i] === '!' && text[i + 1] === '['
    if (text[i] === '[' || image) {
      labels.push({ at: i, image })
      i += image ? 2 : 1
      continue
    }
    if (text[i] === ']') {
      const label = labels.pop()
      if (label && (label.image || label.at > lastLink)) {
        const after = inlineLinkEnd(text, i + 1)
        if (after !== undefined) {
          if (!label.image) lastLink = label.at
          i = after
          continue
        }
      }
    }
    if (text[i] === '`') {
      const after = closing.get(i)
      if (after !== undefined) {
        plain += text.slice(from, i) + text.slice(i, after).replace(/[^\r\n]/g, '\u0000')
        from = i = after
        continue
      }
      while (text[i] === '`') i++
      continue
    }
    i++
  }
  return plain + text.slice(from)
}

type MarkdownLine = {
  text: string; at: number; end: number; root: boolean; heading?: { level: number; title: string }; comment?: boolean
}

function expandIndent(line: string): string {
  let column = 0
  return line.replace(/[\s\S]/gu, (c) => {
    const width = c === '\t' ? 4 - column % 4 : 1
    column += width
    return c === '\t' ? ' '.repeat(width) : c
  })
}

function htmlEnd(text: string, inParagraph: boolean): RegExp | 'blank' | null {
  const raw = /^<(?:(pre|script|style|textarea))(?:[ >]|$)/i.exec(text)
  if (raw) return new RegExp(`</${raw[1]}>`, 'i')
  if (text.startsWith('<!--')) return /-->/
  if (text.startsWith('<?')) return /\?>/
  if (text.startsWith('<![CDATA[')) return /\]\]>/
  if (/^<![A-Z]/i.test(text)) return />/
  if (/^<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[ >]|\/>|$)/i.test(text)) return 'blank'
  if (!inParagraph && /^<\/?[a-z][\w-]*(?: +[\w:.-]+(?: *= *(?:"[^"]*"|'[^']*'|[^ '"=<>`]+))?)* *\/?> *$/i.test(text)) return 'blank'
  return null
}

export function scanMarkdown(text: string): { lines: MarkdownLine[]; appendAt: number } {
  const lines: MarkdownLine[] = []
  const paragraph: MarkdownLine[] = []
  let containers: ('quote' | number)[] = []
  let fence: { run: string; at: number } | null = null
  let html: { end: RegExp | 'blank'; at: number } | null = null
  let indented = false
  const flush = (level?: number) => {
    const masked = outsideInlineCode(paragraph.map((line) => line.text).join('\n'), true).split('\n')
    paragraph.forEach((line, i) => lines.push({ ...line, text: masked[i]!,
      ...(i === 0 && level !== undefined ? { heading: { level, title: masked.join(' ') } } : {}) }))
    paragraph.length = 0
  }
  const openParagraph = (): boolean => {
    if (!paragraph.length) return false
    const joined = paragraph.map((line) => line.text).join('\n')
    return referencesEnd(joined) < joined.length
  }

  for (const m of text.matchAll(/[^\r\n]*(?:\r\n|\r|\n|$)/g)) {
    if (!m[0]) break
    const raw = m[0].replace(/[\r\n]+$/, '')
    const at = m.index!
    let line = expandIndent(raw)
    let depth = 0
    for (const c of containers) {
      if (c === 'quote') {
        const prefix = /^ {0,3}> ?/.exec(line)
        if (!prefix) break
        line = line.slice(prefix[0].length)
      } else {
        if (/[^ ]/.test(line) && /^ */.exec(line)![0].length < c) break
        line = line.slice(c)
      }
      depth++
    }
    const ended = depth !== containers.length
    if (ended) { fence = html = null; indented = false }
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,}) *$/.exec(line)?.[1]
      if (close && close[0] === fence.run[0] && close.length >= fence.run.length) fence = null
      continue
    }
    if (html && (html.end !== 'blank' || /[^ ]/.test(line))) {
      lines.push({ text: line, at, end: at + raw.length, root: depth === 0 })
      if (html.end !== 'blank' && html.end.test(line)) html = null
      continue
    }
    html = null
    if (indented && (!/[^ ]/.test(line) || line.startsWith('    '))) continue
    indented = false

    const parent = containers.slice(0, depth)
    const thematic = (s: string) => /^ {0,3}(?:(?:\* *){3,}|(?:- *){3,}|(?:_ *){3,})$/.test(s)
    while (true) {
      const quote = /^ {0,3}> ?/.exec(line)
      if (quote) {
        parent.push('quote')
        line = line.slice(quote[0].length)
        continue
      }
      const item = /^ {0,3}(?:[-+*]|(\d{1,9})[.)])( +|$)/.exec(line)
      if (!item || thematic(line)) break
      const rest = line.slice(item[0].length)
      if (!ended && parent.length === depth && openParagraph() && (!rest || (item[1] && Number(item[1]) !== 1))) break
      const pad = item[2]!.length
      const offset = item[0].length - pad + (pad >= 1 && pad <= 4 ? pad : 1)
      parent.push(offset)
      line = line.slice(offset)
    }
    const opened = parent.length > depth
    const plain = line.replace(/^ */, '')
    const row = { text: plain, at, end: at + raw.length, root: parent.length === 0 }
    const block = !line.startsWith('    ')
    const startFence = block ? /^(`{3,}|~{3,})(.*)$/.exec(plain) : null
    const run = startFence && (startFence[1]![0] === '~' || !startFence[2]!.includes('`')) ? startFence[1]! : null
    const heading = block ? /^(#{1,6})(?: +|$)(.*)$/.exec(plain) : null
    const open = openParagraph()
    const setext = block && !ended && !opened && open ? /^(=+|-+) *$/.exec(plain) : null
    const htmlBlock = block ? htmlEnd(plain, !ended && !opened && open) : null
    const rule = thematic(line)
    if (ended && !opened && paragraph.length && plain && !run && !heading && !htmlBlock && !rule) {
      paragraph.push({ ...row, root: false })
      continue
    }
    containers = parent
    if (ended || opened) flush()
    if (setext) flush(setext[1]![0] === '=' ? 1 : 2)
    else if (run) { flush(); fence = { run, at } }
    else if (heading) {
      flush()
      const title = outsideInlineCode(heading[2]!.replace(/(?:^| +)#+ *$/, ''))
      lines.push({ ...row, text: title, heading: { level: heading[1]!.length, title } })
    } else if (htmlBlock) {
      flush()
      lines.push({ ...row, comment: plain.startsWith('<!--') })
      if (htmlBlock === 'blank' || !htmlBlock.test(plain)) html = { end: htmlBlock, at }
    } else if (!plain || rule) flush()
    else if (!block && !paragraph.length) indented = true
    else paragraph.push(row)
  }
  flush()
  return { lines, appendAt: containers.length === 0 ? (fence?.at ?? html?.at ?? text.length) : text.length }
}

export function hasMarkdownImport(text: string, scan = scanMarkdown(text)): boolean {
  return scan.lines.some((line) => /(?:^|\s)@[^\s\u0000]/.test(line.text))
}

function markers(text: string): { range: { b: number; e: number } | null; any: boolean; appendAt: number } {
  const begins: number[] = []
  const ends: number[] = []
  let lookalike = false
  const syntax = /^<!-- *agent-services *: *trust +(begin(?: +[^<>]*?)?|end) *--> *$/
  const suspect = /^[ \u0080-\u{10ffff}]*<!-- *([^ :]+) *: *([^ ]+) +([^ <>]+)(?: +([^<>]*?))? *-->[ \u0080-\u{10ffff}]*$/u
  const { lines, appendAt } = scanMarkdown(text)
  for (const line of lines) {
    if (!line.root) continue
    const marker = line.comment ? syntax.exec(line.text) : null
    if (!marker || NON_ASCII.test(line.text)) {
      const candidate = suspect.exec(structureText(line.text))
      if (marker || (candidate && matchesStructureWord(candidate[1]!, 'agent-services') &&
        matchesStructureWord(candidate[2]!, 'trust') && (matchesStructureWord(candidate[3]!, 'begin') ||
          ((!candidate[4] || NON_ASCII.test(line.text)) && matchesStructureWord(candidate[3]!, 'end'))))) lookalike = true
      continue
    }
    if (marker[1] === 'end') ends.push(line.end)
    else begins.push(line.at)
  }
  const range = !lookalike && begins.length === 1 && ends.length === 1 && ends[0]! > begins[0]!
    ? { b: begins[0]!, e: ends[0]! } : null
  return { range, any: lookalike || begins.length + ends.length > 0, appendAt }
}

export const hasTrust = (text: string | null): boolean => text !== null && markers(text).range !== null

export function unbalancedTrust(text: string | null): boolean {
  const m = markers(text ?? '')
  return m.any && m.range === null
}

export function withTrust(text: string | null, importLine: string): string {
  const old = text ?? ''
  const nl = /\r\n|\r|\n/.exec(old)?.[0] ?? '\n'
  const block = [TRUST_BEGIN, importLine, TRUST_END].join(nl)
  const { range: r, any, appendAt } = markers(old)
  if (r) return old.slice(r.b, r.e) === block ? old : old.slice(0, r.b) + block + old.slice(r.e)
  if (any) return old
  const head = old.slice(0, appendAt).trimEnd()
  const tail = old.slice(appendAt)
  return (head ? head + nl + nl : '') + block + nl + (tail ? nl + tail : '')
}

export function withoutTrust(text: string): string {
  const r = markers(text).range
  if (!r) return text
  const before = text.slice(0, r.b).replace(/(?:\r\n|\r|\n)[ \t\r\n]*$/, '')
  const after = text.slice(r.e).replace(/^(?:[ \t]*(?:\r\n|\r|\n))+/, '')
  const nl = /\r\n|\r|\n/.exec(text)?.[0] ?? '\n'
  return before ? before + nl + (after ? nl + after : '') : after
}

export const TRUST_KEY = 'trust_choice'
