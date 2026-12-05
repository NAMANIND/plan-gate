import { expect, test } from 'claude-code/testing'

import { ENTRY_MAX_AGE, HISTORY_MAX_AGE, chatStatus, activeBatch, applyAction, isQueuedRun, chatLines, finishRun, isAlive, isApproval, markChanged, mergePlan, parseActions, parseEntry, regEntry, registryDir, stateDir, viewerPort } from './bridge'

const node = (path: string, phase: 'proposed' | 'approved' | 'building' | 'done', risk: 'low' | 'medium' | 'high' = 'low') => ({
  path,
  change: 'modify' as const,
  phase,
  intent: 'why',
  risk,
})
const plan = () => ({
  active: true,
  goal: 'g',
  nodes: [node('a.ts', 'proposed', 'low'), node('b.ts', 'proposed', 'high'), node('c.ts', 'approved')],
  violations: [{ id: 'v1', path: '/p/x.ts', tool: 'Edit' }],
  log: [],
  qa: [],
})
const phases = (s: { nodes: { phase: string }[] }) => s.nodes.map(n => n.phase)

test('remove, done and gate', () => {
  expect(applyAction(plan(), { type: 'remove', path: 'a.ts' }).state.nodes.map(n => n.path)).toEqual(['b.ts', 'c.ts'])
  expect(phases(applyAction(plan(), { type: 'done', path: 'c.ts' }).state)).toEqual(['proposed', 'proposed', 'done'])
  expect(applyAction(plan(), { type: 'gate', active: false }).state.active).toBe(false)
})

test('a blocked edit can be added to the plan, approved, or rejected', () => {
  const added = applyAction(plan(), { type: 'addViolation', id: 'v1' }).state
  expect(added.violations).toEqual([])
  expect(added.nodes.at(-1)).toMatchObject({ path: '/p/x.ts', phase: 'approved' })
  expect(applyAction(plan(), { type: 'rejectViolation', id: 'v1' }).state.violations).toEqual([])
})

test('build only sends approved files to Claude', () => {
  const r = applyAction(plan(), { type: 'build', paths: ['a.ts', 'c.ts'] })
  expect(r.prompt).toMatch(/c\.ts/)
  expect(r.prompt).not.toMatch(/a\.ts/)
  expect(applyAction(plan(), { type: 'build', paths: ['a.ts'] }).prompt).toBeUndefined()
})

test('a question is stored and forwarded as one clipped line', () => {
  const r = applyAction(plan(), { type: 'ask', text: 'why\nthis?   ' + 'x'.repeat(900), path: 'a.ts' })
  expect(r.state.qa[0]?.role).toBe('user')
  expect(r.state.qa[0]?.text.length).toBeLessThanOrEqual(500)
  expect(r.prompt).not.toMatch(/\n/)
  expect(r.prompt).toMatch(/plan_reply/)
})

test('commit sends only the files Claude has written, never asks to push', () => {
  const p = { ...plan(), nodes: [node('a.ts', 'done'), node('b.ts', 'building'), node('c.ts', 'approved'), node('d.ts', 'proposed')] }
  const r = applyAction(p, { type: 'commit', paths: ['a.ts', 'b.ts', 'c.ts', 'd.ts'] })
  expect(r.prompt).toMatch(/a\.ts/)
  expect(r.prompt).not.toMatch(/b\.ts|c\.ts|d\.ts/)
  expect(r.prompt).toMatch(/do not push/)
  expect(applyAction(p, { type: 'commit', paths: ['b.ts'] }).prompt).toBeUndefined()
  expect(applyAction(p, { type: 'commit' }).prompt).toBeUndefined()
})

test('the viewer always uses port 1234, whatever the project', () => {
  for (const root of ['/p/one', '/p/two', '/home/someone/project', '', '/x'.repeat(100)]) {
    expect(viewerPort(root)).toBe(1234)
  }
})

