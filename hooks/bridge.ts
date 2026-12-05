// Plugin <-> viewer link. Kept apart from register.tsx so the hook file stays readable.
//   plugin -> viewer: plan.json in a per-project folder under the OS temp dir
//   viewer -> plugin: actions.jsonl in the same folder, one JSON action per line
import type { PlanNode, PlanState } from '../types'

export type ViewerAction = {
  type: string
  at?: number
  path?: string
  id?: string
  paths?: string[]
  text?: string
  active?: boolean
}
export type Applied = { state: PlanState; prompt?: string }

export const hashOf = (s: string) => {
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0
  return h.toString(16)
}
// One folder per chat: the project plus the session id, so two chats in one project never share a plan.
export const stateDir = (tmp: string, cwd: string, sid = '') => `${tmp.replace(/\/$/, '')}/plan-gate-${hashOf(sid ? cwd + '\0' + sid : cwd)}`

// ---- the registry: every chat writes one small entry, and the single viewer reads them all ----
export const registryDir = (tmp: string) => `${tmp.replace(/\/$/, '')}/plan-gate-registry`
export type RegEntry = { id: string; cwd: string; goal: string; dir: string; seen: number }
export const ENTRY_MAX_AGE = 60_000 // a chat silent for longer than this is treated as gone
export const regEntry = (id: string, cwd: string, goal: string, dir: string, now: number): RegEntry => ({ id, cwd, goal: String(goal).slice(0, 200), dir, seen: now })
export function parseEntry(text: string): RegEntry | undefined {
  try {
    const e = JSON.parse(text) as Partial<RegEntry>
    if (typeof e.id !== 'string' || typeof e.cwd !== 'string' || typeof e.dir !== 'string' || typeof e.seen !== 'number') return undefined
    return { id: e.id, cwd: e.cwd, goal: String(e.goal ?? ''), dir: e.dir, seen: e.seen }
  } catch {
    return undefined
  }
}
export const isAlive = (e: RegEntry, now: number) => now - e.seen <= ENTRY_MAX_AGE
// History: a chat that is no longer running stays listed for a week, read-only. A closed chat writes seen 0 and a
// crashed one just stops updating, so the time of its last real activity (its state file) is passed in too.
export const HISTORY_MAX_AGE = 7 * 24 * 60 * 60 * 1000
export const isRecent = (e: RegEntry, now: number, lastActive = 0) => now - Math.max(e.seen, lastActive) <= HISTORY_MAX_AGE
// 'running' while it keeps writing its entry, 'ended' once it is silent or has said goodbye; undefined when too old to list.
export function chatStatus(e: RegEntry, now: number, lastActive = 0): 'running' | 'ended' | undefined {
  if (e.seen > 0 && isAlive(e, now)) return 'running'
  return isRecent(e, now, lastActive) ? 'ended' : undefined
}

