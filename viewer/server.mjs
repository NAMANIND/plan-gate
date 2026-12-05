// Plan Gate viewer: a tiny local web server, no dependencies. One process serves every chat.
//   node server.mjs --registry <dir> [--port N]          shared viewer: chats are listed from the registry folder
//   node server.mjs --root <repo> --state <plan.json> [--actions <actions.jsonl>] [--port N]   one project, no registry
// Serves the page, pushes plan state over SSE, reads repo files for the editor pane,
// and appends the person's clicks (approve, reject, ask...) to that chat's actions file.
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const arg = (k, d) => {
  const i = process.argv.indexOf('--' + k)
  return i > -1 ? process.argv[i + 1] : d
}
const REGISTRY = arg('registry', '')
const PORT = Number(arg('port', 0))
const TOKEN = crypto.randomBytes(16).toString('hex')
const ENTRY_MAX_AGE = 60_000 // a chat silent for longer than this is no longer running (it stays listed as earlier)
const HISTORY_MAX_AGE = 7 * 24 * 60 * 60 * 1000 // ...for a week, read-only

const SKIP = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.cache', 'coverage', '.DS_Store'])
const SECRET = /(^|\/)(\.env(\..*)?|.*\.(pem|key|p12)|id_(rsa|ed25519).*|\.npmrc|credentials.*)$/i
const MAX_FILE = 300 * 1024
const EMPTY = { active: false, goal: '', nodes: [], violations: [], log: [], qa: [] }

// ---- one object per chat: its own project root, plan, actions file, baselines and open pages ----
const sessions = new Map() // id -> chat
function makeChat({ id, root, stateFile, actionsFile, chatFile, name }) {
  const ROOT = fs.realpathSync(path.resolve(root))
  const STATE = path.resolve(stateFile)
  const IS_GIT = (() => {
    const r = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: ROOT, encoding: 'utf8' })
    return r.status === 0 && r.stdout.trim() === 'true'
  })()
  const c = {
    id,
    name: name || path.basename(ROOT),
    ROOT,
    STATE,
    ACTIONS: path.resolve(actionsFile || path.join(path.dirname(STATE), 'actions.jsonl')),
    CHAT: path.resolve(chatFile || path.join(path.dirname(STATE), 'chat.json')),
    BASE_DIR: path.join(path.dirname(STATE), 'baseline'),
    IS_GIT,
    baseline: new Map(), // rel -> string[] | null (did not exist)
    baseRound: new Map(), // rel -> the plan's goal when the snapshot was taken
    clients: new Set(),
    last: '',
    lastChat: '',
    seen: Date.now(),
  }
  loadBaselines(c)
  fs.watchFile(c.STATE, { interval: 250 }, () => pushState(c))
  fs.watchFile(c.CHAT, { interval: 500 }, () => pushChat(c))
  return c
}
function dropChat(c) {
  fs.unwatchFile(c.STATE)
  fs.unwatchFile(c.CHAT)
  for (const res of c.clients) res.end()
  sessions.delete(c.id)
}

const readState = c => {
  try {
    return { ...EMPTY, ...JSON.parse(fs.readFileSync(c.STATE, 'utf8')) }
  } catch {
    return EMPTY
  }
}

