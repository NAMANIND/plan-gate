// done = Claude has written the file.
export type Phase = 'proposed' | 'approved' | 'building' | 'done'
export type PlanNode = {
  path: string
  change: 'new' | 'modify' | 'delete'
  phase: Phase
  intent: string
  risk: 'low' | 'medium' | 'high'
  reuse?: string
  signatures?: string
  why?: string
  // Why the plugin set or raised the risk (path rules), and where Claude may be duplicating existing code.
  riskNote?: string
  hints?: string[]
  // What Claude says it changed in the file, written once the file is done.
  did?: string
  // Set when a proposal made during a round adds this file ('new'), asks for a further change to a finished one ('again'),
  // or asks for another change to a file that is approved or being written ('queued': it waits for the current pass).
  mark?: 'new' | 'again' | 'queued'
  // With mark 'queued': what the further change asks for. It becomes the intent once the current pass is written.
  queued?: string
  // Paths of other files in the plan that must be written before this one (declared by Claude in the plan).
  dependsOn?: string[]
  // The number of the Approve click that started this file. The oldest run still going is the active one.
  batch?: number
}
export type Violation = { id: string; path: string; tool: string }
// One line of the live "why" feed: what Claude said it was about to do to a file.
export type LogEntry = { path: string; why: string }
// One message in the questions thread on the right-hand panel.
export type QaMessage = { role: 'user' | 'claude'; text: string }
export type PlanState = {
  active: boolean
  // The person turned the gate off. A new proposal must not switch it back on; only the Gate button or /plangate does.
  manualOff?: boolean
  goal: string
  nodes: PlanNode[]
  violations: Violation[]
  log: LogEntry[]
  qa: QaMessage[]
  open?: string
  viewerUrl?: string
  // Timestamp of the last viewer action applied, so a reload never applies one twice.
  seen?: number
  // Whether a build is in progress. Paused makes the gate refuse every edit until the person resumes.
  run?: 'running' | 'paused'
  // The newest run number handed out, so numbers keep counting up.
  lastBatch?: number
}

declare module 'claude-code' {
  interface PluginState {
    'plan-gate': { plan: Shaped<PlanState> }
  }
}