// A short message the person typed that approves what is waiting: "Approved, go", "approve". Anything longer,
// a question, or a message with a "but" or "wait" in it is just conversation. The plugin's own messages never count.
export function isApproval(text: string): boolean {
  const t = text.trim()
  if (!t || t.startsWith('[')) return false
  if (/\?/.test(t) || /\b(but|not|don'?t|wait|except|only|unless|never)\b/i.test(t)) return false
  if (t.split(/\s+/).length > 6) return false
  return /^approved?\b/i.test(t)
}
// One port, always, so the viewer's link never changes. The person chose it.
export const VIEWER_PORT = 1234
export const viewerPort = (_root: string) => VIEWER_PORT

// Anything the viewer sends is one line of plain text before it can reach the model.
const clip = (s: unknown, n = 500) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n)

const buildPrompt = (paths: string[]) =>
  `[plan-gate] Build these approved files now: ${paths.map(p => clip(p, 200)).join(', ')}. Before each edit call plan_note with a one-line why. After each file is written, call plan_changed with one or two plain sentences on what you changed in it. Stay inside the plan; if you need another file, stop and ask. When they are all written, stop and say so.`

// Claude finished its turn during a run: the run is over and what it wrote counts as done.
// Only once it has really started editing, so a turn that was already running when Approve was clicked does not end it.
// (If every file is already done, because Claude reported each one, the run ends too.)
export function finishRun(s: PlanState): PlanState {
  if (s.run !== 'running') return s
  const building = s.nodes.filter(n => n.phase === 'building')
  if (building.length === 0 && s.nodes.some(n => n.phase === 'approved')) return s
  // A later run that was approved while this one was going is still to come, so the build stays on for it.
  const doneBatch = Math.max(0, ...building.map(n => n.batch ?? 0))
  const isLater = (n: PlanNode) => n.phase === 'approved' && n.batch !== undefined && doneBatch > 0 && n.batch > doneBatch
  return {
    ...s,
    run: s.nodes.some(isLater) ? ('running' as const) : undefined,
    nodes: s.nodes.map(n => {
      // An approved file of this run that Claude never started goes back to waiting, so Approve shows again.
      if (n.phase === 'approved') return isLater(n) ? n : { ...n, phase: 'proposed' as const, mark: undefined, batch: undefined }
      if (n.phase !== 'building') return n
      if (n.mark !== 'queued') return { ...n, phase: 'done' as const }
      // A file with a queued ask is written, then goes straight back to waiting for that ask to be approved.
      return { ...n, phase: 'proposed' as const, mark: 'again' as const, intent: n.queued || n.intent, queued: undefined, batch: undefined }
    }),
  }
}

// Claude says it changed a file: that file is done (unless a further ask is queued behind it; finishRun handles that one).
export function markChanged(nodes: PlanNode[], matches: (path: string) => boolean, summary: string): PlanNode[] {
  return nodes.map(n => {
    if (!matches(n.path)) return n
    const finished = (n.phase === 'approved' || n.phase === 'building') && n.mark !== 'queued'
    return { ...n, did: String(summary).slice(0, 600), phase: finished ? ('done' as const) : n.phase }
  })
}

// Each Approve click is a run, and its files carry that run's number. The oldest run still going is the active one;
// a file from a later run waits behind it (the viewer shows that as Queued).
const going = (n: PlanNode) => n.phase === 'approved' || n.phase === 'building'
export function activeBatch(nodes: PlanNode[]): number | undefined {
  const b = nodes.filter(n => going(n) && n.batch !== undefined).map(n => n.batch as number)
  return b.length ? Math.min(...b) : undefined
}
export function isQueuedRun(nodes: PlanNode[], n: PlanNode): boolean {
  const a = activeBatch(nodes)
  return going(n) && n.batch !== undefined && a !== undefined && n.batch > a
}
// Files being started that have no run number yet get the next one.
function stamp(s: PlanState, nodes: PlanNode[], pick: (n: PlanNode) => boolean): { nodes: PlanNode[]; lastBatch: number | undefined } {
  const batch = (s.lastBatch ?? 0) + 1
  let used = false
  const out = nodes.map(n => {
    if (!pick(n) || n.batch !== undefined) return n
    used = true
    return { ...n, batch }
  })
  return { nodes: out, lastBatch: used ? batch : s.lastBatch }
}

// A new proposal folded into the current round, never wiping it.
//  - Nothing in progress (no plan, or every file done): the proposal replaces the plan, a fresh round.
//  - Otherwise: approved, building and done files stay as they are. New files wait, marked 'new'.
//    A finished file proposed again goes back to waiting, marked 'again'. A file being written keeps going,
//    and the new ask is added to its note. Waiting files the proposal leaves out disappear.
// `incoming` are the checked nodes (all phase 'proposed'). `notes` says what happened, for Claude.
const key = (p: string) => p.replace(/^\.\//, '')
export function mergePlan(s: PlanState, goal: string, incoming: PlanNode[]): { state: PlanState; notes: string[] } {
  // A gate the person turned off stays off: a proposal is stored for them to look at, never switches enforcement back on.
  const fresh = (!s.active && !s.manualOff) || s.nodes.length === 0 || s.nodes.every(n => n.phase === 'done')
  if (fresh) return { state: { ...s, active: s.manualOff ? false : true, goal, violations: [], nodes: incoming.map(n => ({ ...n, mark: undefined })) }, notes: [] }
  const inc = new Map(incoming.map(n => [key(n.path), n]))
  const seen = new Set<string>()
  const notes: string[] = []
  const nodes: PlanNode[] = []
  for (const n of s.nodes) {
    const k = key(n.path)
    const next = inc.get(k)
    seen.add(k)
    if (n.phase === 'proposed') {
      if (next) nodes.push({ ...next, phase: 'proposed' as const, mark: n.mark })
      continue
    }
    if (!next) {
      nodes.push(n)
      continue
    }
    if (n.phase === 'done') {
      nodes.push({ ...next, phase: 'proposed' as const, mark: 'again' as const, did: n.did })
      notes.push(`${n.path} was already written; the new change waits for the user's approval.`)
    } else {
      // The work in progress keeps its own intent; the new ask waits in `queued`. A second ask replaces the first.
      nodes.push({ ...n, mark: 'queued' as const, queued: clip(next.intent, 600) })
      notes.push(`${n.path} is already approved, so it keeps going as planned; the new ask is queued and comes back for approval once this pass is written.`)
    }
  }
  for (const n of incoming) {
    if (!seen.has(key(n.path))) nodes.push({ ...n, phase: 'proposed' as const, mark: 'new' as const })
  }
  return { state: { ...s, violations: [], nodes }, notes }
}

// ---- the session chat, as the viewer shows it ----
export type ToolVerb = 'edit' | 'write' | 'read' | 'run' | 'plan' | 'other'
export type ChatLine = { role: 'user' | 'claude' | 'tool'; text: string; verb?: ToolVerb }
type RawMessage = {
  role: string
  text?: string
  toolUses?: { tool?: string; input?: Record<string, unknown> }[]
}
const baseName = (p: unknown) => String(p ?? '').split('/').pop() ?? ''
function toolLine(t: { tool?: string; input?: Record<string, unknown> }): { verb: ToolVerb; text: string } | undefined {
  const name = t.tool ?? ''
  const input = t.input ?? {}
  const file = baseName(input.file_path ?? input.notebook_path ?? input.path)
  if (name === 'Edit' || name === 'NotebookEdit') return { verb: 'edit', text: file }
  if (name === 'Write') return { verb: 'write', text: file }
  if (name === 'Read') return { verb: 'read', text: file }
  if (name === 'Bash') return { verb: 'run', text: clip(input.command, 80) }
  if (name.startsWith('mcp__plan-gate__')) return { verb: 'plan', text: name.slice('mcp__plan-gate__'.length) }
  // Any other tool: a readable name, so mcp__Claude_Browser__computer shows as "Claude Browser: computer".
  return name ? { verb: 'other', text: name.replace(/^mcp__/, '').replace(/__/g, ': ').replace(/_/g, ' ') } : undefined
}
// Raw session messages in, at most `max` short lines out: text (trimmed) and one line per tool use.
// A message that starts with "<" is the engine's own bookkeeping, not conversation, and is skipped.
export function chatLines(messages: RawMessage[], max = 120): ChatLine[] {
  const out: ChatLine[] = []
  for (const m of messages) {
    const text = String(m.text ?? '').trim()
    if (text && !text.startsWith('<')) out.push({ role: m.role === 'user' ? 'user' : 'claude', text: text.length > 1500 ? text.slice(0, 1500) + '…' : text })
    for (const t of m.toolUses ?? []) {
      const line = toolLine(t)
      if (line) out.push({ role: 'tool', verb: line.verb, text: line.text })
    }
  }
  return out.slice(-max)
}

export function parseActions(text: string): ViewerAction[] {
  const out: ViewerAction[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const a = JSON.parse(line) as ViewerAction
      if (typeof a.type === 'string') out.push(a)
    } catch {
      // a half-written last line: it is read again on the next tick
    }
  }
  return out.sort((x, y) => (x.at ?? 0) - (y.at ?? 0))
}

// One click from the viewer, applied to the plan. Pure: the caller writes the state and sends the prompt.
export function applyAction(s: PlanState, a: ViewerAction): Applied {
  switch (a.type) {
    case 'remove':
      return { state: { ...s, nodes: s.nodes.filter(n => n.path !== a.path) } }
    case 'done':
      return {
        state: {
          ...s,
          nodes: s.nodes.map(n => (n.path === a.path && (n.phase === 'building' || n.phase === 'approved') ? { ...n, phase: 'done' as const } : n)),
        },
      }
    case 'addViolation': {
      const v = s.violations.find(x => x.id === a.id)
      if (!v) return { state: s }
      return {
        state: {
          ...s,
          violations: s.violations.filter(x => x.id !== a.id),
          nodes: [...s.nodes, { path: v.path, change: 'modify' as const, phase: 'approved' as const, intent: 'Added by you after Claude asked.', risk: 'medium' as const }],
        },
      }
    }
    case 'rejectViolation':
      return { state: { ...s, violations: s.violations.filter(x => x.id !== a.id) } }
    case 'gate':
      return { state: { ...s, active: !!a.active, manualOff: !a.active } }
    case 'build': {
      const paths = (a.paths ?? []).filter(p => s.nodes.some(n => n.path === p && (n.phase === 'approved' || n.phase === 'building')))
      if (paths.length === 0) return { state: s }
      const st = stamp(s, s.nodes, n => paths.includes(n.path))
      return { state: { ...s, nodes: st.nodes, lastBatch: st.lastBatch, run: 'running' as const }, prompt: buildPrompt(paths) }
    }
    case 'pause':
      if (s.run !== 'running') return { state: s }
      return {
        state: { ...s, run: 'paused' as const },
        prompt: '[plan-gate] Paused by the user. Stop editing now and wait; do not try to work around the pause.',
      }
    case 'resume': {
      if (s.run !== 'paused') return { state: s }
      const left = s.nodes.filter(n => n.phase === 'approved' || n.phase === 'building').map(n => n.path)
      if (left.length === 0) return { state: { ...s, run: undefined } }
      return { state: { ...s, run: 'running' as const }, prompt: buildPrompt(left) }
    }
    case 'stop':
      if (!s.run) return { state: s }
      return {
        state: { ...s, run: undefined, nodes: s.nodes.map(n => (n.phase === 'building' ? { ...n, phase: 'approved' as const } : n)) },
        prompt: '[plan-gate] Stopped by the user. Do not edit any more files; wait for the next instruction.',
      }
    case 'unapproveAll':
      return { state: { ...s, nodes: s.nodes.map(n => (n.phase === 'approved' ? { ...n, phase: 'proposed' as const, batch: undefined } : n)) } }
    case 'commit': {
      const paths = s.nodes.filter(n => n.phase === 'done' && (a.paths ?? []).includes(n.path)).map(n => n.path)
      if (paths.length === 0) return { state: s }
      return {
        state: s,
        prompt: `[plan-gate] Commit only these finished files: ${paths.map(p => clip(p, 200)).join(', ')}. Stage just those paths, write a one-line message that says why, and do not push.`,
      }
    }
    case 'say': {
      // What the person typed in the viewer's chat goes into this session as an ordinary message,
      // with its line breaks kept (trailing spaces, odd control characters and runs of blank lines tidied).
      const text = String(a.text ?? '')
        .replace(/\r/g, '')
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
        .split('\n')
        .map(l => l.replace(/\s+$/, ''))
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
        .slice(0, 2000)
      if (!text) return { state: s }
      return { state: s, prompt: text }
    }
    case 'approveBuild': {
      // One click: approve the chosen files and start Claude on exactly them. With no list, every waiting file.
      // A file that is not chosen stays waiting.
      const chosen = a.paths && a.paths.length > 0 ? new Set(a.paths) : undefined
      const wanted = (n: PlanState['nodes'][number]) => !chosen || chosen.has(n.path)
      const approved = s.nodes.map(n => (n.phase === 'proposed' && wanted(n) ? { ...n, phase: 'approved' as const, mark: undefined } : n))
      const paths = approved.filter(n => (n.phase === 'approved' || n.phase === 'building') && wanted(n)).map(n => n.path)
      if (paths.length === 0) return { state: s }
      // Everything started by this click is one run, with the next run number.
      const st = stamp(s, approved, n => going(n) && wanted(n))
      return { state: { ...s, nodes: st.nodes, lastBatch: st.lastBatch, run: 'running' as const }, prompt: buildPrompt(paths) }
    }
    case 'ask': {
      const text = clip(a.text)
      if (!text) return { state: s }
      const where = a.path ? ` about ${clip(a.path, 200)}` : ''
      return {
        state: { ...s, qa: [...s.qa, { role: 'user' as const, text }].slice(-100) },
        prompt: `[plan-gate] Question from the Plan Gate viewer${where}: ${text} Answer briefly in chat and also post the same answer to the viewer with plan_reply.`,
      }
    }
    default:
      return { state: s }
  }
}

// Starts the viewer as a child that lives as long as the session, and reports its address once.
export function startViewer(
  $: any,
  o: { script: string; root: string; registry: string },
  onUrl: (url: string) => void,
): void {
  void (async () => {
    try {
      const child = $.process.spawn({
        argv: ['node', o.script, '--registry', o.registry, '--port', String(viewerPort(o.root))],
        cwd: o.root,
      })
      let seen = ''
      for await (const chunk of child) {
        if (chunk.stream !== 'stdout') continue
        seen += chunk.text
        const m = /PLAN_GATE_VIEWER (\S+)/.exec(seen)
        if (m?.[1]) {
          onUrl(m[1])
          seen = ''
        }
      }
    } catch {
      // node missing or the child died: the command's reply says how to start it by hand
    }
  })()
}