// ---- the registry: every chat writes <id>.json here; the newest silent-for-a-minute ones are dropped ----
function parseEntry(text) {
  try {
    const e = JSON.parse(text)
    if (typeof e.id !== 'string' || typeof e.cwd !== 'string' || typeof e.dir !== 'string' || typeof e.seen !== 'number') return null
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(e.id)) return null
    // The state folder is one the plugin made; nothing else in the temp dir is read as a chat.
    if (!path.basename(e.dir).startsWith('plan-gate-') || !path.isAbsolute(e.dir) || !path.isAbsolute(e.cwd)) return null
    return { id: e.id, cwd: e.cwd, goal: String(e.goal ?? ''), dir: e.dir, seen: e.seen }
  } catch {
    return null
  }
}
function scanRegistry() {
  if (!REGISTRY) return
  let names = []
  try {
    names = fs.readdirSync(REGISTRY).filter(f => f.endsWith('.json'))
  } catch {
    names = []
  }
  const now = Date.now()
  const alive = new Set()
  for (const f of names) {
    let e = null
    try {
      e = parseEntry(fs.readFileSync(path.join(REGISTRY, f), 'utf8'))
    } catch {
      e = null
    }
    if (!e) continue
    // running while it keeps writing its entry; ended when silent or closed (seen 0); gone after a week
    let last = 0
    try {
      last = fs.statSync(path.join(e.dir, 'plan.json')).mtimeMs
    } catch {
      last = 0
    }
    const status = e.seen > 0 && now - e.seen <= ENTRY_MAX_AGE ? 'running' : now - Math.max(e.seen, last) <= HISTORY_MAX_AGE ? 'ended' : ''
    if (!status) {
      try {
        fs.unlinkSync(path.join(REGISTRY, f)) // a week old: forget it
      } catch {
        /* already gone */
      }
      continue
    }
    alive.add(e.id)
    const have = sessions.get(e.id)
    if (have) {
      have.seen = e.seen
      have.ended = status === 'ended'
      have.goal = e.goal || have.goal
      if (have.ROOT !== safeReal(e.cwd) || have.STATE !== path.join(e.dir, 'plan.json')) dropChat(have)
      else continue
    }
    try {
      if (!fs.existsSync(e.cwd)) continue
      const c = makeChat({ id: e.id, root: e.cwd, stateFile: path.join(e.dir, 'plan.json'), actionsFile: path.join(e.dir, 'actions.jsonl'), chatFile: path.join(e.dir, 'chat.json') })
      c.seen = e.seen
      c.ended = status === 'ended'
      c.goal = e.goal
      sessions.set(e.id, c)
      snapshot(c, readState(c))
    } catch {
      // a folder that cannot be read is not a chat we can show
    }
  }
  for (const c of [...sessions.values()]) if (!alive.has(c.id)) dropChat(c)
}
function safeReal(p) {
  try {
    return fs.realpathSync(p)
  } catch {
    return ''
  }
}
// When this chat's plan or gate state last changed. Every open chat refreshes its registry 'seen' time every few
// seconds, so that cannot tell which chat the user just worked in; the state file's modified time can.
function activityOf(c) {
  try {
    return fs.statSync(c.STATE).mtimeMs
  } catch {
    return 0
  }
}
// The chat's own title (what Claude names it, or the person renamed it to). It is only kept in the chat's transcript, so
// find that file by chat id and read just the end of it for the newest custom-title line: one field, never the
// conversation. Cached by the file's size and time; empty if there is no title or anything about this fails.
const CONFIG = process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME || '', '.claude')
const titles = new Map() // chat id -> { file, sig, title }
function transcriptOf(id) {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) return ''
  const base = path.join(CONFIG, 'projects')
  try {
    for (const d of fs.readdirSync(base)) {
      const f = path.join(base, d, id + '.jsonl')
      if (fs.existsSync(f)) return f
    }
  } catch {
    /* no projects folder */
  }
  return ''
}
function titleOf(c) {
  try {
    let t = titles.get(c.id)
    if (!t || !t.file || !fs.existsSync(t.file)) {
      t = { file: transcriptOf(c.id), sig: '', title: '' }
      titles.set(c.id, t)
    }
    if (!t.file) return ''
    const st = fs.statSync(t.file)
    const sig = st.size + ':' + st.mtimeMs
    if (sig === t.sig) return t.title
    t.sig = sig
    const len = Math.min(st.size, 256 * 1024)
    const buf = Buffer.alloc(len)
    const fd = fs.openSync(t.file, 'r')
    try {
      fs.readSync(fd, buf, 0, len, st.size - len)
    } finally {
      fs.closeSync(fd)
    }
    const lines = buf.toString('utf8').split('\n').filter(l => l.includes('"custom-title"'))
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const j = JSON.parse(lines[i])
        if (j.type === 'custom-title' && typeof j.customTitle === 'string' && j.customTitle.trim()) return (t.title = j.customTitle.trim().slice(0, 120))
      } catch {
        /* a line cut by the read window */
      }
    }
    return t.title
  } catch {
    return ''
  }
}
// The chats the page can switch between: one with a plan or the gate on, newest activity first.
function listChats() {
  return [...sessions.values()]
    .map(c => ({ c, s: readState(c) }))
    .filter(x => x.s.active || x.s.nodes.length > 0 || (x.c.ended && (x.s.goal || x.c.goal)))
    .sort((a, b) => (a.c.ended ? 1 : 0) - (b.c.ended ? 1 : 0) || activityOf(b.c) - activityOf(a.c) || b.c.seen - a.c.seen)
    .map(({ c, s }) => ({
      id: c.id,
      name: c.name,
      folder: c.ROOT,
      title: titleOf(c),
      ended: !!c.ended,
      last: activityOf(c),
      total: s.nodes.length,
      done: s.nodes.filter(n => n.phase === 'done').length,
      goal: s.goal || c.goal || '',
      waiting: s.nodes.filter(n => n.phase === 'proposed').length,
      running: s.run === 'running',
      paused: s.run === 'paused',
    }))
}
function pickChat(url) {
  const id = url.searchParams.get('s')
  if (id) return sessions.get(id) || null
  // listChats puts running chats before ended ones, then the most recently active first
  return listChats().map(x => sessions.get(x.id))[0] || [...sessions.values()][0] || null
}