test('build starts a run, and pause, resume and stop move it along', () => {
  const p = { ...plan(), nodes: [node('a.ts', 'approved'), node('b.ts', 'building')] }
  const started = applyAction(p, { type: 'build', paths: ['a.ts', 'b.ts'] })
  expect(started.state.run).toBe('running')
  expect(started.prompt).toMatch(/a\.ts/)

  const paused = applyAction(started.state, { type: 'pause' })
  expect(paused.state.run).toBe('paused')
  expect(paused.prompt).toMatch(/Stop editing/)
  expect(applyAction(p, { type: 'pause' }).state.run).toBeUndefined() // nothing is running, so nothing to pause

  const resumed = applyAction(paused.state, { type: 'resume' })
  expect(resumed.state.run).toBe('running')
  expect(resumed.prompt).toMatch(/a\.ts/)
  expect(applyAction(started.state, { type: 'resume' }).prompt).toBeUndefined() // only a paused run resumes

  const stopped = applyAction(resumed.state, { type: 'stop' })
  expect(stopped.state.run).toBeUndefined()
  expect(phases(stopped.state)).toEqual(['approved', 'approved'])
  expect(stopped.prompt).toMatch(/Stopped/)
})

test('undo approval only moves approved files back to review', () => {
  const p = { ...plan(), nodes: [node('a.ts', 'approved'), node('b.ts', 'building'), node('c.ts', 'done'), node('d.ts', 'proposed')] }
  expect(phases(applyAction(p, { type: 'unapproveAll' }).state)).toEqual(['proposed', 'building', 'done', 'proposed'])
})

test('a finished turn ends the run, but only once Claude has started editing', () => {
  const idle = { ...plan(), run: 'running' as const, nodes: [node('a.ts', 'approved')] }
  expect(finishRun(idle)).toBe(idle) // a turn that was already running when Build was clicked must not end it
  const writing = { ...plan(), run: 'running' as const, nodes: [node('a.ts', 'building'), node('b.ts', 'approved')] }
  const done = finishRun(writing)
  expect(done.run).toBeUndefined()
  expect(phases(done)).toEqual(['done', 'proposed']) // b.ts was never started, so it waits for approval again
  const notRunning = plan()
  expect(finishRun(notRunning)).toBe(notRunning)
})

test('say keeps line breaks, tidies blank runs, caps the length, and ignores empty text', () => {
  const r = applyAction(plan(), { type: 'say', text: 'why this   \n\n\n\nfile?  ' + 'x'.repeat(3000) })
  expect(r.prompt).toMatch(/^why this\n\nfile\?\s+x/)
  expect((r.prompt ?? '').length).toBeLessThanOrEqual(2000)
  expect(applyAction(plan(), { type: 'say', text: '   \n  ' }).prompt).toBeUndefined()
})

test('approve and build approves everything waiting and starts the run in one go', () => {
  const r = applyAction(plan(), { type: 'approveBuild' })
  expect(phases(r.state)).toEqual(['approved', 'approved', 'approved'])
  expect(r.state.run).toBe('running')
  expect(r.prompt).toMatch(/a\.ts.*b\.ts.*c\.ts/)
  const nothing = { ...plan(), nodes: [node('a.ts', 'done')] }
  expect(applyAction(nothing, { type: 'approveBuild' }).prompt).toBeUndefined()
})

test('approve and build with a list starts only the chosen files and leaves the rest waiting', () => {
  const r = applyAction(plan(), { type: 'approveBuild', paths: ['b.ts'] })
  expect(phases(r.state)).toEqual(['proposed', 'approved', 'approved']) // a.ts was not chosen, c.ts was already approved
  expect(r.state.run).toBe('running')
  expect(r.prompt).toMatch(/b\.ts/)
  expect(r.prompt).not.toMatch(/a\.ts|c\.ts/)
  expect(applyAction(plan(), { type: 'approveBuild', paths: ['not-in-plan.ts'] }).prompt).toBeUndefined()
})

test('chat lines keep the talk, summarise tool use and skip bookkeeping', () => {
  const lines = chatLines([
    { role: 'user', text: 'add a limiter' },
    { role: 'user', text: '<system-reminder>ignore me</system-reminder>' },
    {
      role: 'assistant',
      text: 'On it.',
      toolUses: [
        { tool: 'Edit', input: { file_path: '/p/src/limits.ts' } },
        { tool: 'Write', input: { file_path: '/p/src/new.ts' } },
        { tool: 'mcp__plan-gate__plan_note', input: {} },
        { tool: 'Bash', input: { command: 'npm   test\n--silent' } },
        { tool: 'mcp__Claude_Browser__computer', input: {} },
      ],
    },
  ])
  expect(lines).toEqual([
    { role: 'user', text: 'add a limiter' },
    { role: 'claude', text: 'On it.' },
    { role: 'tool', verb: 'edit', text: 'limits.ts' },
    { role: 'tool', verb: 'write', text: 'new.ts' },
    { role: 'tool', verb: 'plan', text: 'plan_note' },
    { role: 'tool', verb: 'run', text: 'npm test --silent' },
    { role: 'tool', verb: 'other', text: 'Claude Browser: computer' },
  ])
})

