import type { EngineInterface } from 'claude-code'
import { engineStore } from './store'
import { dataDir, engineDirs } from './engine_env'
import { dataDirAllowed, isRemoved } from './remove'
import { uploadOn } from './choice'
import { localDayMs, money } from './pyfmt'
import { receiptFacts, type Fact, type Scope } from './receipt'

function time(at: number): string {
  const d = new Date(at)
  return localDayMs(at) + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0')
}

function fact([at, kind, n]: Fact): string {
  const plural = n === 1 ? '' : 's'
  const text = {
    steps: 'It tried to stop with ' + n + ' step' + plural + ' left and was sent back to finish.',
    jobs: 'It tried to stop with ' + n + ' job' + plural + ' still running and was sent back to wait for the result.',
    failures: 'It tried to finish without mentioning that ' + (n === 1 ? 'a step' : n + ' steps') + ' had failed, and was sent back.',
    stopped: 'A run was stuck and was stopped.',
    restarted: 'A run was stuck and was started again.',
    repeat: 'It was about to publish or send something a second time and was stopped.',
    risky: 'It tried to run a risky command and was refused.',
    restored: 'One of your messages was kept when the conversation was shortened.',
    cheaper: 'A routine job ran on a cheaper model.',
  }
  return time(at) + '  ' + text[kind]
}

function summary(rows: Fact[], scope: Scope) {
  const title = 'What we caught for you \u00b7 ' + ({ session: 'This session', today: 'Today', week: 'Last seven days' })[scope]
  const runs = rows.filter(r => r[1] === 'cheaper')
  const stops = rows.filter(r => r[1] === 'repeat' || r[1] === 'risky').length
  const messages = rows.filter(r => r[1] === 'restored').length
  const work = rows.length - runs.length - stops - messages
  const counts = [
    [runs.length, 'routine job' + (runs.length === 1 ? '' : 's') + ' moved to a cheaper model'],
    [work, (work === 1 ? 'time' : 'times') + ' it stopped early or got stuck, and was put right'],
    [stops, 'risky or repeated action' + (stops === 1 ? '' : 's') + ' stopped'],
    [messages, 'of your messages kept when the chat was shortened'],
  ] as const
  const rank = ['repeat', 'risky', 'failures', 'steps', 'jobs', 'stopped', 'restarted', 'restored', 'cheaper']
  const best = rows.reduce<Fact | null>((a, b) => !a || rank.indexOf(b[1]) <= rank.indexOf(a[1]) ? b : a, null)
  const highlight = best ? fact(best) : 'Nothing had to be stopped ' +
    ({ session: 'this session.', today: 'today.', week: 'in the last seven days.' })[scope]
  let estimate = ''
  let figure = ''
  if (runs.length) {
    const net = runs.reduce((s, r) => s + (r[2] ?? 0), 0) / 1e6
    const amount = net && Math.abs(net) < 0.005 ? 'under $0.01' : money(Math.abs(net))
    const priced = !runs.some(r => r[2] === null)
    if (priced && net) figure = amount
    estimate = runs.some(r => r[2] === null) ? 'Cost unavailable for some runs. No total shown.' :
      (net < 0 ? 'Net loss of ' : net > 0 ? 'Net savings of ' : 'Net change of ') + amount +
      ' (est.) for these runs compared with the top model, counting no more than your main model would have cost.'
  }
  return { title, counts, highlight, estimate, figure, saved: !estimate.startsWith('Net loss'), closing: 'This lists what was caught, not everything that could go wrong.' }
}