// ---- repo tree ----
function walk(dir, depth, budget) {
  if (depth > 8 || budget.n > 4000) return []
  let names = []
  try {
    names = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  names = names.filter(d => !SKIP.has(d.name)).sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1))
  return names.map(d => {
    budget.n++
    if (d.isDirectory()) return { n: d.name, d: walk(path.join(dir, d.name), depth + 1, budget) }
    return { n: d.name }
  })
}

// ---- safe file access: only inside this chat's own project ----
function resolveInside(c, rel) {
  const abs = path.resolve(c.ROOT, rel)
  if (abs !== c.ROOT && !abs.startsWith(c.ROOT + path.sep)) return null
  try {
    const real = fs.realpathSync(abs)
    if (real !== c.ROOT && !real.startsWith(c.ROOT + path.sep)) return null
    return real
  } catch {
    return abs // does not exist yet (a planned new file)
  }
}
function readLines(c, rel) {
  if (SECRET.test(rel)) return { exists: true, lines: ['(hidden: this looks like a secret file)'], note: 'hidden' }
  const abs = resolveInside(c, rel)
  if (!abs) return { exists: false, lines: [], note: 'outside' }
  try {
    const st = fs.statSync(abs)
    if (!st.isFile()) return { exists: false, lines: [], note: 'notfile' }
    if (st.size > MAX_FILE) return { exists: true, lines: ['(file too large to preview)'], note: 'large' }
    const text = fs.readFileSync(abs, 'utf8')
    if (text.includes('\0')) return { exists: true, lines: ['(binary file)'], note: 'binary' }
    const lines = text.split('\n')
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop() // a final newline is not a line
    return { exists: true, lines, eol: text.endsWith('\n') }
  } catch {
    return { exists: false, lines: [] }
  }
}

// When a file was last changed on disk, so a save can tell that someone else got there first.
function mtimeOf(c, rel) {
  const abs = resolveInside(c, rel)
  try {
    return abs ? fs.statSync(abs).mtimeMs : 0
  } catch {
    return 0
  }
}