test('chat lines are capped to the newest and long text is trimmed', () => {
  const many = Array.from({ length: 100 }, (_, i) => ({ role: 'user', text: `m${i}` }))
  const lines = chatLines(many, 60)
  expect(lines).toHaveLength(60)
  expect(lines.at(-1)?.text).toBe('m99')
  expect(chatLines([{ role: 'assistant', text: 'y'.repeat(5000) }])[0]?.text.length).toBeLessThanOrEqual(1501)
})

test('the build message asks Claude for a note before and a summary after each file', () => {
  const r = applyAction(plan(), { type: 'build', paths: ['c.ts'] })
  expect(r.prompt).toMatch(/plan_note/)
  expect(r.prompt).toMatch(/plan_changed/)
})

const proposal = (...paths: string[]) => paths.map(p => node(p, 'proposed'))
const roundOf = (...nodes: ReturnType<typeof node>[]) => ({ ...plan(), nodes })

test('a proposal during a round keeps what is approved, building and done', () => {
  const s = roundOf(node('a.ts', 'building'), node('b.ts', 'approved'), node('c.ts', 'done'))
  const { state } = mergePlan(s, 'new goal', proposal('d.ts'))
  expect(state.nodes.map(n => [n.path, n.phase])).toEqual([['a.ts', 'building'], ['b.ts', 'approved'], ['c.ts', 'done'], ['d.ts', 'proposed']])
  expect(state.nodes.at(-1)?.mark).toBe('new')
  expect(state.goal).toBe('g') // the round keeps its goal
})

test('waiting files the proposal leaves out disappear, and ones it repeats stay', () => {
  const s = roundOf(node('a.ts', 'approved'), node('b.ts', 'proposed'), node('c.ts', 'proposed'))
  const { state } = mergePlan(s, 'g', proposal('c.ts'))
  expect(state.nodes.map(n => n.path)).toEqual(['a.ts', 'c.ts'])
})

test('a finished file proposed again waits, marked again, and a file being built only gets a note', () => {
  const s = roundOf({ ...node('a.ts', 'done'), did: 'first change' } as ReturnType<typeof node>,node('b.ts', 'building'), node('c.ts', 'approved'))
  const { state, notes } = mergePlan(s, 'g', proposal('a.ts', 'b.ts'))
  expect(state.nodes[0]).toMatchObject({ path: 'a.ts', phase: 'proposed', mark: 'again', did: 'first change' })
  expect(state.nodes[1]).toMatchObject({ path: 'b.ts', phase: 'building', mark: 'queued' })
  expect(state.nodes[1]?.queued).toBe('why') // the new ask waits in queued
  expect(state.nodes[1]?.intent).toBe('why') // the work in progress keeps its own intent
  expect(state.nodes[2]?.phase).toBe('approved')
  expect(notes).toHaveLength(2)
})

test('a queued ask comes back for approval once its file is written', () => {
  const s = { ...roundOf({ ...node('a.ts', 'building'), mark: 'queued', queued: 'also add a limiter' } as ReturnType<typeof node>, node('b.ts', 'building')), run: 'running' as const }
  const done = finishRun(s)
  expect(done.nodes.map(n => [n.phase, n.mark])).toEqual([['proposed', 'again'], ['done', undefined]])
  expect(done.nodes[0]).toMatchObject({ intent: 'also add a limiter', queued: undefined }) // the ask is now the file's intent
})

