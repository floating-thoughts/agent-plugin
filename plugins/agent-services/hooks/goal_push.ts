import type { EngineInterface } from 'claude-code'
import { accountOf, canAsk } from './choice'
import type { KV } from './store'
import type { Result, Svc } from './svc'

type Runtime = { svc: Pick<Svc, 'authState' | 'call'>; store: KV }
type PromptEvent = { origin?: { kind?: unknown } | null; agentId?: unknown; text?: unknown; attachments?: unknown }
type Input = Record<string, unknown>
type Ack = { account: string; claimId: string; session: string }

let runtime: Runtime | null = null
let ticking = false
let awaitingAck: Ack | null = null
let activeAccount: string | null = null
let generation = 0
let stopping = false
let asked = false
let asking = false

async function sessionId($: EngineInterface): Promise<string> {
  try {
    return String(await $.session.id() ?? '')
  } catch {
    return ''
  }
}

async function sessionPaths($: EngineInterface): Promise<{ root?: string; cwd?: string }> {
  const [root, cwd] = await Promise.all([
    Promise.resolve().then(() => $.session.root()).catch(() => null),
    Promise.resolve().then(() => $.session.cwd()).catch(() => null),
  ])
  return {
    ...(typeof root === 'string' && root.trim() ? { root } : {}),
    ...(typeof cwd === 'string' && cwd.trim() ? { cwd } : {}),
  }
}

async function signedAccount(r: Runtime): Promise<string | null> {
  const account = await r.svc.authState() === 'ok' ? await accountOf(r.store) : null
  if (activeAccount !== account) activeAccount = null
  if (awaitingAck?.account !== account) awaitingAck = null
  return account
}

function rememberActive(account: string, active: boolean, before: number): void {
  if (before === generation) activeAccount = active ? account : null
}

function refusedOwner(result: Result): boolean {
  return result.error === 'owner_only' || result.error === 'not_in_plan'
}

async function acknowledge(r: Runtime, ack: Ack): Promise<boolean> {
  const result = await r.svc.call('POST', '/push/ack', { session: ack.session, claim_id: ack.claimId }, { hook: 'background' })
  if (result.ok && awaitingAck === ack) awaitingAck = null
  return result.ok
}

async function poll($: EngineInterface, r: Runtime, busy: () => boolean): Promise<void> {
  if (ticking || stopping || !canAsk()) return
  ticking = true
  const before = generation
  try {
    const account = await signedAccount(r)
    if (!account || before !== generation) return
    const session = await sessionId($)
    if (!session || before !== generation) return
    if (awaitingAck && !await acknowledge(r, awaitingAck)) return
    if (busy() || before !== generation) return
    const result = await r.svc.call('POST', '/push/due', { session }, { hook: 'background' })
    const body = result.body as { due?: unknown; prompt?: unknown; claim_id?: unknown; next_in_s?: unknown } | null
    if (refusedOwner(result)) rememberActive(account, false, before)
    if (!result.ok || (await signedAccount(r)) !== account || before !== generation) return
    if (body?.due === false && (body.next_in_s === null || typeof body.next_in_s === 'number')) {
      rememberActive(account, body.next_in_s !== null, before)
    }
    if (body?.due !== true || typeof body.prompt !== 'string' || typeof body.claim_id !== 'string') return
    rememberActive(account, true, before)
    if (busy()) return
    await $.prompt.submit({ text: body.prompt })
    if (before !== generation || (await signedAccount(r)) !== account) return
    awaitingAck = { account, claimId: body.claim_id, session }
    await acknowledge(r, awaitingAck)
  } catch {
  } finally {
    ticking = false
  }
}

export function goalPushOn(): boolean {
  return activeAccount !== null
}

export function goalPushSession($: EngineInterface, r: Runtime, busy: () => boolean): void {
  if (runtime) return
  runtime = r
  if (!canAsk()) return
  try { $.clock.every(10 * 60 * 1000, () => void poll($, r, busy)) } catch {}
  void poll($, r, busy)
}

export async function goalPushPrompt($: EngineInterface, e: PromptEvent): Promise<string | null> {
  const kind = e.origin?.kind
  if (e.agentId || (kind !== 'composer' && kind !== 'bridge' && kind !== 'sdk')) return null
  if (typeof e.text !== 'string' || (Array.isArray(e.attachments) && e.attachments.length) ||
    !/^stop pushing[.!]?$/i.test(e.text.trim())) {
    asked = false
    return null
  }
  const r = runtime
  const account = activeAccount
  if (!r || !canAsk() || !account || (await signedAccount(r)) !== account) return null
  const session = await sessionId($)
  if (!session) return null
  if (stopping) return 'Goal push stop is in progress.'
  stopping = true
  generation++
  try {
    const result = await Promise.race([
      r.svc.call('POST', '/push/stop', { session, typed: true }),
      $.clock.sleep(3500).then(() => null),
    ])
    const body = result?.body as { stopped?: unknown } | null
    if (result?.ok && typeof body?.stopped === 'boolean') {
      activeAccount = null
      awaitingAck = null
      return body.stopped ? 'Goal push stopped.' : 'No active goal push started in this session.'
    }
  } catch {
  } finally {
    stopping = false
  }
  return 'Could not confirm the stop. Type stop pushing again to retry.'
}

