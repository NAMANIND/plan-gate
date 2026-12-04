import { expect, test } from 'claude-code/testing'

const PANE = {
  plugin: 'plan-gate',
  component: 'Pane',
  requestId: 'plan-gate',
  props: {
    title: 'Plan',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
} as const

const node = (path: string, risk: 'low' | 'medium' | 'high') => ({
  path,
  change: 'modify' as const,
  phase: 'proposed' as const,
  intent: 'why',
  risk,
})
const seed = (active = true) => ({
  shape: 'plan-2',
  value: { active, goal: 'g', violations: [], log: [], qa: [], nodes: [node('a/x.ts', 'low'), node('a/y.ts', 'high')] },
})

// A tiny in-memory stand-in for the engine's state store.
function store(on: any, initial: unknown) {
  const box = { value: initial, version: 1 }
  on('state.get', () => ({ value: { value: box.value, version: box.version } }))
  on('state.set', (_: any, e: any) => {
    box.value = e.value
    box.version += 1
    return { value: { isSet: true, version: box.version } }
  })
  return box
}
let box: { value: any; version: number }
async function boot($: any, on: any, initial: unknown = seed(), cwd = '/proj') {
  box = store(on, initial)
  on('command.register', () => ({ value: { command: 'plangate' } }))
  on('tool.register', () => ({ value: { tool: 'x' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('tool.call', () => ({ result: {} }))
  await $.session.start({ cwd, surface: 'desktop', isInteractive: true })
}
const phases = async (_$: any) => (box.value.value.nodes as { phase: string }[]).map(n => n.phase)

test('Approve all approves every proposed node', async ($, on) => {
  await boot($, on)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'all' })
  expect(await phases($)).toEqual(['approved', 'approved'])
  await ui.unmount()
})

test('a row Approve approves only that node', async ($, on) => {
  await boot($, on, { ...seed(), value: { ...seed().value, open: 'a/x.ts' } })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'a:a/x.ts' })
  expect(await phases($)).toEqual(['approved', 'proposed'])
  await ui.unmount()
})

test('the gate turns off from the pane', async ($, on) => {
  await boot($, on)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'gate' })
  expect(box.value.value.active).toBe(false)
  await ui.unmount()
})

test('edits: blocked until approved, free outside the project', async ($, on) => {
  await boot($, on)
  const edit = (file_path: string) => $.tool.call({ tool: 'Edit', file_path, old_string: 'a', new_string: 'b' })

  const blocked = await edit('/proj/a/x.ts')
  expect(JSON.stringify(blocked)).toMatch(/not approved yet/)
  expect(JSON.stringify(await edit('/tmp/scratch.ts'))).not.toMatch(/plan-gate/)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'all' })
  await ui.unmount()
  expect(JSON.stringify(await edit('/proj/a/x.ts'))).not.toMatch(/plan-gate/)
})

test('a duplicate node: the approved one wins', async ($, on) => {
  const dup = { ...node('/proj/a/x.ts', 'medium'), phase: 'approved' as const }
  await boot($, on, { ...seed(), value: { ...seed().value, nodes: [node('a/x.ts', 'low'), dup] } })
  const r = await $.tool.call({ tool: 'Edit', file_path: '/proj/a/x.ts', old_string: 'a', new_string: 'b' })
  expect(JSON.stringify(r)).not.toMatch(/plan-gate/)
})

const ORIGIN = { kind: 'composer' } as any

test('typed /plangate off turns the gate off and answers with the reason', async ($, on) => {
  await boot($, on)
  const r = await ($ as any).prompt.submit({ text: '/plangate off', wait: false, origin: ORIGIN })
  expect(r.drop).toBe('Plan gate off.')
  expect(box.value.value.active).toBe(false)
})

test('the slash command route does the same', async ($, on) => {
  await boot($, on)
  const r = await ($ as any).command.run({ command: 'plangate', args: 'off', origin: ORIGIN, presentation: { layout: 'main', columns: 80 } })
  expect(r.text).toBe('Plan gate off.')
  expect(box.value.value.active).toBe(false)
})

test('an ordinary prompt is left alone', async ($, on) => {
  on('prompt.submit', (_: any, e: any) => ({ text: e.text }))
  await boot($, on)
  const r = await ($ as any).prompt.submit({ text: 'please plan the gate work', wait: false, origin: ORIGIN })
  expect(r.drop).toBeUndefined()
  expect(box.value.value.active).toBe(true)
})

const spawns = (on: any) => {
  const seen: string[][] = []
  on('process.hookEnv', () => ({ value: {} }))
  on('clock.every', () => ({ value: { cancel: () => {} } }))
  on('process.spawn', async function* (_: any, e: any) {
    seen.push([...e.argv])
    return { value: { code: 0, signal: null } }
  })
  return seen
}
// The viewer is started by fire-and-forget work, so let a few microtasks run.
const tick = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

test('a session start with the gate on starts the viewer on port 1234', async ($, on) => {
  const seen = spawns(on)
  await boot($, on, seed(true))
  await tick()
  expect(seen).toHaveLength(1)
  expect(seen[0]).toContain('--port')
  expect(seen[0]).toContain('1234')
})

test('a session start with the gate off starts nothing', async ($, on) => {
  const seen = spawns(on)
  await boot($, on, seed(false))
  await tick()
  expect(seen).toHaveLength(0)
})

test('a paused run refuses every edit, even to an approved file', async ($, on) => {
  const approved = { ...node('a/x.ts', 'low'), phase: 'approved' as const }
  await boot($, on, { ...seed(), value: { ...seed().value, run: 'paused', nodes: [approved] } })
  const r = await $.tool.call({ tool: 'Edit', file_path: '/proj/a/x.ts', old_string: 'a', new_string: 'b' })
  expect(JSON.stringify(r)).toMatch(/paused by the user/)
})

test('a running run still lets an approved file through', async ($, on) => {
  const approved = { ...node('a/x.ts', 'low'), phase: 'approved' as const }
  await boot($, on, { ...seed(), value: { ...seed().value, run: 'running', nodes: [approved] } })
  const r = await $.tool.call({ tool: 'Edit', file_path: '/proj/a/x.ts', old_string: 'a', new_string: 'b' })
  expect(JSON.stringify(r)).not.toMatch(/plan-gate/)
})

test('shell guard: redirects blocked, arrows in code are not', async ($, on) => {
  await boot($, on)
  const bash = (command: string) => $.tool.call({ tool: 'Bash', command })
  expect(JSON.stringify(await bash('echo hi > out.txt'))).toMatch(/plan-gate/)
  expect(JSON.stringify(await bash('sed -i s/a/b/ f.ts'))).toMatch(/plan-gate/)
  expect(JSON.stringify(await bash("node -e 'const f = x => x + 1; console.log(f(1))'"))).not.toMatch(/plan-gate/)
  expect(JSON.stringify(await bash('ls 2>&1'))).not.toMatch(/plan-gate/)
})
