// Automatic hints on plan nodes. Pure functions, no engine calls, so the rules can be tested alone.
//   riskFloor: the lowest risk a path can have, whatever Claude says about it
//   symbolsIn / similarFiles: where Claude may be about to duplicate something that already exists
export type Risk = 'low' | 'medium' | 'high'
export type Change = 'new' | 'modify' | 'delete'

const ORDER: Record<Risk, number> = { low: 0, medium: 1, high: 2 }
export const maxRisk = (a: Risk, b: Risk): Risk => (ORDER[a] >= ORDER[b] ? a : b)

const HIGH: [RegExp, string][] = [
  [/(^|\/)(db|database|migrations?|schema|prisma)(\/|\.|$)/i, 'touches the database or its schema'],
  [/(^|\/)(auth|authn|authz|security|oauth|session)(\/|\.|-|_|$)/i, 'touches authentication or security'],
  [/(^|\/)(payments?|billing|checkout|stripe)(\/|\.|-|_|$)/i, 'touches payments'],
  [
    /(^|\/)(package(-lock)?\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.(toml|lock)|go\.(mod|sum)|requirements[^/]*\.txt|pyproject\.toml|Gemfile(\.lock)?)$/,
    'changes dependencies',
  ],
  [/(^|\/)\.env(\.|$)|secrets?|credentials|\.(pem|key)$/i, 'may hold secrets'],
  [/(^|\/)(Dockerfile|docker-compose[^/]*\.ya?ml)$|(^|\/)\.github\/workflows\/|(^|\/)(terraform|infra|deploy|k8s|helm)\//, 'changes build, CI or infrastructure'],
]
const MEDIUM: [RegExp, string][] = [
  [/(^|\/)(config|routes?|middleware|api|server)(\/|\.|$)/i, 'shared runtime code'],
  [/(^|\/)(server|app|main|index)\.(ts|tsx|js|mjs|py)$/, 'an application entry point'],
]
const isTest = (p: string) => /(^|\/)(tests?|__tests__|spec)\//.test(p) || /\.(test|spec)\.[a-z]+$/.test(p)

// The lowest risk this path can have. A test file never counts as high: it changes no behaviour by itself.
export function riskFloor(path: string, change: Change): { risk: Risk; why: string[] } {
  if (isTest(path)) return { risk: 'low', why: [] }
  let risk: Risk = 'low'
  const why: string[] = []
  if (change === 'delete') {
    risk = 'medium'
    why.push('deletes a file')
  }
  for (const [rx, reason] of HIGH) {
    if (rx.test(path)) {
      risk = 'high'
      why.push(reason)
    }
  }
  for (const [rx, reason] of MEDIUM) {
    if (rx.test(path)) {
      risk = maxRisk(risk, 'medium')
      why.push(reason)
    }
  }
  return { risk, why }
}

// Names a plan's signatures declare (functions, classes, consts, types), for a search of the repo.
export function symbolsIn(signatures: string): string[] {
  const seen = new Set<string>()
  const rx = /\b(?:function|class|const|let|var|type|interface|enum|def)\s+([A-Za-z_][A-Za-z0-9_]*)/g
  for (const m of signatures.matchAll(rx)) {
    const name = m[1]
    if (name && name.length >= 4) seen.add(name)
  }
  return [...seen].slice(0, 5)
}

const stemOf = (p: string) => (p.split('/').pop() ?? '').replace(/\.(test|spec)(?=\.)/, '').replace(/\.[^.]+$/, '')

// Existing files whose name looks like the planned one. Same folder first; at most three.
export function similarFiles(path: string, all: string[]): string[] {
  const stem = stemOf(path).toLowerCase()
  if (stem.length < 4) return []
  const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
  const hits = all.filter(f => {
    if (f === path || f.endsWith('/' + path)) return false
    if (isTest(f) && !isTest(path)) return false // a test file is not a copy of the code it covers
    const other = stemOf(f).toLowerCase()
    if (other.length < 4) return false
    return other === stem || (other.length >= 5 && stem.includes(other)) || (stem.length >= 5 && other.includes(stem))
  })
  const sameDir = (f: string) => (dir !== '' && f.startsWith(dir + '/') ? 0 : 1)
  return hits.sort((a, b) => sameDir(a) - sameDir(b) || a.length - b.length).slice(0, 3)
}
