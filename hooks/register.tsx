import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { PlanNode, PlanState } from '../types'
import { VIEWER_PORT, applyAction, hashOf, chatLines, finishRun, isApproval, markChanged, mergePlan, parseActions, regEntry, registryDir, startViewer, stateDir } from './bridge'
import { maxRisk, riskFloor, similarFiles, symbolsIn } from './hints'
import type { Applied } from './bridge'

const PANE = 'plan-gate'
const plan = atom(
  { plugin: 'plan-gate', key: 'plan' } as const,
  { active: false, goal: '', nodes: [], violations: [], log: [], qa: [] } as PlanState,
  // Bumped from plan-1: the old tag held a stale locked plan, and a new tag makes the engine drop it.
  { shape: 'plan-2' },
)

// Best effort: shell writes that bypass Edit/Write.
// A redirect counts only after whitespace or line start, so "=>" and "->" in code never match.
const SHELL_WRITE = /(^|\s)\d?>{1,2}\s*(?!\/dev\/|&)[^\s|&;<>]+|\bsed\s+(-[a-z]*i|--in-place)|\btee\b|\bperl\s+-[a-z]*i/

// Only files inside the session's project folder are gated. Unknown folder: gate everything.
let cwd = ''
const inProject = (file: string) => cwd === '' || file.startsWith(cwd.replace(/\/$/, '') + '/')