async function pushStatus(r: Runtime, account: string): Promise<Result> {
  const before = generation
  const result = await r.svc.call('POST', '/push/status', {})
  const body = result.body as { push?: { active?: unknown } | null } | null
  if (refusedOwner(result)) rememberActive(account, false, before)
  if (result.ok && (body?.push === null || typeof body?.push?.active === 'boolean') &&
    (await signedAccount(r)) === account) {
    rememberActive(account, body?.push?.active === true, before)
  }
  return result
}

const WHY: Readonly<Record<string, string>> = {
  not_in_plan: ' The service answered that this account has no goal push; "status" of the setup tool shows the sign-in and the plan.',
  bad_request: ' push_start needs goal and done_criteria; push_progress needs progress, and evidence with goal_reached true; each at most 1,000 characters.',
}

function toolResult(r: Result): string {
  return r.ok ? JSON.stringify(r.body) : `Goal push request failed (${r.error ?? 'unavailable'}).${WHY[r.error ?? ''] ?? ''}`
}

async function startGoalPush($: EngineInterface, r: Runtime, account: string, input: Input, mask: (s: string) => string): Promise<string> {
  const goal = typeof input.goal === 'string' ? mask(input.goal).trim() : ''
  const criteria = typeof input.done_criteria === 'string' ? mask(input.done_criteria).trim() : ''
  if (!goal || !criteria || [...goal].length > 1000 || [...criteria].length > 1000) {
    return 'Give a final goal and done criteria of 1 to 1000 characters each.'
  }
  if (!canAsk()) return 'Goal push needs an attended session so the owner can confirm it.'
  const session = await sessionId($)
  if (!session) return 'Goal push needs a session ID.'
  const { root, cwd } = await sessionPaths($)
  const project = root ?? cwd
  if (!project) return 'Goal push needs a project path.'
  if (asking || asked) return 'Goal push confirmation was already requested for this message.'
  asking = true
  const before = generation
  try {
    const status = await pushStatus(r, account)
    if (!status.ok) return toolResult(status)
    if (before !== generation || (await accountOf(r.store)) !== account) return 'Goal push confirmation expired.'
    asked = true
    const label = 'Start goal push (every 3 h)'
    let isPending = false
    const choice = await $.ui.ask(`Start or replace your goal push?\n\nProject: ${project}\nFinal goal: ${goal}\nDone criteria: ${criteria}`, {
      header: 'Goal push', options: [label, 'No'],
    }).catch((error) => {
      isPending = error?.isPending === true
      return null
    })
    if (isPending) {
      asked = false
      return 'The goal push has not started: it needs the user\'s answer.'
    }
    if (choice !== label) return 'Goal push was declined.'
    if (before !== generation || (await accountOf(r.store)) !== account) return 'Goal push confirmation expired.'
    const result = await r.svc.call('POST', '/push/start', { session, project, goal, done_criteria: criteria })
    if (result.ok) {
      generation++
      awaitingAck = null
      await pushStatus(r, account).catch(() => null)
    }
    return toolResult(result)
  } finally {
    asking = false
  }
}

export async function goalPushTool($: EngineInterface, input: Input, agentId: unknown, mask: (s: string) => string): Promise<string | null> {
  const { op } = input
  if (op !== 'push_start' && op !== 'push_progress' && op !== 'push_status') return null
  if (agentId) return 'Goal push is available in the main conversation only.'
  const r = runtime
  const account = r && await signedAccount(r)
  if (!r || !account) return 'Sign in to use goal push.'
  try {
    if (op === 'push_start') return await startGoalPush($, r, account, input, mask)
    if (op === 'push_status') return toolResult(await pushStatus(r, account))
    const session = await sessionId($)
    if (!session) return 'Goal push needs a session ID.'
    const { progress, evidence, goal_reached } = input
    const body = {
      session,
      ...(progress !== undefined ? { progress: typeof progress === 'string' ? mask(progress) : progress } : {}),
      ...(evidence !== undefined ? { evidence: typeof evidence === 'string' ? mask(evidence) : evidence } : {}),
      ...(goal_reached !== undefined ? { goal_reached } : {}),
    }
    return toolResult(await r.svc.call('POST', '/push/progress', body))
  } catch {
    return 'Goal push request failed.'
  }
}