test('each Approve is a run: files share a number, a later Approve gets the next, the oldest running run is active', () => {
  const first = applyAction(roundOf(node('a.ts', 'proposed'), node('b.ts', 'proposed'), node('c.ts', 'proposed')), { type: 'approveBuild', paths: ['a.ts', 'b.ts'] }).state
  expect(first.nodes.map(n => n.batch)).toEqual([1, 1, undefined])
  expect(activeBatch(first.nodes)).toBe(1)
  const second = applyAction(first, { type: 'approveBuild', paths: ['c.ts'] }).state
  expect(second.nodes.map(n => n.batch)).toEqual([1, 1, 2]) // the first run keeps its number
  expect(second.nodes.map(n => isQueuedRun(second.nodes, n))).toEqual([false, false, true]) // only the later run queues
  const afterFirst = { ...second, nodes: second.nodes.map(n => (n.batch === 1 ? { ...n, phase: 'done' as const } : n)) }
  expect(activeBatch(afterFirst.nodes)).toBe(2) // the later run takes over once the first is done
  expect(isQueuedRun(afterFirst.nodes, afterFirst.nodes[2] as ReturnType<typeof node>)).toBe(false)
})

test('a finished run keeps the build on while a later run is waiting', () => {
  const s = { ...roundOf({ ...node('a.ts', 'building'), batch: 1 } as ReturnType<typeof node>, { ...node('b.ts', 'approved'), batch: 2 } as ReturnType<typeof node>), run: 'running' as const }
  const done = finishRun(s)
  expect(done.nodes.map(n => n.phase)).toEqual(['done', 'approved'])
  expect(done.run).toBe('running')
})

test('a run ends cleanly when every file is already done, and unstarted files of a later run stay approved', () => {
  const allDone = { ...roundOf(node('a.ts', 'done'), node('b.ts', 'done')), run: 'running' as const }
  expect(finishRun(allDone).run).toBeUndefined()
  const s = { ...roundOf({ ...node('a.ts', 'building'), batch: 1 } as ReturnType<typeof node>, { ...node('b.ts', 'approved'), batch: 1 } as ReturnType<typeof node>, { ...node('c.ts', 'approved'), batch: 2 } as ReturnType<typeof node>), run: 'running' as const }
  const done = finishRun(s)
  expect(phases(done)).toEqual(['done', 'proposed', 'approved']) // same run unstarted: waits again; later run: stays
  expect(done.nodes[1]?.batch).toBeUndefined()
})

test('markChanged finishes an approved or building file and keeps a queued one for finishRun', () => {
  const nodes = [node('a.ts', 'approved'), node('b.ts', 'building'), { ...node('c.ts', 'building'), mark: 'queued' } as ReturnType<typeof node>, node('d.ts', 'proposed')]
  const out = markChanged(nodes, p => p !== 'd.ts', 'did it')
  expect(out.map(n => n.phase)).toEqual(['done', 'done', 'building', 'proposed'])
  expect(out[2]?.did).toBe('did it')
})

test('dependsOn survives a merge, and an undone approval loses its run number', () => {
  const dep = { ...node('b.ts', 'proposed'), dependsOn: ['a.ts'] } as ReturnType<typeof node>
  const { state } = mergePlan(roundOf(node('a.ts', 'approved')), 'g', [dep])
  expect((state.nodes.at(-1) as { dependsOn?: string[] }).dependsOn).toEqual(['a.ts'])
  const undone = applyAction(roundOf({ ...node('a.ts', 'approved'), batch: 3 } as ReturnType<typeof node>), { type: 'unapproveAll' }).state
  expect(undone.nodes[0]?.batch).toBeUndefined()
})

test('an approval already in the plan survives, and a finished round is replaced', () => {
  const s = roundOf(node('a.ts', 'approved'), node('b.ts', 'proposed'))
  expect(mergePlan(s, 'g', proposal('b.ts', 'c.ts')).state.nodes.map(n => n.phase)).toEqual(['approved', 'proposed', 'proposed'])
  const finished = roundOf(node('a.ts', 'done'), node('b.ts', 'done'))
  const r = mergePlan(finished, 'next', proposal('x.ts'))
  expect(r.state.nodes.map(n => n.path)).toEqual(['x.ts'])
  expect(r.state.goal).toBe('next')
  expect(mergePlan({ ...plan(), active: false }, 'fresh', proposal('y.ts')).state.nodes.map(n => n.path)).toEqual(['y.ts'])
})

test('unknown actions change nothing', () => {
  const p = plan()
  expect(applyAction(p, { type: 'nope' }).state).toBe(p)
})