function page(s: ReturnType<typeof summary>, rows: Fact[], note: string): string {
  const caught = new Map<string, number>()
  for (const r of rows) if (r[1] !== 'cheaper') caught.set(fact(r), (caught.get(fact(r)) ?? 0) + 1)
  const items = [...caught].reverse()
  const escape = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${escape(s.title)}</title>
<style>
:root{color-scheme:light dark;--paper:#f8f7f2;--ink:#192f32;--accent:#006558;--line:#a6bbb7}
@media(prefers-color-scheme:dark){:root{--paper:#102326;--ink:#f5faf6;--accent:#7ee1c8;--line:#486462}}
*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--ink);font:clamp(1rem,2.1vw,1.7rem)/1.4 system-ui,sans-serif}
main{max-width:58em;margin:auto;padding:clamp(1rem,5vw,4rem)}h1{font-size:1.5em;margin:.5em 0 1em}
dl{display:grid;grid-template-columns:repeat(4,1fr);gap:1em;margin:0}
dl div{border-top:2px solid var(--line);display:flex;flex-direction:column-reverse;justify-content:flex-end}
dd{white-space:nowrap;font-size:clamp(2.4rem,5vw,4.2rem);font-weight:650;color:var(--accent);margin:0;font-variant-numeric:tabular-nums}
dt{font-size:.8em}p{margin:1.5em 0}dl+p{margin:2em 0;font-size:1.2em}h2{font-size:1em;margin:2em 0 .5em}
ol{list-style:none;margin:0;padding:0;font-size:.85em}li{border-top:1px solid var(--line);padding:.55em 0;font-variant-numeric:tabular-nums}footer{font-size:.85em;border-top:1px solid var(--line);padding-top:1em}
.priced{grid-template-columns:1.5fr repeat(4,1fr)}
@media(max-width:44em){dl,.priced{grid-template-columns:repeat(2,1fr)}.priced div:first-child{grid-column:1/-1}}
</style></head><body><main><h1>${escape(s.title)}</h1>
<dl${s.figure ? ' class="priced"' : ''}>${s.figure ? `<div><dt>${s.saved ? 'saved' : 'extra cost'} (est.)</dt><dd>${escape(s.figure)}</dd></div>` : ''}${s.counts.map(([n, label]) => `<div><dt>${escape(label)}</dt><dd>${n}</dd></div>`).join('')}</dl>
<p>${escape(s.highlight)}</p>${items.length ? `<h2>What was caught</h2>
<ol>${items.slice(0, 12).map(([v, n]) => `<li>${escape(v)}${n > 1 ? ' (' + n + ' times)' : ''}</li>`).join('')}</ol>` : ''}
${items.length > 12 ? `<p>The latest 12 of ${items.length} entries are shown.</p>` : ''}${note ? `<p>${escape(note)}</p>` : ''}<footer>${s.closing}${s.estimate ? `<br>${escape(s.estimate)}` : ''}</footer>
</main></body></html>`
}

export async function receiptCommand($: EngineInterface, args: string[]): Promise<string> {
  try {
    if (isRemoved()) return 'Local receipts are off after removal.'
    const words = args.map(x => x.toLowerCase())
    const scope: Scope = words.includes('today') ? 'today' : words.includes('week') ? 'week' : 'session'
    const list = words.includes('list')
    const share = words.includes('share')
    if (words.length !== Number(scope !== 'session') + Number(list || share)) return 'Use /agent-services receipt [today | week] [list | share].'
    const store = engineStore($)
    const id = await $.session.id()
    if (!id) return 'The session could not be identified.'
    const { rows, limited, failed } = await receiptFacts(store, id, scope)
    if (failed && !rows.length) return 'The local receipt could not be read in full.'
    const s = summary(rows, scope)
    const note = [limited ? 'The local limit was reached. Only retained events are counted.' : '',
      failed ? 'Some local records were unavailable.' : ''].filter(Boolean).join(' ')
    const lines = [s.title, ...s.counts.map(([n, label]) => n + ' ' + label)]
    if (s.estimate) lines.push(s.estimate)
    if (!share) {
      if (!(await uploadOn(store))) lines.push('Savings record is off. Only local estimates are available.')
    }
    if (note) lines.push(note)
    if (list && rows.length) lines.push(...rows.map(fact))
    else lines.push(s.highlight)
    if (!share && !list) lines.push('See every event with /agent-services receipt list' + (scope === 'session' ? '' : ' ' + scope) + '.')
    lines.push(s.closing)
    if (share) {
      try {
        const dir = await dataDir($)
        const dirs = await engineDirs($)
        const root = dirs.home.replace(/\\/g, '/') + '/.agent-services'
        const own = dir.startsWith(root + '/') && /^[a-z-]+$/.test(dir.slice(root.length + 1))
        if (!own && !dataDirAllowed(dir, dirs.configDir)) throw Error('outside plugin data')
        const path = dir + '/receipt/index.html'
        await $.fs.write(path, page(s, rows, note))
        const location = dir.startsWith(root) ? '~/.agent-services' + dir.slice(root.length) : 'Plugin data folder'
        lines.push('', 'Local page', location + '/receipt/index.html')
      } catch { lines.push('', 'The local page could not be saved.') }
    }
    return lines.join('\n')
  } catch { return 'The local receipt could not be read.' }
}
