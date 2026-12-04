import { expect, test } from 'claude-code/testing'

import { maxRisk, riskFloor, similarFiles, symbolsIn } from './hints'

test('database, auth, dependency and CI paths are high', () => {
  for (const p of ['src/db/schema.ts', 'migrations/001_init.sql', 'src/auth/session.ts', 'package.json', 'pnpm-lock.yaml', '.env.local', '.github/workflows/ci.yml', 'Dockerfile']) {
    expect(riskFloor(p, 'modify').risk).toBe('high')
  }
})

test('shared runtime code is medium, plain code is low', () => {
  expect(riskFloor('src/middleware/rateLimit.ts', 'new').risk).toBe('medium')
  expect(riskFloor('src/server.ts', 'modify').risk).toBe('medium')
  expect(riskFloor('src/utils/format.ts', 'new').risk).toBe('low')
})

test('a delete is at least medium', () => {
  expect(riskFloor('src/utils/format.ts', 'delete').risk).toBe('medium')
})

test('tests never count as high, even for auth', () => {
  expect(riskFloor('tests/auth.test.ts', 'modify')).toEqual({ risk: 'low', why: [] })
  expect(riskFloor('src/auth/login.spec.ts', 'new').risk).toBe('low')
})

test('the reasons say why', () => {
  expect(riskFloor('src/db/schema.ts', 'modify').why.join(' ')).toMatch(/database/)
})

test('maxRisk only ever raises', () => {
  expect(maxRisk('low', 'high')).toBe('high')
  expect(maxRisk('high', 'low')).toBe('high')
  expect(maxRisk('medium', 'medium')).toBe('medium')
})

test('symbols come from declarations, short names are skipped', () => {
  const sig = 'export function rateLimit(opts: Opts): Middleware\nexport const LIMITS: Record<Route, X>\ntype T = 1\nclass Foo {}'
  expect(symbolsIn(sig)).toEqual(['rateLimit', 'LIMITS'])
})

test('similar files: same name elsewhere, same folder first, never itself', () => {
  const all = ['src/utils/rateLimit.ts', 'src/middleware/rateLimiter.ts', 'src/middleware/auth.ts', 'src/middleware/rateLimit.ts']
  const hits = similarFiles('src/middleware/rateLimit.ts', all)
  expect(hits).not.toContain('src/middleware/rateLimit.ts')
  expect(hits[0]).toBe('src/middleware/rateLimiter.ts')
  expect(hits).toContain('src/utils/rateLimit.ts')
  expect(hits).not.toContain('src/middleware/auth.ts')
})

test('a test file is not a similar file for a non-test path', () => {
  expect(similarFiles('hooks/bridge2.ts', ['hooks/bridge.ts', 'hooks/bridge.test.ts'])).toEqual(['hooks/bridge.ts'])
})

test('a test file matches the code file it covers', () => {
  expect(similarFiles('tests/rateLimit.test.ts', ['src/rateLimit.ts', 'src/other.ts'])).toEqual(['src/rateLimit.ts'])
})