test('actions parse in time order and skip a half-written line', () => {
  const text = '{"type":"b","at":2}\n{"type":"a","at":1}\n{"type":"c","at'
  expect(parseActions(text).map(a => a.type)).toEqual(['a', 'b'])
})

test('two chats in one project get different state folders, the same chat the same one', () => {
  expect(stateDir('/tmp', '/p/one', 's1')).not.toBe(stateDir('/tmp', '/p/one', 's2'))
  expect(stateDir('/tmp', '/p/one', 's1')).toBe(stateDir('/tmp/', '/p/one', 's1'))
  expect(stateDir('/tmp', '/p/one', 's1')).not.toBe(stateDir('/tmp', '/p/two', 's1'))
})

test('a registry entry round-trips, a bad one is refused, and a silent one is gone', () => {
  const e = regEntry('s1', '/p/one', 'g'.repeat(500), '/tmp/plan-gate-x', 1000)
  expect(e.goal.length).toBe(200)
  expect(parseEntry(JSON.stringify(e))).toEqual(e)
  expect(parseEntry('{"id":1}')).toBeUndefined()
  expect(parseEntry('not json')).toBeUndefined()
  expect(isAlive(e, 1000 + ENTRY_MAX_AGE)).toBe(true)
  expect(isAlive(e, 1001 + ENTRY_MAX_AGE)).toBe(false)
  expect(registryDir('/tmp/')).toBe('/tmp/plan-gate-registry')
})

test('only a short typed approval counts as approval', () => {
  for (const ok of ['Approved, go', 'approve', 'approved', 'Approve it.']) expect(isApproval(ok)).toBe(true)
  for (const no of ['I approve of this idea', 'approved but wait', 'approve this?', 'Approved, but only the first two files please', '[plan-gate] Approved', 'go', '']) expect(isApproval(no)).toBe(false)
})

test('a gate the person turned off stays off when a plan is proposed', () => {
  const off = applyAction(plan(), { type: 'gate', active: false }).state
  expect(off.active).toBe(false)
  expect(off.manualOff).toBe(true)
  // proposing while off stores the plan but never switches the gate back on, fresh round or merge
  const fresh = mergePlan({ ...off, nodes: [] }, 'g', proposal('d.ts')).state
  expect(fresh.active).toBe(false)
  expect(fresh.nodes.length).toBe(1)
  const merged = mergePlan(off, 'g', proposal('d.ts')).state
  expect(merged.active).toBe(false)
  expect(merged.nodes.some(n => n.path === 'c.ts' && n.phase === 'approved')).toBe(true) // nothing approved is wiped
  // turning it on clears the flag; a gate that was never touched still turns on at the first proposal
  const on = applyAction(off, { type: 'gate', active: true }).state
  expect(on.active).toBe(true)
  expect(on.manualOff).toBe(false)
  expect(mergePlan({ ...plan(), active: false, nodes: [] }, 'g', proposal('e.ts')).state.active).toBe(true)
})

test('chat history: running, ended for a week, then dropped; a resumed chat is running again', () => {
  const now = 10 * HISTORY_MAX_AGE
  const e = (seen: number) => regEntry('s1', '/p/one', 'g', '/tmp/plan-gate-x', seen)
  expect(chatStatus(e(now - 5000), now)).toBe('running')
  expect(chatStatus(e(now - 120_000), now)).toBe('ended') // silent two minutes
  expect(chatStatus(e(0), now, now - 60_000)).toBe('ended') // closed: seen 0, judged by its state file
  expect(chatStatus(e(0), now, 0)).toBeUndefined() // closed and no sign of activity
  expect(chatStatus(e(now - HISTORY_MAX_AGE - 1), now)).toBeUndefined() // older than a week
  expect(chatStatus(e(now - HISTORY_MAX_AGE - 1), now, now - 1000)).toBe('ended') // but its state was touched since
  expect(chatStatus(e(now - 1000), now, now - 2 * HISTORY_MAX_AGE)).toBe('running') // resumed: same id, fresh entry
})

test('the state folder is per project and stable', () => {
  expect(stateDir('/tmp/', '/p/one')).toBe(stateDir('/tmp', '/p/one'))
  expect(stateDir('/tmp', '/p/one')).not.toBe(stateDir('/tmp', '/p/two'))
})