// ---- baselines: what a file looked like before Claude touched it, to mark added lines ----
// The snapshots are also kept on disk next to the plan, so the diff survives a plugin reload.
const baseKey = rel => crypto.createHash('sha1').update(rel).digest('hex')
function saveBaseline(c, rel) {
  try {
    fs.mkdirSync(c.BASE_DIR, { recursive: true, mode: 0o700 })
    const entry = { rel, lines: c.baseline.get(rel), round: c.baseRound.get(rel) }
    fs.writeFileSync(path.join(c.BASE_DIR, baseKey(rel) + '.json'), JSON.stringify(entry), { mode: 0o600 })
  } catch {
    // the snapshot still works in memory
  }
}
function loadBaselines(c) {
  let names = []
  try {
    names = fs.readdirSync(c.BASE_DIR)
  } catch {
    return
  }
  for (const f of names) {
    try {
      const d = JSON.parse(fs.readFileSync(path.join(c.BASE_DIR, f), 'utf8'))
      if (typeof d.rel !== 'string' || !(d.lines === null || Array.isArray(d.lines))) continue
      c.baseline.set(d.rel, d.lines)
      c.baseRound.set(d.rel, d.round)
    } catch {
      // a damaged snapshot is skipped
    }
  }
}
const norm = (c, p) => {
  let q = p.replace(/^\.\//, '')
  if (q.startsWith(c.ROOT + '/')) q = q.slice(c.ROOT.length + 1)
  return q
}
function relFor(c, nodePath, all) {
  const q = norm(c, nodePath)
  if (all.has(q)) return q
  const hit = [...all].filter(f => f.endsWith('/' + q))
  return hit.length === 1 ? hit[0] : q
}
function listFiles(tree, prefix = '', out = new Set()) {
  for (const e of tree) {
    const p = prefix ? prefix + '/' + e.n : e.n
    if (e.d) listFiles(e.d, p, out)
    else out.add(p)
  }
  return out
}
function snapshot(c, state) {
  const all = listFiles(walk(c.ROOT, 0, { n: 0 }))
  for (const n of state.nodes) {
    // Once Claude has started on a file, its before-snapshot is frozen.
    if (n.phase === 'building' || n.phase === 'done') continue
    const rel = relFor(c, n.path, all)
    if (SECRET.test(rel)) continue
    // A file waiting for review is untouched, so snapshot it again. One already approved keeps its snapshot,
    // unless that snapshot belongs to an older plan.
    const fresh = !c.baseline.has(rel) || c.baseRound.get(rel) !== state.goal || n.phase === 'proposed'
    if (!fresh) continue
    const r = readLines(c, rel)
    const lines = r.exists ? r.lines : null
    const same = c.baseline.has(rel) && JSON.stringify(c.baseline.get(rel)) === JSON.stringify(lines) && c.baseRound.get(rel) === state.goal
    if (same) continue
    c.baseline.set(rel, lines)
    c.baseRound.set(rel, state.goal)
    saveBaseline(c, rel)
  }
}
// Which lines of `b` are not in the baseline `a`: a plain LCS, guarded for size.
function addedLines(a, b) {
  if (a === null) return b.map(() => true)
  if (a.length * b.length > 4_000_000) return b.map(l => !a.includes(l))
  const dp = Array.from({ length: a.length + 1 }, () => new Int32Array(b.length + 1))
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
  const added = b.map(() => true)
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      added[j] = false
      i++
      j++
    } else if (dp[i + 1][j] >= dp[i][j + 1]) i++
    else j++
  }
  return added
}

// A real diff against the baseline: every line is kept, as context, an addition or a removal.
function diffOps(a, b) {
  if (a === null) return b.map(t => ['+', t])
  const n = a.length
  const m = b.length
  if (n * m > 4_000_000) return [...a.map(t => ['-', t]), ...b.map(t => ['+', t])]
  const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1))
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
  const ops = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) ops.push([' ', a[i++]]), j++
    else if (dp[i + 1][j] >= dp[i][j + 1]) ops.push(['-', a[i++]])
    else ops.push(['+', b[j++]])
  }
  while (i < n) ops.push(['-', a[i++]])
  while (j < m) ops.push(['+', b[j++]])
  return ops
}
// Keep 3 lines around each change, number the lines, and fold the rest into "N unchanged lines".
function withContext(ops, ctx = 3) {
  const keep = ops.map(() => false)
  ops.forEach((o, i) => {
    if (o[0] === ' ') return
    for (let k = Math.max(0, i - ctx); k <= Math.min(ops.length - 1, i + ctx); k++) keep[k] = true
  })
  const out = []
  let oldNo = 0
  let newNo = 0
  let skipped = 0
  ops.forEach((o, i) => {
    if (o[0] !== '+') oldNo++
    if (o[0] !== '-') newNo++
    if (!keep[i]) return void skipped++
    if (skipped) out.push(['~', String(skipped), 0, 0])
    skipped = 0
    out.push([o[0], o[1], o[0] === '+' ? 0 : oldNo, o[0] === '-' ? 0 : newNo])
  })
  if (skipped) out.push(['~', String(skipped), 0, 0])
  return out
}