// ---- viewer bridge: every change is mirrored to plan.json; the viewer's clicks come back as actions ----
let dir = '' // this chat's own state folder
let reg = '' // the registry folder every chat shares with the one viewer
let sid = '' // this chat's session id
let viewerTried = 0 // when this chat last tried to start the viewer, so two tries never overlap
const VIEW = `http://127.0.0.1:${VIEWER_PORT}`
// This chat's line in the registry. The viewer lists chats from these, and drops one that has gone silent.
async function writeEntry($: any, goal: string, seen = Date.now()) {
  if (reg && sid) await $.fs.write(`${reg}/${sid}.json`, JSON.stringify({ ...regEntry(sid, cwd, goal, dir, seen) })).catch(() => {})
}
const upd = async ($: any, fn: (s: PlanState) => PlanState) => {
  const s = (await update($, plan, fn)) as PlanState
  if (dir) await $.fs.write(`${dir}/plan.json`, JSON.stringify(s)).catch(() => {})
  await writeEntry($, s.goal)
  return s
}
// Files of the project: git when there is a repo, else a bounded find. Empty on any failure.
async function repoFiles($: any): Promise<string[]> {
  const git = await $.process.run(['git', 'ls-files', '-co', '--exclude-standard'], { cwd, timeoutMs: 5000 }).catch(() => null)
  if (git && git.exitCode === 0) return git.stdout.split('\n').filter(Boolean)
  const find = await $.process
    .run(['find', '.', '-maxdepth', '6', '-type', 'f', '-not', '-path', '*/node_modules/*', '-not', '-path', '*/.git/*'], { cwd, timeoutMs: 5000 })
    .catch(() => null)
  return find && find.exitCode === 0 ? find.stdout.split('\n').filter(Boolean).map((p: string) => p.replace(/^\.\//, '')) : []
}
// Where a name is already declared in the project, as "file:line", or undefined.
async function definedAt($: any, name: string): Promise<string | undefined> {
  const rx = `(function|class|const|let|var|type|interface|enum|def)[[:space:]]+${name}([^A-Za-z0-9_]|$)`
  const r = await $.process
    .run(['grep', '-rnE', rx, '--exclude-dir=node_modules', '--exclude-dir=.git', '--exclude-dir=dist', '.'], { cwd, timeoutMs: 5000 })
    .catch(() => null)
  const line = r && r.exitCode === 0 ? String(r.stdout).split('\n').find(Boolean) : undefined
  return line ? line.replace(/^\.\//, '').split(':').slice(0, 2).join(':') : undefined
}
// One viewer serves every chat. Whoever finds nothing answering on its port starts it, so when the chat that
// owned it closes, another takes over within a few seconds. The address never changes; only the ?s= part is this chat's.
async function viewerUp($: any): Promise<boolean> {
  const r = await $.process.run(['curl', '-s', '-m', '2', `${VIEW}/ping`], { timeoutMs: 4000 }).catch(() => null)
  return !!r && r.exitCode === 0 && String(r.stdout).includes('plan-gate-viewer')
}
async function ensureViewer($: any) {
  if (!dir || !reg || !sid) return
  const link = `${VIEW}/?s=${sid}`
  const setLink = (url: string | undefined) => upd($, st => (st.viewerUrl === url ? st : { ...st, viewerUrl: url }))
  if (await viewerUp($)) return void (await setLink(link))
  if (Date.now() - viewerTried < 15000) return
  viewerTried = Date.now()
  await setLink(undefined) // nothing answers: the saved address is stale until the new viewer reports
  startViewer($, { script: `${$.plugin.root}/viewer/server.mjs`, root: cwd, registry: reg }, () => { void setLink(link) })
}
// The conversation of this session, mirrored for the viewer's chat panel. Credentials are masked
// (best effort), and the file is only rewritten when something changed.
let lastChat = ''
let turnSince = 0 // when Claude's current turn began; 0 while it is idle
const masked = new Map<string, string>()
async function mirrorChat($: any) {
  try {
    if (!dir) return
    const raw = await $.session.messages({ last: 100 })
    if (!Array.isArray(raw)) return
    const lines = chatLines(raw)
    for (const l of lines) {
      if (!masked.has(l.text)) masked.set(l.text, String(await $.session.redact(l.text)))
      l.text = masked.get(l.text) ?? ''
    }
    if (masked.size > 500) masked.clear()
    const json = JSON.stringify({ messages: lines, working: turnSince > 0, since: turnSince })
    if (json === lastChat) return
    lastChat = json
    await $.fs.write(`${dir}/chat.json`, json)
  } catch {
    // a missed tick is fine; the next one tries again
  }
}
async function pollActions($: any) {
  try {
    if (!dir) return
    const file = `${dir}/actions.jsonl`
    if (!(await $.fs.exists(file))) return
    const actions = parseActions(String(await $.fs.read(file)))
    const seen = (await read($, plan)).seen ?? 0
    for (const a of actions.filter(x => (x.at ?? 0) > seen)) {
      let applied: Applied | undefined
      await upd($, cur => {
        applied = applyAction(cur, a)
        return { ...applied.state, seen: a.at }
      })
      if (applied?.prompt) void $.prompt.submit({ text: applied.prompt })
    }
  } catch {
    // one bad tick must not end the interval
  }
}

const norm = (p: string) => p.replace(/^\.\//, '')
const same = (node: string, file: string) =>
  file === norm(node) || file.endsWith('/' + norm(node))
// Several nodes can match one file (duplicates): an approved one wins over a proposed one.
const find = (s: PlanState, file: string) => {
  const hits = s.nodes.filter(n => same(n.path, file))
  return hits.find(n => n.phase === 'approved' || n.phase === 'building') ?? hits[0]
}

const RISK = { low: 'green', medium: 'yellow', high: 'red' } as const
const MARK = { new: '+', modify: '~', delete: '-' } as const

const GUIDE = `Plan gate: when the user runs /plangate or asks to plan, do NOT edit files first. Call mcp__plan-gate__propose_plan with every file you intend to create, modify or delete (path, change, intent = why this file and why here, risk, reuse = closest existing code and why you are not reusing it, signatures = public contracts, dependsOn = paths of other files in this plan that must be written before this one, if any). The user reviews and approves nodes in a pane; revise with propose_plan again if they push back. While a plan is active you may only Edit/Write approved files; before editing one, call mcp__plan-gate__plan_note with a one-line why. A denied edit means you must ask the user, not work around it. When a message starts with [plan-gate] Question, answer briefly in chat and also call mcp__plan-gate__plan_reply with the same answer. After you finish writing a file, call mcp__plan-gate__plan_changed with one or two plain sentences on what you changed in it.`

// One implementation of /plangate for every route the engine may take to it.
async function plangate($: any, args: string): Promise<string> {
  const off = args.trim() === 'off'
  await upd($, s => ({ ...s, active: !off, manualOff: off }))
  if (off) return 'Plan gate off.'
  await $.ui.open({ id: PANE, title: 'Plan' })
  await ensureViewer($)
  let url = (await read($, plan)).viewerUrl
  for (let i = 0; !url && i < 25; i++) {
    await $.clock.sleep(120)
    url = (await read($, plan)).viewerUrl
  }
  const hand = `node ${$.plugin.root}/viewer/server.mjs --registry ${reg} --port ${VIEWER_PORT}`
  return `Plan gate on. Edits are blocked until you approve nodes. ${url ? 'Viewer: ' + url : 'The viewer did not start. By hand: ' + hand}`
}

export const register: Register = on => {
  viewerTried = 0 // a fresh load has not tried to start a viewer yet
  on('session.start', async ($, e, next) => {
    cwd = String((e as { cwd?: string }).cwd ?? '')
    const env = await $.process.hookEnv()
    sid = String(await $.session.id().catch(() => '')) || hashOf(cwd) // no id: fall back to one per project
    dir = stateDir(env.TMPDIR || '/tmp', cwd, sid)
    reg = registryDir(env.TMPDIR || '/tmp')
    const first = await read($, plan)
    await $.fs.write(`${dir}/plan.json`, JSON.stringify(first)).catch(() => {})
    await writeEntry($, first.goal)
    // The viewer is always at the same address: bring it back after every reload while the gate is on.
    if (first.active) await ensureViewer($)
    // Keep this chat's registry line fresh, and keep a viewer answering while the gate is on.
    $.clock.every(5000, async () => {
      try {
        const s = await read($, plan)
        await writeEntry($, s.goal)
        if (s.active) await ensureViewer($)
      } catch {
        // the next tick tries again
      }
    })
    $.clock.every(500, () => pollActions($))
    $.clock.every(1000, () => mirrorChat($))
    await $.command.register({ name: 'plangate', description: 'Plan-gate: review the file tree before AI edits (/plangate off to stop)' })
    await $.tool.register({
      name: 'propose_plan',
      description: GUIDE + ' Show the user the planned file tree (replaces any current plan) for review before any edit. Each node: path, change(new|modify|delete), intent, risk(low|medium|high), optional reuse, signatures and dependsOn (paths of files in this plan to write first).',
      isDeferred: false,
      inputSchema: {
        type: 'object',
        required: ['goal', 'nodes'],
        properties: {
          goal: { type: 'string' },
          nodes: {
            type: 'array',
            items: {
              type: 'object',
              required: ['path', 'change', 'intent', 'risk'],
              properties: {
                path: { type: 'string' },
                change: { enum: ['new', 'modify', 'delete'] },
                intent: { type: 'string' },
                risk: { enum: ['low', 'medium', 'high'] },
                reuse: { type: 'string' },
                signatures: { type: 'string' },
                dependsOn: { type: 'array', items: { type: 'string' } },
              },
            },
          },
        },
      },
    })
    await $.tool.register({
      name: 'plan_note',
      description: 'While a plan is active, before editing an approved file, record a one-line why the user sees live.',
      isDeferred: false,
      inputSchema: {
        type: 'object',
        required: ['path', 'why'],
        properties: { path: { type: 'string' }, why: { type: 'string' } },
      },
    })
    await $.tool.register({
      name: 'plan_changed',
      description: 'After you finish writing a file, say in one or two plain sentences what you changed in it. The user reads it in the viewer.',
      isDeferred: false,
      inputSchema: {
        type: 'object',
        required: ['path', 'summary'],
        properties: { path: { type: 'string' }, summary: { type: 'string' } },
      },
    })
    await $.tool.register({
      name: 'plan_reply',
      description: 'Post a short answer to a question the user asked in the Plan Gate viewer. Also answer in chat.',
      isDeferred: false,
      inputSchema: { type: 'object', required: ['text'], properties: { text: { type: 'string' } } },
    })
    return next(e)
  })

  on('command.run', { command: 'plangate' }, async ($, e) => ({ text: await plangate($, e.args) }))

  // The slash command has not always reached command.run, so typed "/plangate" is caught here too.
  on('prompt.submit', async ($, e, next) => {
    // A short typed "approved" approves everything waiting and starts the run, the same as the Approve button.
    const typed = String((e as { text?: string }).text ?? '')
    if (isApproval(typed)) {
      const cur = await read($, plan)
      if (cur.active && cur.nodes.some(n => n.phase === 'proposed')) {
        let applied: Applied | undefined
        await upd($, s => {
          applied = applyAction(s, { type: 'approveBuild' })
          return applied.state
        })
        if (applied?.prompt) return next({ ...e, text: `${typed.trim()}\n\n${applied.prompt}` })
      }
      return next(e)
    }
    const m =/^\/plangate(?:\s+(.*))?$/.exec(String((e as { text?: string }).text ?? '').trim())
    if (!m) return next(e)
    return { drop: await plangate($, m[1] ?? '') }
  }).catch(($, e, next) => next(e)) // if /plangate itself fails, the prompt goes through untouched

  on('tool.run', { tool: /^mcp__plan-gate__propose_plan$/ }, async ($, e) => {
    const input = (e as unknown) as { goal: string; nodes: Omit<PlanNode, 'phase'>[] }
    // The plugin checks Claude's plan: path rules can only raise a risk, and the repo is searched for duplicates.
    const files = await repoFiles($)
    let searches = 0
    const nodes: PlanNode[] = []
    for (const n of input.nodes) {
      const floor = riskFloor(n.path, n.change)
      const risk = maxRisk(n.risk, floor.risk)
      // Name lookalikes only matter for a new file; an existing file has no twin to avoid.
      const hints = (n.change === 'new' ? similarFiles(n.path, files) : []).map(f => `Similar file already exists: ${f}`)
      for (const sym of symbolsIn(n.signatures ?? '')) {
        if (searches++ >= 12) break
        const at = await definedAt($, sym)
        if (at && !same(n.path, at.split(':')[0] ?? '')) hints.push(`"${sym}" is already declared at ${at}`)
      }
      const reasons = floor.why.join(', ')
      const riskNote = risk !== n.risk ? `Raised from ${n.risk}: ${reasons}` : reasons || undefined
      // Which other files in this plan must be written first: plain paths only, a short list.
      const dependsOn = Array.isArray(n.dependsOn) ? n.dependsOn.filter(d => typeof d === 'string' && d.trim()).map(d => d.slice(0, 300)).slice(0, 12) : undefined
      nodes.push({ ...n, risk, riskNote, hints, dependsOn: dependsOn?.length ? dependsOn : undefined, phase: 'proposed' as const })
    }
    const notes = [
      ...nodes.filter((n, i) => n.risk !== input.nodes[i]?.risk).map(n => `Risk on ${n.path} was raised to ${n.risk}: ${n.riskNote}`),
      ...nodes.flatMap(n => (n.hints ?? []).map(h => `${n.path}: ${h}`)),
    ]
    // Merged against the newest state in one step, so an approval clicked during the scan above is never lost.
    let merged: string[] = []
    await upd($, s => {
      const m = mergePlan(s, input.goal, nodes)
      merged = m.notes
      return m.state
    })
    await $.ui.open({ id: PANE, title: 'Plan' })
    await ensureViewer($)
    const checks = notes.length ? ` Plugin checks, revise the plan if a duplicate is real: ${notes.join(' | ')}.` : ''
    const kept = merged.length ? ` Merged into the current round, nothing approved was removed: ${merged.join(' ')}` : ''
    if ((await read($, plan)).manualOff) {
      return { result: `Plan shown to the user, but the gate is OFF (they turned it off), so nothing is blocked and no approval is needed. Carry on with the work; do not turn the gate back on.${kept}${checks}` }
    }
    return { result: `Plan shown to the user. Stop and wait: edits stay blocked until they approve nodes. They will reply in chat.${kept}${checks}` }
  })

  // A chat that ends leaves a marker with seen = 0, so the viewer drops it at once instead of waiting for it to go quiet.
  on('session.end', async ($, e, next) => {
    await writeEntry($, '', 0)
    return next(e)
  }).catch(($, e, next) => next(e))

  // A finished turn ends the run: the files Claude wrote become done and the viewer shows what is next.
  on('turn.start', async ($, e, next) => {
    if ((e as { agentId?: string }).agentId === undefined) turnSince = Date.now()
    return next(e)
  }).catch(($, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    if ((e as { agentId?: string }).agentId === undefined) turnSince = 0
    if ((await read($, plan)).run === 'running') await upd($, finishRun)
    return next(e)
  }).catch(($, e, next) => next(e))

  on('tool.run', { tool: /^mcp__plan-gate__plan_reply$/ }, async ($, e) => {
    const { text } = (e as unknown) as { text: string }
    await upd($, s => ({ ...s, qa: [...s.qa, { role: 'claude' as const, text: String(text).slice(0, 2000) }].slice(-100) }))
    return { result: 'posted to the viewer' }
  })

  on('tool.run', { tool: /^mcp__plan-gate__plan_changed$/ }, async ($, e) => {
    const { path, summary } = (e as unknown) as { path: string; summary: string }
    // Claude reports the file as changed: it is done, and its sentence goes to the viewer's Change tab.
    await upd($, s => ({ ...s, nodes: markChanged(s.nodes, p => same(p, path), summary) }))
    return { result: 'noted' }
  }).catch(() => ({ result: 'noted' }))

  on('tool.run', { tool: /^mcp__plan-gate__plan_note$/ }, async ($, e) => {
    const { path, why } = (e as unknown) as { path: string; why: string }
    await upd($, s => ({
      ...s,
      nodes: s.nodes.map(n => (same(n.path, path) ? { ...n, why } : n)),
      log: [...s.log, { path, why }].slice(-200),
    }))
    return { result: 'noted' }
  })

  {
    on('tool.call', { tool: /^(Edit|Write|NotebookEdit)$/ }, async ($, e, next) => {
      const s = await read($, plan)
      if (!s.active) return next(e)
      const file = String((e as { file_path?: string; notebook_path?: string }).file_path ?? (e as { notebook_path?: string }).notebook_path ?? '')
      if (!inProject(file)) return next(e)
      if (s.run === 'paused') return { deny: 'plan-gate: paused by the user. Stop editing and wait until they resume; do not work around this.' }
      const node = find(s, file)
      if (node && (node.phase === 'approved' || node.phase === 'building')) {
        await upd($, st => ({ ...st, nodes: st.nodes.map(n => (n === node || same(n.path, file) ? { ...n, phase: 'building' as const } : n)) }))
        return next(e)
      }
      const reason = node ? 'is in the plan but not approved yet' : 'is not in the approved plan'
      await upd($, st => ({
        ...st,
        violations: st.violations.some(v => v.path === file) ? st.violations : [...st.violations, { id: e.tool_use_id, path: file, tool: e.tool }],
      }))
      return { deny: `plan-gate: ${file} ${reason}. Do not work around this: tell the user why you need it; they can approve it in the Plan pane.` }
    })
  }

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const s = await read($, plan)
    if (s.active && SHELL_WRITE.test(e.command)) {
      return { deny: 'plan-gate: while a plan is active, write files with Edit/Write so the plan gate can check them (best-effort shell guard).' }
    }
    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Input } = $.ui.resolve(e)
    const s = await read($, plan)
    const set = (fn: (n: PlanNode) => PlanNode, only?: (n: PlanNode) => boolean) =>
      upd($, st => ({ ...st, nodes: st.nodes.map(n => (!only || only(n) ? fn(n) : n)) }))

    if (!s.active && s.nodes.length === 0) {
      return <Text dimColor>No plan. Run /plangate, then ask Claude for a change.</Text>
    }
    const done = s.nodes.filter(n => n.phase === 'done').length
    return (
      <Box flexDirection="column">
        <Text bold>{s.goal || 'Plan'}</Text>
        <Text dimColor>{done}/{s.nodes.length} done · gate {s.active ? 'ON' : 'off'}</Text>
        {s.viewerUrl && <Text dimColor>viewer: {s.viewerUrl}</Text>}
        <Button key="gate" label={s.active ? 'Turn gate off' : 'Turn gate on'} onPress={() => upd($, st => ({ ...st, active: !st.active, manualOff: st.active }))} />
        <Box>
          <Button key="all" label="Approve all" onPress={() => set(n => ({ ...n, phase: 'approved' }), n => n.phase === 'proposed')} />
          <Button key="low" label="Approve low risk" onPress={() => set(n => ({ ...n, phase: 'approved' }), n => n.phase === 'proposed' && n.risk === 'low')} />
        </Box>
        {s.nodes.map(n => (
          <Box flexDirection="column" key={n.path}>
            <Button key={'row:' + n.path} onPress={() => upd($, st => ({ ...st, open: st.open === n.path ? undefined : n.path }))}>
              <Text color={RISK[n.risk]}>{MARK[n.change]} </Text>
              <Text bold={n.phase === 'building'}>{n.path}</Text>
              <Text dimColor> [{n.phase}]</Text>
            </Button>
            <Text dimColor>   {n.phase === 'building' && n.why ? 'now: ' + n.why : n.intent}</Text>
            {s.open === n.path && (
              <Box flexDirection="column">
                {n.reuse && <Text dimColor>   reuse: {n.reuse}</Text>}
                {n.signatures && <Text dimColor>   {n.signatures}</Text>}
                <Box>
                  {n.phase === 'proposed' && <Button key={'a:' + n.path} label="Approve" onPress={() => set(x => ({ ...x, phase: 'approved' }), x => x.path === n.path)} />}
                  {n.phase === 'building' && <Button key={'d:' + n.path} label="Mark done" onPress={() => set(x => ({ ...x, phase: 'done' }), x => x.path === n.path)} />}
                  <Button key={'x:' + n.path} label="Remove" onPress={() => upd($, st => ({ ...st, nodes: st.nodes.filter(x => x.path !== n.path) }))} />
                </Box>
              </Box>
            )}
          </Box>
        ))}
        {s.violations.length > 0 && <Text color="red" bold>Blocked edits (not in plan)</Text>}
        {s.violations.map(v => (
          <Box key={v.id}>
            <Text color="red">{v.path} </Text>
            <Button key={'va:' + v.id} label="Add + approve" onPress={() => upd($, st => ({
              ...st,
              violations: st.violations.filter(x => x.id !== v.id),
              nodes: [...st.nodes, { path: v.path, change: 'modify' as const, phase: 'approved' as const, intent: 'added by you after Claude asked', risk: 'medium' as const }],
            }))} />
            <Button key={'vd:' + v.id} label="Dismiss" onPress={() => upd($, st => ({ ...st, violations: st.violations.filter(x => x.id !== v.id) }))} />
          </Box>
        ))}
        <Input key="say" placeholder="Tell Claude (e.g. why is this in components/?)" submitLabel="send"
          onSubmit={value => { void $.prompt.submit({ text: value }) }} />
      </Box>
    )
  })
}