// ---- live state over SSE: each page hears only the chat it is looking at ----
function pushState(c) {
  const s = readState(c)
  // The title and ended flag ride along, so a live update never drops them from the page.
  const json = JSON.stringify({ ...s, title: titleOf(c), ended: !!c.ended })
  if (json === c.last) return
  c.last = json
  snapshot(c, s)
  for (const res of c.clients) res.write(`event: state\ndata: ${json}\n\n`)
}
// The session chat the plugin mirrors into chat.json, pushed to the page as it changes.
const readChat = c => {
  try {
    return JSON.parse(fs.readFileSync(c.CHAT, 'utf8'))
  } catch {
    return { messages: [] }
  }
}
function pushChat(c) {
  const json = JSON.stringify(readChat(c))
  if (json === c.lastChat) return
  c.lastChat = json
  for (const res of c.clients) res.write(`event: chat\ndata: ${json}\n\n`)
}
setInterval(() => {
  for (const c of sessions.values()) for (const res of c.clients) res.write(': ping\n\n')
}, 25000).unref()

// The tab icon: a door frame with the door swung slightly open, a warm light in the opening.
const ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">' +
  '<rect x="5" y="2" width="22" height="28" rx="1.5" fill="#F2D6A2" stroke="#2B2926" stroke-width="2.6"/>' +
  '<polygon points="5.8,2.8 19,6.6 19,25.4 5.8,29.2" fill="#C15F3C" stroke="#2B2926" stroke-width="1.4" stroke-linejoin="round"/>' +
  '<circle cx="16" cy="16.5" r="1.4" fill="#FAF9F5"/></svg>'

// ---- http ----
const send = (res, code, body, type = 'application/json') => {
  res.writeHead(code, { 'content-type': type + '; charset=utf-8', 'cache-control': 'no-store' })
  res.end(typeof body === 'string' ? body : JSON.stringify(body))
}
const server = http.createServer((req, res) => {
  const host = (req.headers.host || '').split(':')[0]
  if (host !== '127.0.0.1' && host !== 'localhost') return send(res, 403, { error: 'bad host' })
  const url = new URL(req.url, 'http://x')

  // Another chat asks this before deciding whether to start a viewer of its own.
  if (url.pathname === '/ping') return send(res, 200, { app: 'plan-gate-viewer' })
  // Browsers ask for the icon on their own, with no token, so it is served here like the page.
  if (url.pathname === '/favicon.svg' || url.pathname === '/favicon.ico') {
    res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=3600' })
    return res.end(ICON)
  }
  if (url.pathname === '/') {
    const html = fs.readFileSync(path.join(here, 'index.html'), 'utf8').replace('__TOKEN__', TOKEN)
    return send(res, 200, html, 'text/html')
  }
  if (url.pathname === '/app.js') return send(res, 200, fs.readFileSync(path.join(here, 'app.js'), 'utf8'), 'text/javascript')

  if (url.searchParams.get('t') !== TOKEN) return send(res, 401, { error: 'bad token' })

  scanRegistry()
  if (url.pathname === '/sessions') return send(res, 200, { chats: listChats() })
  const c = pickChat(url)
  if (!c) return send(res, 404, { error: 'no such chat' })
  // An earlier chat is only to look at: no saves, no approvals. If that chat is resumed it becomes running again.
  if (c.ended && req.method === 'POST') return send(res, 409, { error: 'this chat has ended: it is read-only' })

  if (url.pathname === '/state') {
    const s = readState(c)
    snapshot(c, s)
    return send(res, 200, { ...s, chatId: c.id, chatName: c.name, title: titleOf(c), ended: !!c.ended })
  }
  if (url.pathname === '/tree') return send(res, 200, { root: c.ROOT, name: path.basename(c.ROOT), tree: walk(c.ROOT, 0, { n: 0 }), git: c.IS_GIT })
  if (url.pathname === '/diff') {
    const rel = norm(c, url.searchParams.get('path') || '')
    const r = readLines(c, rel)
    const b = c.baseline.has(rel) ? c.baseline.get(rel) : undefined
    if (b === undefined || !r.exists || r.note) return send(res, 200, { ops: [], adds: 0, dels: 0, isNew: false, hadBaseline: b !== undefined, exists: r.exists })
    const ops = diffOps(b, r.lines)
    const adds = ops.filter(o => o[0] === '+').length
    const dels = ops.filter(o => o[0] === '-').length
    return send(res, 200, { ops: withContext(ops), adds, dels, isNew: b === null, hadBaseline: true, exists: true })
  }
  if (url.pathname === '/file') {
    const rel = norm(c, url.searchParams.get('path') || '')
    const r = readLines(c, rel)
    const b = c.baseline.has(rel) ? c.baseline.get(rel) : undefined
    const adds = b === undefined ? r.lines.map(() => false) : r.exists ? addedLines(b, r.lines) : []
    return send(res, 200, { ...r, rel, adds, hadBaseline: b !== undefined, mtime: mtimeOf(c, rel) })
  }
  if (url.pathname === '/chat') return send(res, 200, readChat(c))
  // The editor saves here. Only an existing file inside this chat's project, never a secret or .git, and only
  // if it is unchanged on disk since the page loaded it: a save never overwrites someone else's edit.
  if (url.pathname === '/save' && req.method === 'POST') {
    let body = ''
    req.on('data', d => {
      body += d
      if (body.length > 3_000_000) req.destroy()
    })
    req.on('end', () => {
      try {
        const a = JSON.parse(body)
        const rel = norm(c, String(a.path || ''))
        if (!rel || typeof a.text !== 'string' || SECRET.test(rel) || rel.split('/').includes('.git')) return send(res, 403, { error: 'not allowed' })
        const abs = resolveInside(c, rel)
        if (!abs) return send(res, 403, { error: 'outside the project' })
        let st
        try {
          st = fs.statSync(abs)
        } catch {
          return send(res, 404, { error: 'no such file' })
        }
        if (!st.isFile()) return send(res, 404, { error: 'not a file' })
        if (Math.abs(st.mtimeMs - Number(a.mtime)) > 1) return send(res, 409, { changed: true, mtime: st.mtimeMs })
        fs.writeFileSync(abs, a.text)
        send(res, 200, { ok: true, mtime: fs.statSync(abs).mtimeMs })
      } catch {
        send(res, 400, { error: 'bad save' })
      }
    })
    return
  }
  if (url.pathname === '/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' })
    c.clients.add(res)
    req.on('close', () => c.clients.delete(res))
    res.write(`event: state\ndata: ${JSON.stringify({ ...readState(c), title: titleOf(c), ended: !!c.ended })}\n\n`)
    res.write(`event: chat\ndata: ${JSON.stringify(readChat(c))}\n\n`)
    return
  }
  if (url.pathname === '/action' && req.method === 'POST') {
    let body = ''
    req.on('data', d => {
      body += d
      if (body.length > 10_000) req.destroy()
    })
    req.on('end', () => {
      try {
        const a = JSON.parse(body)
        if (typeof a.type !== 'string') throw new Error('type')
        fs.appendFileSync(c.ACTIONS, JSON.stringify({ ...a, at: Date.now() }) + '\n')
        send(res, 200, { ok: true })
      } catch {
        send(res, 400, { error: 'bad action' })
      }
    })
    return
  }
  send(res, 404, { error: 'not found' })
})

// One project, no registry: the old way of starting it by hand.
if (!REGISTRY) {
  const root = arg('root', process.cwd())
  const stateFile = arg('state', path.join(here, 'plan.json'))
  const c = makeChat({ id: 'main', root, stateFile, actionsFile: arg('actions', ''), chatFile: arg('chat', '') })
  sessions.set('main', c)
}
scanRegistry()
setInterval(scanRegistry, 2000).unref()

// The plugin asks for one fixed port so the link never changes. After a reload the old process may still
// be letting go of it, so wait for it. If another program really holds it, say so and stop: no random port.
// (A second viewer started by another chat at the same moment finds the port taken and exits quietly.)
let tries = 0
const up = () => {
  const { port } = server.address()
  console.log(`PLAN_GATE_VIEWER http://127.0.0.1:${port}/`)
  for (const c of sessions.values()) snapshot(c, readState(c))
}
server.on('error', err => {
  if (err.code !== 'EADDRINUSE' || PORT === 0) throw err
  if (++tries <= 20) return void setTimeout(() => server.listen(PORT, '127.0.0.1'), 300)
  console.log(`PLAN_GATE_VIEWER_ERROR port ${PORT} is in use by another program`)
  process.exit(1)
})
server.once('listening', up)
server.listen(PORT, '127.0.0.1')
