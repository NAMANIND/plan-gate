// Plan Gate viewer page. Plain browser JS, no build step.
// Data: GET /state, /tree, /file, /diff, /chat (+ live /events). Clicks go out as POST /action; edits as POST /save.
(function () {
  var TOKEN = document.querySelector('meta[name="pg-token"]').content
  var S = { active: false, goal: '', nodes: [], violations: [], log: [], qa: [] }
  var ROOT = '', REPO = '', TREE = [], GIT = false
  var FILES = {} // rel -> { exists, lines, eol, mtime, adds, hadBaseline }
  var DIFFS = {} // rel -> { ops, adds, dels, hadBaseline, exists }
  var EDIT = {} // rel -> { text, base, dirty, conflict, serverMtime, saving }
  var CHAT = [] // the session's conversation, mirrored by the plugin
  var CHATSTATE = { working: false, since: 0 } // whether Claude is mid-turn, and since when
  // Several files can be open as tabs. ui.sel says which waiting files are ticked: ticked unless it is set to false.
  var ui = { view: 'tree', file: '', tabs: [], sel: {}, dirs: {}, local: [], tg: {}, aboutPick: {}, primary: null, live: false }
  var prevPhase = {}
  var prevGoal = ''
  var CH = {}, ALL = new Set()

  // ---- settings: kept in this browser only, in one entry ----
  var SKEY = 'plan-gate-settings'
  var SET = { theme: 'light', autosave: true, chatOpen: true }
  try {
    var rawSet = JSON.parse(localStorage.getItem(SKEY) || '{}')
    if (rawSet.theme === 'light' || rawSet.theme === 'dark' || rawSet.theme === 'system') SET.theme = rawSet.theme
    if (typeof rawSet.autosave === 'boolean') SET.autosave = rawSet.autosave
    if (typeof rawSet.chatOpen === 'boolean') SET.chatOpen = rawSet.chatOpen
  } catch (e) { /* no storage or a broken entry: the defaults stand */ }
  function keepSettings() { try { localStorage.setItem(SKEY, JSON.stringify(SET)) } catch (e) { /* private window: not kept */ } }
  var darkQuery = window.matchMedia('(prefers-color-scheme: dark)')
  function applyTheme() {
    document.documentElement.dataset.theme = SET.theme === 'system' ? (darkQuery.matches ? 'dark' : 'light') : SET.theme
  }
  function applySettings() {
    applyTheme()
    document.documentElement.classList.toggle('panel-hidden', !SET.chatOpen)
    document.querySelectorAll('#themeseg button').forEach(function (b) { b.setAttribute('aria-pressed', String(b.dataset.theme === SET.theme)) })
    document.getElementById('autosw').setAttribute('aria-checked', String(SET.autosave))
  }
  var ASAVE = {} // rel -> autosave timer

  // Which chat this page is looking at: ?s= in the address, else the last one used. Every request carries it,
  // so each browser tab can show a different chat or project.
  var LASTKEY = 'plan-gate-last-chat'
  var SID = new URLSearchParams(location.search).get('s') || ''
  // No ?s= in the address: let the server pick the chat that was most recently active, not a remembered one.
  function withChat(u) { return u + (u.indexOf('?') < 0 ? '?' : '&') + 't=' + TOKEN + (SID ? '&s=' + encodeURIComponent(SID) : '') }
  function api(u, o) {
    return fetch(withChat(u), o).then(function (r) { return r.json() })
  }
  function post(a) {
    return api('/action', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(a) })
  }
  function $(id) { return document.getElementById(id) }
  function el(t, c, h) { var e = document.createElement(t); if (c) e.className = c; if (h != null) e.innerHTML = h; return e }
  function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') }

  // ---- tiny syntax colouring ----
  var RX = /(\/\/.*$|#.*$)|('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")|\b(import|export|from|const|return|function|if|else|new|async|await|type|let|for|default|class|def|interface)\b|\b(\d[\d_]*)\b/g
  function hl(s) {
    var o = '', i = 0, m
    RX.lastIndex = 0
    while ((m = RX.exec(s))) {
      o += esc(s.slice(i, m.index))
      var c = m[1] ? 'com' : m[2] ? 'str' : m[3] ? 'kw' : 'num'
      o += '<span class="' + c + '">' + esc(m[0]) + '</span>'
      i = m.index + m[0].length
      if (m[0].length === 0) RX.lastIndex++
    }
    return o + esc(s.slice(i))
  }
  function icon(name) { var e = name.split('.').pop(); return ({ ts: 'TS', tsx: 'TSX', js: 'JS', mjs: 'JS', json: '{ }', md: 'M↓', sql: 'SQL', html: '<>', css: 'CSS' })[e] || '·' }

  // Filled triangles for folders, thin angle chevrons for sections: the same two shapes as the editor's own explorer.
  function triHtml(open) {
    return '<span class="tri"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="' + (open ? 'M3 5.5h10L8 11.5z' : 'M5.5 3v10L11.5 8z') + '"/></svg></span>'
  }
  function chevSvg(dir) {
    var d = { up: 'M3.5 10l4.5-4.5L12.5 10', down: 'M3.5 6l4.5 4.5L12.5 6', left: 'M10 3.5L5.5 8 10 12.5', right: 'M6 3.5L10.5 8 6 12.5' }[dir]
    return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="' + d + '" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>'
  }

  // One mark per state, each with its own colour and a hover label. The legend in the page explains them.
  var STATUS = {
    proposed: { g: '○', t: 'Waiting for your review' },
    approved: { g: '●', t: 'Approved: Claude may write it' },
    building: { g: '●', t: 'Claude is writing it now' },
    done: { g: '✓', t: 'Written by Claude' },
    blocked: { g: '⊘', t: 'Blocked: not in the plan' }
  }
  // One dot says where a file stands. Three ideas, kept apart:
  //  - in this run: every approved or building file of the run Claude is on shows the in-progress dot at once;
  //  - waiting on a file: a clock icon, for a file whose dependency is not written yet;
  //  - Queued (a word): only for a file in a later run than the active one, or one with a further ask waiting behind it.
  var CLOCK = '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M8 4.6V8l2.3 1.4"/></svg>'
  // A small v2 badge: this file was written, and another change to it is waiting.
  var V2 = '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="1.5" y="3.2" width="13" height="9.6" rx="2.4" stroke-width="1.5"/><path d="M4.2 6.1l1.5 3.8 1.5-3.8" stroke-width="1.4"/><path d="M8.9 6.9a1.3 1.3 0 0 1 2.4.7c0 1-1.2 1.4-2.4 2.3h2.6" stroke-width="1.4"/></svg>'
  function goingNode(n) { return n.phase === 'approved' || n.phase === 'building' }
  function activeRun() {
    var b = S.nodes.filter(function (n) { return goingNode(n) && typeof n.batch === 'number' }).map(function (n) { return n.batch })
    return b.length ? Math.min.apply(null, b) : undefined
  }
  function inLaterRun(n) { var a = activeRun(); return goingNode(n) && typeof n.batch === 'number' && a !== undefined && n.batch > a }
  function isQueued(c) { return !!(c && c.node && (c.node.mark === 'queued' || inLaterRun(c.node))) }
  // The files this one needs written first that are not done yet.
  function waitingOn(c) {
    if (!c.node || !c.node.dependsOn) return []
    return c.node.dependsOn.map(function (d) { return resolve(d) }).filter(function (rel) { return CH[rel] && CH[rel].phase !== 'done' && rel !== c.rel })
  }
  function dotFor(c) {
    var ph = c.phase, mk = c.node && c.node.mark
    if (ph === 'proposed' && mk === 'again') return { g: V2, cls: 'again', t: 'Waiting: another change to a file Claude already wrote' }
    if (ph === 'proposed' && mk === 'new') return { g: '○', cls: 'proposed', t: 'Waiting for your review: Claude added this file to the plan' }
    if (c.node && goingNode(c.node)) {
      if (inLaterRun(c.node)) return { g: 'Queued', cls: 'queued', t: 'Queued: approved in a later run, it starts when the current run ends' }
      var wait = waitingOn(c)
      if (ph === 'approved' && wait.length && mk !== 'queued') {
        return { g: CLOCK, cls: 'wait', t: 'Waiting for ' + wait.map(function (r) { return r.split('/').pop() }).join(', ') + ' to be written first' }
      }
      return {
        g: '●', cls: 'building', pill: mk === 'queued',
        t: (ph === 'building' ? 'Claude is writing it now' : 'In this run: Claude will write it') + (mk === 'queued' ? ', and another change is queued after this' : '')
      }
    }
    var s = STATUS[ph] || { g: '·', t: ph }
    return { g: s.g, cls: ph, t: s.t }
  }
  var RISK_LABEL = { low: 'low', medium: 'med', high: 'high' }
  var RISK_HINT = { low: 'Low risk: small and easy to undo', medium: 'Medium risk: shared code, look closer', high: 'High risk: database, auth, dependencies or CI' }

  // ---- plan -> entries keyed by repo-relative path ----
  function norm(p) {
    p = String(p).replace(/^\.\//, '')
    if (ROOT && p.indexOf(ROOT + '/') === 0) p = p.slice(ROOT.length + 1)
    return p
  }
  function resolve(p) {
    var q = norm(p)
    if (ALL.has(q)) return q
    var hits = []
    ALL.forEach(function (f) { if (f.slice(-(q.length + 1)) === '/' + q) hits.push(f) })
    return hits.length === 1 ? hits[0] : q
  }
  function listFiles(tree, prefix, out) {
    tree.forEach(function (e) {
      var p = prefix ? prefix + '/' + e.n : e.n
      if (e.d) listFiles(e.d, p, out); else out.add(p)
    })
    return out
  }
  var PRI = { approved: 3, building: 3, proposed: 2, done: 1 }
  function derive() {
    ALL = listFiles(TREE, '', new Set())
    CH = {}
    S.nodes.forEach(function (n) {
      var rel = resolve(n.path)
      var cur = CH[rel]
      if (!cur || (PRI[n.phase] || 0) > (PRI[cur.phase] || 0)) {
        CH[rel] = { rel: rel, node: n, phase: n.phase, change: n.change, risk: n.risk }
      }
    })
    S.violations.forEach(function (v) {
      var rel = resolve(v.path)
      if (!CH[rel]) CH[rel] = { rel: rel, viol: v, phase: 'blocked', change: 'modify', risk: 'high' }
    })
  }
  function withPlanned(tree) {
    var copy = JSON.parse(JSON.stringify(tree))
    Object.keys(CH).forEach(function (rel) {
      if (ALL.has(rel)) return
      var parts = rel.split('/'), level = copy
      parts.forEach(function (name, i) {
        var last = i === parts.length - 1
        var hit = level.filter(function (e) { return e.n === name })[0]
        if (!hit) { hit = last ? { n: name } : { n: name, d: [] }; level.push(hit) }
        if (!last) level = hit.d
      })
    })
    return copy
  }
  function dirCount(dir) { return Object.keys(CH).filter(function (r) { return r.indexOf(dir + '/') === 0 }).length }
  function isOpenDir(p) { return ui.dirs[p] !== undefined ? ui.dirs[p] : dirCount(p) > 0 }
  function reusedBy(rel) {
    var base = rel.split('/').pop()
    return Object.keys(CH).filter(function (k) {
      var n = CH[k].node
      return k !== rel && n && n.reuse && (n.reuse.indexOf(rel) > -1 || (base.length > 5 && n.reuse.indexOf(base) > -1))
    })[0]
  }
  function changedList() { return Object.keys(CH).sort() }
  function isTicked(rel) { return ui.sel[rel] !== false }

  // ---- files and diffs ----
  function loadFile(rel) {
    return api('/file?path=' + encodeURIComponent(rel)).then(function (d) { FILES[rel] = d; if (ui.file === rel) renderEditor() }).catch(function () {})
  }
  function loadDiff(rel) {
    return api('/diff?path=' + encodeURIComponent(rel)).then(function (d) { DIFFS[rel] = d; renderTree(); if (ui.file === rel) renderEditor() }).catch(function () {})
  }
  // ---- phones: two pages, Files and File, and the chat as a sheet that starts closed ----
  var phoneQuery = window.matchMedia('(max-width: 720px)')
  function setPage(p) {
    document.body.dataset.mp = p
    document.querySelectorAll('#mtabs button').forEach(function (b) { b.setAttribute('aria-pressed', String(b.dataset.p === p)) })
  }
  function setSheet(open) {
    document.body.classList.toggle('sheet-open', open)
    $('mbar').setAttribute('aria-expanded', String(open))
    $('mbarhint').textContent = open ? 'Tap to close' : 'Tap to open the chat'
  }
  function openFile(rel) {
    if (phoneQuery.matches) setPage('file') // tapping a file on a phone shows it
    if (ui.tabs.indexOf(rel) < 0) ui.tabs.push(rel)
    ui.file = rel
    if (!FILES[rel]) loadFile(rel)
    if (CH[rel] && !DIFFS[rel]) loadDiff(rel)
    render()
  }
  function isDirty(rel) { return !!(EDIT[rel] && EDIT[rel].dirty) }
  function closeTab(rel) {
    if (isDirty(rel) && !window.confirm('Discard your unsaved changes to ' + rel + '?')) return
    delete EDIT[rel]
    var i = ui.tabs.indexOf(rel)
    ui.tabs.splice(i, 1)
    if (ui.file === rel) ui.file = ui.tabs[Math.max(0, i - 1)] || ''
    render()
  }

  // ---- editing: type in the editor, Cmd or Ctrl+S saves ----
  function markDirty(rel, text) {
    var d = FILES[rel]
    var st = EDIT[rel] || (EDIT[rel] = { base: d.lines.join('\n') })
    st.text = text
    st.dirty = text !== st.base
    renderBar()
    renderTree()
    scheduleAutosave(rel)
  }
  // Autosave: 900 ms after the person stops typing. Only hand edits come through here, and a file that
  // changed on disk is never overwritten: it stays in the conflict state until the person chooses.
  function scheduleAutosave(rel) {
    clearTimeout(ASAVE[rel])
    var st = EDIT[rel]
    if (!SET.autosave || !st || !st.dirty || st.conflict) return
    ASAVE[rel] = setTimeout(function () { save(rel) }, 900)
  }
  function save(rel, force) {
    var st = EDIT[rel], d = FILES[rel]
    if (!st || !d || st.saving) return
    clearTimeout(ASAVE[rel])
    st.saving = true
    var sent = st.text
    api('/save', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: rel, text: sent + (d.eol ? '\n' : ''), mtime: force ? st.serverMtime : d.mtime })
    }).then(function (r) {
      st.saving = false
      if (r.ok && st.text !== sent) {
        // The person kept typing while this was saving: what they typed since stays theirs, and is saved next.
        st.base = sent; st.conflict = false; st.dirty = true
        d.mtime = r.mtime; d.lines = sent.split('\n')
        loadDiff(rel); render(); scheduleAutosave(rel)
      } else if (r.ok) {
        delete EDIT[rel]
        loadFile(rel).then(function () { loadDiff(rel); render() })
      } else if (r.changed) { st.conflict = true; st.serverMtime = r.mtime; render() }
      else { st.error = r.error || 'The save failed.'; render() }
    }).catch(function () { st.saving = false; st.error = 'The save failed.'; render() })
  }
  window.addEventListener('beforeunload', function (e) {
    if (Object.keys(EDIT).some(isDirty)) { e.preventDefault(); e.returnValue = '' }
  })

  // ---- explorer ----
  function stat(rel) {
    var d = DIFFS[rel]
    if (!d || !d.hadBaseline || !(d.adds + d.dels)) return null
    return el('span', 'dstat', '<span class="da">+' + d.adds + '</span> <span class="dd">−' + d.dels + '</span>')
  }
  function dirtyDot() { var d = el('span', 'dot', ''); d.title = 'Unsaved changes'; return d }
  function changedRow(rel, label, depth, diffMode) {
    var c = CH[rel], ph = c.phase
    var cls = 'row ' + (ph === 'blocked' ? 'n-block' : 'n-' + c.change) + (ui.file === rel ? ' act' : '')
    var r = el('div', cls); r.tabIndex = 0; r.setAttribute('role', 'button')
    r.style.paddingLeft = (6 + depth * 12) + 'px'
    r.appendChild(el('span', 'chev', ''))
    // A file waiting for you has a tick box: tick the ones that are fine, then press Approve.
    if (ph === 'proposed' && c.node) {
      var cb = el('input', 'chk'); cb.type = 'checkbox'; cb.checked = isTicked(rel)
      cb.title = 'Tick the files that are fine'; cb.setAttribute('aria-label', 'Approve ' + label)
      cb.onclick = function (e) { e.stopPropagation() }
      cb.onchange = function () { ui.sel[rel] = cb.checked; renderChrome() }
      r.appendChild(cb)
    }
    r.appendChild(el('span', 'ico', icon(rel)))
    var nm = el('span', 'nm'); nm.textContent = label; r.appendChild(nm)
    if (isDirty(rel)) r.appendChild(dirtyDot())
    r.appendChild(el('span', 'sp', ''))
    var s = diffMode ? stat(rel) : null
    if (s) r.appendChild(s)
    // Risk is advice for the approval decision: it shows while a file waits for review, and afterwards only if high.
    if (!diffMode && (ph === 'proposed' || c.risk === 'high')) {
      var rt = el('span', 'rtag r-' + (c.risk || 'low'), RISK_LABEL[c.risk] || 'low'); rt.title = RISK_HINT[c.risk] || ''; r.appendChild(rt)
    }
    var sd = dotFor(c)
    var sm = el('span', 'st st-' + sd.cls, sd.g); sm.title = sd.t; sm.setAttribute('aria-label', sd.t); r.appendChild(sm)
    if (sd.pill) { var qp = el('span', 'st st-queued', 'Queued'); qp.title = sd.t; r.appendChild(qp) }
    if (!diffMode) r.appendChild(el('span', 'letter ' + (ph === 'blocked' ? 'l-block' : 'l-' + c.change), c.change === 'new' ? '+' : c.change === 'delete' ? '−' : 'M'))
    r.onclick = function () { openFile(rel) }
    r.onkeydown = function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openFile(rel) } }
    return r
  }
  function treeNode(n, path, depth, host) {
    var full = path ? path + '/' + n.n : n.n
    if (n.d) {
      var open = isOpenDir(full), cnt = dirCount(full)
      var r = el('div', 'row' + (cnt ? ' hasch' : '')); r.tabIndex = 0; r.setAttribute('role', 'button'); r.style.paddingLeft = (6 + depth * 12) + 'px'
      r.insertAdjacentHTML('beforeend', triHtml(open))
      var nm = el('span', 'nm'); nm.textContent = n.n; r.appendChild(nm); r.appendChild(el('span', 'sp', ''))
      if (cnt) r.appendChild(el('span', 'dcount', String(cnt)))
      var tg = function () { ui.dirs[full] = !open; renderTree() }
      r.onclick = tg; r.onkeydown = function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); tg() } }
      host.appendChild(r)
      if (open) n.d.forEach(function (c) { treeNode(c, full, depth + 1, host) })
      return
    }
    if (CH[full]) { host.appendChild(changedRow(full, n.n, depth, false)); return }
    var active = ui.file && CH[ui.file] && reusedBy(full) === ui.file
    var r2 = el('div', 'row dim' + (ui.file === full ? ' act' : '') + (active ? ' refrow' : '')); r2.tabIndex = 0; r2.setAttribute('role', 'button')
    r2.style.paddingLeft = (6 + depth * 12) + 'px'
    r2.appendChild(el('span', 'chev', '')); r2.appendChild(el('span', 'ico', icon(n.n)))
    var nm2 = el('span', 'nm'); nm2.textContent = n.n; r2.appendChild(nm2)
    if (isDirty(full)) r2.appendChild(dirtyDot())
    r2.appendChild(el('span', 'sp', ''))
    if (active) r2.appendChild(el('span', 'tag', 'pattern reused'))
    r2.onclick = function () { openFile(full) }
    r2.onkeydown = function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openFile(full) } }
    host.appendChild(r2)
  }
  function renderTree() {
    var T = $('tree'); T.innerHTML = ''
    if (ui.view === 'tree') {
      // The folder name lives in the panel header, so the first layer starts flush at the left edge.
      withPlanned(TREE).forEach(function (n) { treeNode(n, '', 0, T) })
      return
    }
    // Diff view: only the files in the plan, grouped by folder, with how much each one changed.
    var groups = {}
    Object.keys(CH).forEach(function (rel) { var d = rel.indexOf('/') < 0 ? '.' : rel.slice(0, rel.lastIndexOf('/')); (groups[d] = groups[d] || []).push(rel) })
    var keys = Object.keys(groups).sort()
    if (!keys.length) T.appendChild(el('div', 'empty', 'No plan yet. Ask Claude for a change and its files appear here.'))
    keys.forEach(function (d) {
      T.appendChild(el('div', 'gh', triHtml(true) + esc(d) + '/'))
      groups[d].sort().forEach(function (rel) { T.appendChild(changedRow(rel, rel.slice(rel.lastIndexOf('/') + 1), 1, true)) })
    })
  }

  // ---- editor ----
  function viewOf(rel) {
    var c = CH[rel], d = FILES[rel]
    if (!d) return { rows: [{ k: '', t: 'Loading…' }] }
    if (c && !d.exists && (c.phase === 'proposed' || c.phase === 'approved' || c.phase === 'blocked')) {
      var sig = (c.node && c.node.signatures ? String(c.node.signatures).split('\n') : [])
      return { rows: [{ k: 'ghost', t: '// planned: nothing is written yet' }].concat(sig.map(function (s) { return { k: 'ghost', t: s } })) }
    }
    if (!d.exists) return { rows: [{ k: '', t: '(file not found)' }] }
    return { rows: d.lines.map(function (t, i) { return { k: c && d.adds[i] ? 'add' : '', t: t } }), cursor: c && c.phase === 'building' }
  }
  // A file is editable when it exists, is plain text, and Claude is not writing it right now.
  function isEditable(rel) {
    var d = FILES[rel], c = CH[rel]
    return !!(d && d.exists && !d.note && !(c && c.phase === 'building'))
  }
  // The diff in the editor: old and new line numbers, removed lines in red, added in green, the rest folded.
  function renderDiff(rel, C) {
    var d = DIFFS[rel]
    if (!d) { C.appendChild(el('div', 'empty', 'Loading the diff…')); return true }
    if (!d.hadBaseline || !d.exists) return false // nothing to compare yet: show the file instead
    if (!(d.adds + d.dels)) { C.appendChild(el('div', 'empty', 'No changes yet. Claude has not edited this file.')); return true }
    C.appendChild(el('div', 'dsum', '<span class="da">+' + d.adds + '</span> <span class="dd">−' + d.dels + '</span> ' + (d.isNew ? 'new file' : 'against the file before Claude touched it')))
    d.ops.forEach(function (o) {
      var kind = o[0]
      var row = el('div', 'ln ' + (kind === '+' ? 'add' : kind === '-' ? 'del' : kind === '~' ? 'hunk' : ''))
      if (kind === '~') { row.appendChild(el('span', 't', '⋯ ' + o[1] + ' unchanged lines')); C.appendChild(row); return }
      row.appendChild(el('i', 'dg', o[2] ? String(o[2]) : ''))
      row.appendChild(el('i', 'dg', o[3] ? String(o[3]) : ''))
      row.appendChild(el('span', 'sign', kind === ' ' ? '' : kind === '-' ? '−' : '+'))
      row.appendChild(el('span', 't', hl(o[1]) || ' '))
      C.appendChild(row)
    })
    return true
  }
  // The editable view: a transparent text area over the coloured text, so typing feels like any editor.
  function renderEditable(rel, C) {
    var d = FILES[rel], st = EDIT[rel]
    var wrap = el('div', 'edwrap'), gut = el('div', 'gut'), col = el('div', 'edcol'), pre = el('pre', ''), ta = el('textarea', '')
    ta.value = st ? st.text : d.lines.join('\n')
    ta.spellcheck = false
    ta.setAttribute('wrap', 'off')
    ta.setAttribute('aria-label', 'Edit ' + rel)
    ta.dataset.rel = rel
    function paint() {
      var ls = ta.value.split('\n')
      pre.innerHTML = ls.map(function (l) { return hl(l) }).join('\n') + '\n'
      gut.textContent = ls.map(function (_, i) { return i + 1 }).join('\n')
    }
    paint()
    ta.oninput = function () { paint(); markDirty(rel, ta.value) }
    ta.onkeydown = function (e) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') { e.preventDefault(); save(rel) }
      else if (e.key === 'Tab' && !e.shiftKey) { e.preventDefault(); ta.setRangeText('  ', ta.selectionStart, ta.selectionEnd, 'end'); ta.dispatchEvent(new Event('input')) }
    }
    col.append(pre, ta); wrap.append(gut, col); C.appendChild(wrap)
  }

  // ---- the editor row: one 34px strip. The open files are tabs on the left; the file switch and the one action sit on the right ----
  function renderBar() {
    var B = $('bar'); B.innerHTML = ''
    ui.primary = null
    var rel = ui.file

    var tabs = el('div', 'tabs')
    if (!ui.tabs.length) tabs.appendChild(el('span', 'rb-state', 'Open a file from the explorer.'))
    ui.tabs.forEach(function (p) {
      var pc = CH[p]
      var t = el('div', 'tab' + (p === rel ? ' on' : '')); t.tabIndex = 0; t.setAttribute('role', 'tab'); t.title = p
      t.appendChild(el('span', 'ico', icon(p)))
      var nm = el('span', ''); nm.textContent = p.split('/').pop(); t.appendChild(nm)
      if (pc && pc.phase === 'building') t.appendChild(el('span', 'st st-building', '●'))
      if (isDirty(p)) t.appendChild(dirtyDot())
      var x = el('button', 'x', '×'); x.type = 'button'; x.setAttribute('aria-label', 'Close ' + p)
      x.onclick = function (e) { e.stopPropagation(); closeTab(p) }; t.appendChild(x)
      t.onclick = function () { openFile(p) }
      t.onkeydown = function (e) { if (e.key === 'Enter') openFile(p) }
      tabs.appendChild(t)
    })
    B.appendChild(tabs)
    // The open file's tab is always in view, so there is no scrolling along the strip to find it.
    var on = tabs.querySelector('.tab.on')
    if (on) tabs.scrollLeft = Math.max(0, on.offsetLeft - (tabs.clientWidth - on.offsetWidth) / 2)
    if (!rel) return

    var c = CH[rel], st = EDIT[rel]
    var R = el('div', 'rb-right')
    // The file's path, on the left of the second row. The file name is bold and stays visible when the path is long.
    var crumb = el('div', 'crumb'); crumb.title = rel
    var parts = rel.split('/'), nameOnly = parts.pop()
    var bdi = el('bdi', '', ''); bdi.appendChild(document.createTextNode(parts.length ? parts.join(' › ') + ' › ' : ''))
    var nb = el('b', ''); nb.textContent = nameOnly; bdi.appendChild(nb); crumb.appendChild(bdi); R.appendChild(crumb)

    // Problems are the only words here.
    var problem = ''
    if (st && st.conflict) problem = 'Changed on disk'
    else if (st && st.error) problem = st.error
    if (problem) { var pr = el('span', 'rb-state bad'); pr.textContent = problem; R.appendChild(pr) }

    // Switching between the files in the plan.
    var list = changedList()
    if (c && list.length > 1) {
      var i = list.indexOf(rel)
      var nav = el('div', 'rb-nav')
      var mk = function (d, to, label) {
        var b = el('button', ''); b.type = 'button'; b.innerHTML = chevSvg(d); b.title = label; b.setAttribute('aria-label', label)
        b.onclick = function () { openFile(list[(i + to + list.length) % list.length]) }; nav.appendChild(b)
      }
      mk('left', -1, 'Previous file')
      nav.appendChild(el('span', 'n', (i + 1) + ' of ' + list.length))
      mk('right', 1, 'Next file')
      R.appendChild(nav)
    }

    // "Why?": the reason for this file, right where the decision is made. Only for files that are in the plan.
    if (c && c.node && !(st && (st.conflict || st.dirty))) R.appendChild(whyCard(c.node))

    var acts = el('div', 'rb-act')
    function btn(label, cls, fn, kbd) {
      var b = el('button', 'btn ' + cls); b.type = 'button'; b.textContent = label
      if (kbd) b.appendChild(el('span', 'kbd', kbd))
      b.onclick = fn; acts.appendChild(b)
    }
    if (st && st.conflict) {
      btn('Reload', 'u', function () { delete EDIT[rel]; loadFile(rel).then(render) })
      btn('Overwrite', 'p', function () { save(rel, true) })
    } else if (st && st.dirty) {
      btn('Discard', 'u', function () { delete EDIT[rel]; render() })
      ui.primary = function () { save(rel) }
      btn('Save', 'p', ui.primary, '⌘S')
    } else if (c && c.phase === 'proposed') {
      btn('Remove', 'u', function () { post({ type: 'remove', path: c.node.path }) })
      // Approving one file starts Claude on that one file straight away, the same as the footer does for the ticked ones.
      ui.primary = function () { post({ type: 'approveBuild', paths: [c.node.path] }) }
      btn('Approve', 'p', ui.primary, '⌘⏎')
    } else if (c && c.phase === 'blocked') {
      btn('Reject', 'u', function () { post({ type: 'rejectViolation', id: c.viol.id }) })
      ui.primary = function () { post({ type: 'addViolation', id: c.viol.id }) }
      btn('Add to plan', 'p', ui.primary, '⌘⏎')
    }
    if (acts.childNodes.length) R.appendChild(acts)
    if (R.childNodes.length) B.appendChild(R)
  }
  // The card behind "Why?": opens on hover, on keyboard focus, or when clicked (which keeps it open for touch screens).
  function whyCard(n) {
    var w = el('div', 'why')
    var b = el('button', 'whyb', 'Why?'); b.type = 'button'; b.setAttribute('aria-haspopup', 'true')
    var card = el('div', 'whycard'); card.setAttribute('role', 'tooltip')
    function row(label, text) {
      if (!text) return
      var r = el('div', 'wrow'); r.appendChild(el('b', '', label)); var p = el('p', ''); p.textContent = text; r.appendChild(p); card.appendChild(r)
    }
    row('Why this file', n.intent)
    row('Risk', n.risk ? n.risk.charAt(0).toUpperCase() + n.risk.slice(1) : '')
    row('Reuse check', n.reuse)
    if (n.mark === 'queued') row('Asked next', n.queued)
    if (!card.childNodes.length) row('Why this file', 'No reason was given for this file.')
    b.onclick = function (e) { e.stopPropagation(); w.classList.toggle('open') }
    card.onclick = function (e) { e.stopPropagation() }
    w.appendChild(b); w.appendChild(card)
    return w
  }
  document.addEventListener('click', function () { var o = document.querySelector('.why.open'); if (o) o.classList.remove('open') })
  // Cmd or Ctrl+Enter does the bar's main action (Approve, Save, Add to plan), except while writing to Claude.
  document.addEventListener('keydown', function (e) {
    if (!((e.metaKey || e.ctrlKey) && e.key === 'Enter')) return
    if (document.activeElement && document.activeElement.id === 'askin') return
    if (ui.primary) { e.preventDefault(); ui.primary() }
  })

  function renderEditor() {
    renderBar() // first, so the row is never blank
    // Never rebuild the editor under the caret while the person is typing in it.
    var ae = document.activeElement
    if (ae && ae.tagName === 'TEXTAREA' && ae.dataset.rel === ui.file) return
    var C = $('code'); C.innerHTML = ''
    if (!ui.file) { C.appendChild(el('div', 'empty', 'Open a file from the explorer.')); return }
    if (ui.view === 'diff' && CH[ui.file] && renderDiff(ui.file, C)) return
    if (isEditable(ui.file)) { renderEditable(ui.file, C); return }
    var v = viewOf(ui.file), n = 0
    v.rows.forEach(function (r) {
      n++
      var d = el('div', 'ln' + (r.k ? ' ' + r.k : '')); d.appendChild(el('i', '', String(n)))
      d.appendChild(el('span', 't', hl(r.t) || ' ')); C.appendChild(d)
    })
    if (v.cursor) { var d2 = el('div', 'ln'); d2.appendChild(el('i', '', String(n + 1))); d2.appendChild(el('span', 't', '<span class="cursor"></span>')); C.appendChild(d2) }
  }

  // ---- chat text: a small markdown renderer. Everything is escaped first; links must be http or https. ----
  function inline(s) {
    return String(s).split(/(`[^`\n]+`)/).map(function (part, i) {
      if (i % 2) return '<code>' + esc(part.slice(1, -1)) + '</code>'
      var t = esc(part)
      t = t.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
      t = t.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>')
      t = t.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)"'<>]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
      return t
    }).join('')
  }
  function md(src) {
    var lines = String(src).replace(/\r/g, '').split('\n'), out = [], i = 0
    var isBlock = function (l) { return /^```/.test(l) || /^#{1,4}\s/.test(l) || /^\s*([-*]|\d+[.)])\s+/.test(l) || /^\s*$/.test(l) }
    while (i < lines.length) {
      var l = lines[i]
      if (/^```/.test(l)) {
        var code = []; i++
        while (i < lines.length && !/^```\s*$/.test(lines[i])) code.push(lines[i++])
        i++
        out.push('<pre class="mdcode"><code>' + esc(code.join('\n')) + '</code></pre>'); continue
      }
      if (/^\s*$/.test(l)) { i++; continue }
      var h = /^#{1,4}\s+(.*)$/.exec(l)
      if (h) { out.push('<div class="mdh">' + inline(h[1]) + '</div>'); i++; continue }
      if (/^\s*[-*]\s+/.test(l)) {
        var ul = []
        while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) ul.push('<li>' + inline(lines[i++].replace(/^\s*[-*]\s+/, '')) + '</li>')
        out.push('<ul>' + ul.join('') + '</ul>'); continue
      }
      if (/^\s*\d+[.)]\s+/.test(l)) {
        var ol = []
        while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) ol.push('<li>' + inline(lines[i++].replace(/^\s*\d+[.)]\s+/, '')) + '</li>')
        out.push('<ol>' + ol.join('') + '</ol>'); continue
      }
      if (/^\s*\|.*\|\s*$/.test(l) && i + 1 < lines.length && /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(lines[i + 1])) {
        var cells = function (r) { return r.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map(function (c) { return c.trim() }) }
        var head = cells(lines[i]); i += 2
        var rows = []
        while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) rows.push(cells(lines[i++]))
        out.push('<div class="mdtable"><table><thead><tr>' + head.map(function (c) { return '<th>' + inline(c) + '</th>' }).join('') + '</tr></thead><tbody>' +
          rows.map(function (r) { return '<tr>' + r.map(function (c) { return '<td>' + inline(c) + '</td>' }).join('') + '</tr>' }).join('') + '</tbody></table></div>')
        continue
      }
      var para = [lines[i++]] // always takes its first line, so the loop cannot stall
      while (i < lines.length && !isBlock(lines[i])) para.push(lines[i++])
      out.push('<p>' + para.map(inline).join('<br>') + '</p>')
    }
    return out.join('')
  }

  // ---- tool use folds into quiet rows, like the Claude app: "Edited 2 files, ran 1 command" opens on click ----
  var TV = { edit: ['Edited', 'file', 'files'], write: ['Wrote', 'file', 'files'], read: ['Read', 'file', 'files'], run: ['Ran', 'command', 'commands'], plan: ['Plan Gate:', 'step', 'steps'], other: ['Used', 'tool', 'tools'] }
  function toolSummary(group) {
    var n = {}
    group.forEach(function (g) { var v = TV[g.verb] ? g.verb : 'other'; n[v] = (n[v] || 0) + 1 })
    return ['edit', 'write', 'read', 'run', 'plan', 'other'].filter(function (v) { return n[v] }).map(function (v) {
      return TV[v][0] + ' ' + n[v] + ' ' + (n[v] === 1 ? TV[v][1] : TV[v][2])
    }).join(', ')
  }
  function toolRow(g) { return TV[g.verb] && g.verb !== 'other' ? TV[g.verb][0] + ' ' + g.text : g.text }
  function foldRow(label, key, rowsFn, extraClass) {
    var wrap = el('div', 'tg' + (extraClass ? ' ' + extraClass : ''))
    var open = !!ui.tg[key]
    var head = el('div', 'tgh'); head.tabIndex = 0; head.setAttribute('role', 'button'); head.setAttribute('aria-expanded', String(open))
    head.innerHTML = label + '<span class="thin' + (open ? ' open' : '') + '"></span>'
    var toggle = function () { ui.tg[key] = !open; renderPanel() }
    head.onclick = toggle
    head.onkeydown = function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle() } }
    wrap.appendChild(head)
    if (open) wrap.appendChild(rowsFn())
    return wrap
  }
  function toolGroup(group, key) {
    return foldRow(esc(toolSummary(group)), 'g' + key, function () {
      var list = el('div', 'tgl')
      group.forEach(function (g) { var row = el('div', ''); row.textContent = toolRow(g); list.appendChild(row) })
      return list
    })
  }
  function fmtElapsed(ms) {
    var s = Math.max(0, Math.floor(ms / 1000)), m = Math.floor(s / 60)
    return m ? m + 'm ' + (s % 60) + 's' : s + 's'
  }
  // The live row while Claude is mid-turn: orange dots, "Thinking", a running timer, and a dropdown with what it has done
  // this turn. The app does not share Claude's reasoning text with plugins, so the dropdown shows activity instead.
  function thinkingRow(msgs) {
    var last = -1
    msgs.forEach(function (m, i) { if (m.role === 'user') last = i })
    var acts = msgs.slice(last + 1).filter(function (m) { return m.role === 'tool' })
    var label = '<span class="spark" aria-hidden="true"><i></i><i></i><i></i></span><span>Thinking</span><span class="elapsed" id="elapsed">' + fmtElapsed(Date.now() - CHATSTATE.since) + '</span>'
    return foldRow(label, 'think', function () {
      var list = el('div', 'tgl')
      if (!acts.length) list.appendChild(el('div', '', 'Nothing used yet this turn.'))
      acts.forEach(function (g) { var row = el('div', ''); row.textContent = toolRow(g); list.appendChild(row) })
      list.appendChild(el('div', 'tgnote', 'Claude\'s reasoning stays in the Claude app.'))
      return list
    }, 'think')
  }

  // ---- right panel: this session's chat, with the open file's details folded above it ----
  // The Change tab, in words: Claude's own sentence, then a plain summary worked out from the before-and-after.
  // The real diff is one click away in the Diff view.
  var DECL = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:(function)\*?\s+([A-Za-z_$][\w$]*)|(class)\s+([A-Za-z_$][\w$]*)|(const)\s+([A-Za-z_$][\w$]*)|(let|var)\s+([A-Za-z_$][\w$]*)|(def)\s+([A-Za-z_]\w*))/
  var KIND = { function: 'function', class: 'class', const: 'constant', let: 'variable', var: 'variable', def: 'function' }
  function declOf(line) {
    var m = DECL.exec(line)
    if (!m) return null
    for (var i = 1; i < m.length; i += 2) if (m[i]) return { kind: KIND[m[i]], name: m[i + 1] }
    return null
  }
  function plural(n, w) { return n + ' ' + w + (n === 1 ? '' : 's') }
  function listNames(arr) { return arr.length < 3 ? arr.join(' and ') : arr.slice(0, -1).join(', ') + ' and ' + arr[arr.length - 1] }
  function summarize(d) {
    var added = [], removed = [], other = 0
    d.ops.forEach(function (o) {
      if (o[0] !== '+' && o[0] !== '-') return
      var dc = declOf(o[1])
      if (!dc) { other++; return }
      ;(o[0] === '+' ? added : removed).push(dc)
    })
    var addedNames = added.map(function (x) { return x.name }), removedNames = removed.map(function (x) { return x.name })
    var out = [d.isNew ? 'New file, ' + plural(d.adds, 'line') : plural(d.adds, 'line') + ' added, ' + d.dels + ' removed']
    if (d.isNew) return out
    var fresh = added.filter(function (x) { return removedNames.indexOf(x.name) < 0 })
    var gone = removed.filter(function (x) { return addedNames.indexOf(x.name) < 0 })
    var kept = added.filter(function (x) { return removedNames.indexOf(x.name) >= 0 })
    var said = false
    ;[[fresh, 'Added'], [gone, 'Removed'], [kept, 'Changed']].forEach(function (g) {
      if (!g[0].length) return
      said = true
      var kinds = g[0].map(function (x) { return x.kind }), same = kinds.every(function (k) { return k === kinds[0] })
      out.push(g[1] + ' ' + (same ? kinds[0] + (g[0].length > 1 ? 's ' : ' ') : '') + listNames(g[0].map(function (x) { return x.name })))
    })
    if (said && other > 0) out.push('Changed ' + other + ' other ' + (other === 1 ? 'line' : 'lines'))
    return out
  }
  function renderChange(Ab, c) {
    var rel = ui.file, d = DIFFS[rel]
    function note1(html) { Ab.appendChild(el('div', 'sec', html)) }
    if (!rel) return note1('<p class="hint">Open a file to see its change.</p>')
    if (!c || !c.node) return note1('<p class="hint">This file is not part of the plan, so there is no change to show.</p>')
    if (c.phase === 'proposed' || c.phase === 'approved') return note1('<span class="lbl">Not written yet</span><p>Claude has not touched this file. Its change shows here once it does.</p>')
    var box = el('div', 'sec did')
    box.appendChild(el('span', 'lbl', c.phase === 'building' ? 'So far' : 'What changed'))
    if (c.node.did) { var dp = el('p', ''); dp.textContent = c.node.did; box.appendChild(dp) }
    if (!d) { if (!c.node.did) box.appendChild(el('p', 'hint', 'Loading the change…')) }
    else if (!d.hadBaseline) { if (!c.node.did) box.appendChild(el('p', 'hint', 'There is no saved copy from before the change to compare with.')) }
    else if (!(d.adds + d.dels)) box.appendChild(el('p', 'sum', 'No change: the file is the same as before.'))
    else summarize(d).forEach(function (t) { var sp = el('p', 'sum', ''); sp.textContent = t; box.appendChild(sp) })
    Ab.appendChild(box)
  }
  function renderAbout() {
    var Ab = $('aboutbody'); Ab.innerHTML = ''
    var c = CH[ui.file]
    $('aboutsum').textContent = ui.file ? 'About ' + ui.file.split('/').pop() : 'About this file'
    var T = $('atabs'); T.innerHTML = ''
    // A file Claude is writing or has written opens on its Change tab; the person's own pick for a file wins.
    // A queued file gets a third tab. Proposal and Change keep describing the work that is going on; Queued shows what waits.
    var queued = isQueued(c)
    var tab = ui.aboutPick[ui.file] || (c && c.node && (c.phase === 'building' || c.phase === 'done') ? 'change' : 'proposal')
    if (tab === 'queued' && !queued) tab = 'proposal'
    var tabs = [['proposal', 'Proposal'], ['change', 'Change']]
    if (queued) tabs.push(['queued', 'Queued'])
    tabs.forEach(function (t) {
      var b = el('button', ''); b.type = 'button'; b.textContent = t[1]; b.setAttribute('aria-pressed', String(tab === t[0]))
      b.onclick = function () { ui.aboutPick[ui.file] = t[0]; renderAbout() }; T.appendChild(b)
    })
    if (tab === 'change') { renderChange(Ab, c); return }
    if (tab === 'queued') {
      var qn = c.node, ask = qn.mark === 'queued' && qn.queued
      var qs = el('div', 'sec', '<span class="lbl">' + (ask ? 'Queued after this pass' : 'Queued: a later run') + '</span>')
      var qt = el('p', ''); qt.textContent = ask ? qn.queued : qn.intent; qs.appendChild(qt)
      qs.appendChild(el('p', 'hint', ask ? 'It comes back for your approval once this pass is written.' : 'Approved in a later run. Claude starts it when the current run has finished.'))
      Ab.appendChild(qs)
      return
    }
    if (c && c.node) {
      var n = c.node, live = c.phase === 'building' || c.phase === 'done'
      var lastLog = S.log.filter(function (l) { return resolve(l.path) === ui.file }).slice(-1)[0]
      var w = el('div', 'sec', '<span class="lbl">' + (live ? 'Why this edit' : 'Why here') + '</span>')
      var p = el('p', ''); p.textContent = live && (n.why || (lastLog && lastLog.why)) ? (n.why || lastLog.why) : n.intent; w.appendChild(p); Ab.appendChild(w)
      if (n.reuse) { var r = el('div', 'sec', '<span class="lbl">Reuse check</span>'); var q = el('p', ''); q.textContent = n.reuse; r.appendChild(q); Ab.appendChild(r) }
      if (n.hints && n.hints.length) {
        var hs = el('div', 'sec', '<span class="lbl">Possible duplicates</span>')
        n.hints.forEach(function (h) { var hp = el('p', ''); hp.textContent = '• ' + h; hs.appendChild(hp) })
        Ab.appendChild(hs)
      }
      var rk = el('div', 'sec', '<span class="lbl">Risk</span>'); var rr = el('div', 'risk')
      rr.appendChild(el('span', 'rtag r-' + (n.risk || 'low'), RISK_LABEL[n.risk] || 'low'))
      rr.appendChild(el('span', 'hint', esc(RISK_HINT[n.risk] ? RISK_HINT[n.risk].replace(/^[A-Za-z]+ risk: /, '') : ''))); rk.appendChild(rr)
      if (n.riskNote) { var rn = el('p', 'hint', ''); rn.textContent = n.riskNote; rk.appendChild(rn) }
      Ab.appendChild(rk)
      if (n.signatures) { var s = el('div', 'sec', '<span class="lbl">Contract</span>'); var m = el('div', 'mini', ''); m.textContent = n.signatures; s.appendChild(m); Ab.appendChild(s) }
    } else if (c && c.viol) {
      Ab.appendChild(el('div', 'sec', '<span class="lbl">Blocked edit</span><p>Claude tried to use <b>' + esc(c.viol.tool) + '</b> on a file that is not in the plan. Nothing was written. Add it to the plan or reject it.</p>'))
    } else if (ui.file) {
      var by = reusedBy(ui.file)
      Ab.appendChild(el('div', 'sec', '<span class="lbl">Not part of this plan</span><p>' + (by ? esc(by.split('/').pop()) + ' reuses part of this file as its pattern. It is not edited.' : 'Claude does not plan to touch this file.') + '</p>'))
    } else {
      Ab.appendChild(el('div', 'sec', '<p class="hint">Open a file to see why it is in the plan.</p>'))
    }
  }
  function renderPanel() {
    renderAbout()
    var Sd = $('side')
    var stick = Sd.scrollHeight - Sd.scrollTop - Sd.clientHeight < 90
    Sd.innerHTML = ''
    var th = el('div', 'thread')
    // Messages typed here show at once; the mirrored chat takes over when it catches up.
    ui.local = ui.local.filter(function (m) {
      return !CHAT.some(function (c) { return c.role === 'user' && c.text.indexOf(m.text.slice(0, 40)) > -1 })
    })
    var msgs = CHAT.concat(ui.local)
    if (!msgs.length) th.appendChild(el('div', 'hint', 'This session\'s conversation shows here. Type below to message Claude.'))
    var mi = 0
    while (mi < msgs.length) {
      var m = msgs[mi]
      if (m.role === 'tool') {
        var start = mi, group = []
        while (mi < msgs.length && msgs[mi].role === 'tool') group.push(msgs[mi++])
        th.appendChild(toolGroup(group, start))
      } else if (m.role === 'user') {
        var fromPlan = /^\[plan-gate\]\s*/.test(m.text)
        if (fromPlan) th.appendChild(el('div', 'usrc', 'Sent by Plan Gate'))
        var u = el('div', 'umsg'); u.textContent = fromPlan ? m.text.replace(/^\[plan-gate\]\s*/, '') : m.text; th.appendChild(u)
        mi++
      } else { th.appendChild(el('div', 'amsg', md(m.text))); mi++ }
    }
    // A turn that never reports its end must not leave the row up for ever.
    if (CHATSTATE.working && CHATSTATE.since && Date.now() - CHATSTATE.since < 30 * 60000) th.appendChild(thinkingRow(msgs))
    Sd.appendChild(th)
    if (stick) Sd.scrollTop = Sd.scrollHeight
  }
  // What is typed here goes into this session as an ordinary message.
  function say(text) {
    ui.local.push({ role: 'user', text: text })
    post({ type: 'say', text: text })
    renderPanel()
    var sc = $('side'); sc.scrollTop = sc.scrollHeight
  }
  var askIn = $('askin')
  function fit() { askIn.style.height = 'auto'; askIn.style.height = Math.min(askIn.scrollHeight, 140) + 'px' }
  $('askform').onsubmit = function (e) {
    e.preventDefault()
    var v = askIn.value.trim()
    if (v) { say(v); askIn.value = ''; fit() }
  }
  askIn.oninput = fit
  askIn.onkeydown = function (e) {
    // Enter sends, Shift+Enter adds a line, as in the Claude app.
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('askform').requestSubmit() }
  }

  // ---- chrome ----
  // The left footer shows one next step at a time: Approve for the ticked files, then commit. Progress is in the chat.
  function renderChrome() {
    var cs = Object.keys(CH).map(function (k) { return CH[k] })
    var cnt = { proposed: 0, done: 0, approved: 0, building: 0, blocked: 0 }
    cs.forEach(function (c) { cnt[c.phase] = (cnt[c.phase] || 0) + 1 })
    // The chat's own title leads; the plan's goal is its tooltip. With no title the goal shows, as before.
    $('goal').textContent = S.title || S.goal || ''
    $('goal').title = S.title && S.goal ? 'Plan: ' + S.goal : ''
    // An earlier chat is only to look at: the server refuses saves and approvals, and the page says so.
    document.body.classList.toggle('ended', !!S.ended)
    $('gsub').textContent = S.ended ? 'Earlier chat · read-only' : cs.length ? cs.length + ' files' : ''
    $('repo').textContent = REPO || 'Explorer'
    var g = $('gate')
    g.textContent = S.active ? 'Gate on' : 'Gate off'
    g.className = 'btn gate ' + (S.active ? 'on' : 'off')
    g.title = S.active ? 'Edits to files outside the approved plan are blocked. Click to turn the gate off.' : 'The gate is off: Claude can edit any file. Click to turn it on.'
    g.onclick = function () { post({ type: 'gate', active: !S.active }) }

    var A = $('xacts'); A.innerHTML = ''
    var waiting = cs.filter(function (c) { return c.phase === 'proposed' && c.node })
    var ticked = waiting.filter(function (c) { return isTicked(c.rel) })
    var ready = cs.filter(function (c) { return c.phase === 'approved' && c.node })
    var written = cs.filter(function (c) { return c.phase === 'done' && c.node })
    function note(t) { A.appendChild(el('div', 'hint note', t)) }
    // Files waiting for approval come first: a stale "running" flag must never hide the Approve button.
    if (waiting.length) {
      // One button. It approves exactly the ticked files and starts Claude on them; unticked files stay waiting.
      var sa = el('label', 'selall')
      var sacb = el('input', 'chk'); sacb.type = 'checkbox'
      sacb.checked = ticked.length === waiting.length
      sacb.indeterminate = ticked.length > 0 && ticked.length < waiting.length
      sacb.onchange = function () { waiting.forEach(function (c) { ui.sel[c.rel] = sacb.checked }); render() }
      sa.appendChild(sacb); sa.appendChild(el('span', '', ticked.length + ' of ' + waiting.length + ' ticked'))
      A.appendChild(sa)
      var ap = el('button', 'btn p wide', 'Approve (' + ticked.length + ')')
      ap.disabled = ticked.length === 0
      ap.title = 'Approves the ticked files and starts Claude on them.'
      ap.onclick = function () { post({ type: 'approveBuild', paths: ticked.map(function (c) { return c.node.path }) }) }
      A.appendChild(ap)
      var added = waiting.filter(function (c) { return c.node.mark === 'new' }).length
      if (S.run === 'running') note((added ? 'Claude added ' + added + (added === 1 ? ' file' : ' files') + ' to the plan. ' : '') + 'What you approve now is a later run: it shows Queued and starts when this run ends.')
      else if (S.run === 'paused') note('Paused. Approved files start when you resume.')
      else note('Tick the files that are fine. Claude starts on them straight away; unticked files stay waiting.')
    }
    // Pause and Resume sit under Approve, so new proposals never hide them.
    if (S.run === 'running') {
      var pz = el('button', 'btn o wide', '⏸ Pause'); pz.onclick = function () { post({ type: 'pause' }) }; A.appendChild(pz)
      if (!waiting.length) note('Claude is working. Follow it in the chat on the right. Pause blocks every edit until you resume.')
    } else if (S.run === 'paused') {
      var rs = el('button', 'btn p', '▶ Resume'); rs.onclick = function () { post({ type: 'resume' }) }; A.appendChild(rs)
      var sp = el('button', 'btn o', 'Stop'); sp.onclick = function () { post({ type: 'stop' }) }; A.appendChild(sp)
      if (!waiting.length) note('Paused. Claude cannot edit anything until you resume. Stop cancels the run.')
    } else if (waiting.length) {
      // the Approve block above is the whole story
    } else if (ready.length) {
      // Approved files with nothing running: a run that stopped part way. One button starts Claude on them again.
      var pb = el('button', 'btn p wide', '▶ Run again (' + ready.length + ')')
      pb.onclick = function () { post({ type: 'build', paths: ready.map(function (c) { return c.node.path }) }) }; A.appendChild(pb)
      note('Approved, but nothing is running. Run again sends Claude back to these files.')
    } else if (written.length && !cnt.building) {
      if (GIT) {
        var cb = el('button', 'btn p', 'Commit (' + written.length + ')')
        cb.title = 'Asks Claude to commit only the files it wrote. It will not push.'
        cb.onclick = function () { post({ type: 'commit', paths: written.map(function (c) { return c.node.path }) }) }; A.appendChild(cb)
      } else A.appendChild(el('span', 'hint', 'All written. This folder is not a git repo, so there is nothing to commit.'))
    } else if (cnt.building) A.appendChild(el('span', 'hint', 'Claude is writing. Files get a check mark when it finishes.'))
    else A.appendChild(el('span', 'hint', cs.length ? 'Nothing waiting on you.' : 'Ask Claude for a change and plan it first.'))

    $('vt').setAttribute('aria-pressed', ui.view === 'tree'); $('vl').setAttribute('aria-pressed', ui.view === 'diff')
    $('status').innerHTML = '<span><b>' + cnt.done + '/' + cs.length + '</b> written</span>' + (cnt.proposed ? '<span><b>' + cnt.proposed + '</b> to approve</span>' : '') +
      (cnt.blocked ? '<span class="warn">' + cnt.blocked + ' blocked</span>' : '') + '<span>' + (ui.live ? 'live' : 'disconnected') + '</span>'
  }
  $('vt').onclick = function () { ui.view = 'tree'; render() }
  $('vl').onclick = function () {
    ui.view = 'diff'
    Object.keys(CH).forEach(function (rel) { if (!DIFFS[rel]) loadDiff(rel) })
    render()
  }
  function render() { renderChrome(); renderTree(); renderEditor(); renderPanel() }

  // ---- state in ----
  function onState(s) {
    S = Object.assign({ active: false, goal: '', nodes: [], violations: [], log: [], qa: [] }, s)
    derive()
    // A new plan starts with every waiting file ticked again.
    if (S.goal !== prevGoal) { ui.sel = {}; prevGoal = S.goal }
    // Follow Claude to the file it starts writing, unless the person is in the middle of editing another one.
    var ae = document.activeElement
    var typing = isDirty(ui.file) || (ae && ae.tagName === 'TEXTAREA' && ae.dataset.rel === ui.file)
    Object.keys(CH).forEach(function (rel) {
      var ph = CH[rel].phase
      if (!typing && ((ph === 'building' && prevPhase[rel] !== 'building') || (ph === 'blocked' && prevPhase[rel] !== 'blocked'))) {
        ui.file = rel
        if (ui.tabs.indexOf(rel) < 0) ui.tabs.push(rel)
      }
      prevPhase[rel] = ph
    })
    if (!ui.file && Object.keys(CH).length) { ui.file = changedList()[0]; ui.tabs.push(ui.file) }
    // refresh what is on screen while a file is being written or has just finished (never one being edited).
    var c = CH[ui.file]
    if (ui.file && !isDirty(ui.file) && (!FILES[ui.file] || (c && (c.phase === 'building' || c.phase === 'done')))) loadFile(ui.file)
    Object.keys(CH).forEach(function (rel) {
      var ph = CH[rel].phase
      if (!DIFFS[rel] || ph === 'building' || ph === 'done') loadDiff(rel)
    })
    render()
  }
  // ---- settings controls ----
  ;(function () {
    var pop = $('pop'), gear = $('gear')
    function closePop() { pop.classList.remove('open'); gear.setAttribute('aria-expanded', 'false') }
    gear.onclick = function (e) {
      e.stopPropagation()
      var open = !pop.classList.contains('open')
      pop.classList.toggle('open', open); gear.setAttribute('aria-expanded', String(open))
    }
    pop.onclick = function (e) { e.stopPropagation() }
    document.addEventListener('click', closePop)
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closePop() })
    document.querySelectorAll('#themeseg button').forEach(function (b) {
      b.onclick = function () { SET.theme = b.dataset.theme; keepSettings(); applySettings() }
    })
    $('autosw').onclick = function () {
      SET.autosave = !SET.autosave; keepSettings(); applySettings()
      Object.keys(EDIT).forEach(function (rel) { if (SET.autosave) scheduleAutosave(rel); else clearTimeout(ASAVE[rel]) })
    }
    $('sbtog').onclick = function () {
      // On a phone this button opens the chat sheet; on a wide screen it hides or shows the side panel.
      if (phoneQuery.matches) return setSheet(!document.body.classList.contains('sheet-open'))
      SET.chatOpen = !SET.chatOpen; keepSettings(); applySettings()
    }
    document.querySelectorAll('#mtabs button').forEach(function (b) { b.onclick = function () { setPage(b.dataset.p) } })
    $('mbar').onclick = function () { setSheet(!document.body.classList.contains('sheet-open')) }
    // The sheet is closed whenever the page loads on a phone, or the window grows back to a wide one.
    phoneQuery.addEventListener('change', function () { setSheet(false); setPage(ui.file ? 'file' : 'files') })
    setPage('files'); setSheet(false)
    darkQuery.addEventListener('change', function () { if (SET.theme === 'system') applyTheme() })
    applySettings()
  })()

  var ES = null
  function connect() {
    if (ES) ES.close()
    var es = ES = new EventSource(withChat('/events'))
    es.addEventListener('state', function (e) { ui.live = true; onState(JSON.parse(e.data)) })
    es.addEventListener('chat', function (e) {
      var d = JSON.parse(e.data)
      CHAT = d.messages || []
      CHATSTATE = { working: !!d.working, since: d.since || 0 }
      renderPanel()
    })
    es.onerror = function () { ui.live = false; renderChrome() }
  }
  // The Thinking timer ticks without redrawing the whole panel.
  setInterval(function () {
    var n = $('elapsed')
    if (n && CHATSTATE.since) n.textContent = fmtElapsed(Date.now() - CHATSTATE.since)
  }, 1000)
  // The chat panel's width is yours to set: drag the thin handle on its left edge, or nudge it with the arrow keys
  // when it is focused. The width is remembered, and a double-click puts it back.
  ;(function () {
    var ide = document.querySelector('.ide'), rsz = $('rsz'), KEY = 'plan-gate-chat-width'
    function width() { return parseInt(getComputedStyle(ide).getPropertyValue('--rw'), 10) || 330 }
    function set(w) { w = Math.max(260, Math.min(720, Math.round(w))); ide.style.setProperty('--rw', w + 'px'); return w }
    function remember() { try { localStorage.setItem(KEY, String(width())) } catch (e) { /* private window: the width just is not kept */ } }
    try { var saved = parseInt(localStorage.getItem(KEY), 10); if (saved) set(saved) } catch (e) { /* no stored width */ }
    rsz.onmousedown = function (e) {
      e.preventDefault()
      var move = function (ev) { set(ide.getBoundingClientRect().right - ev.clientX) }
      var up = function () {
        document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up)
        document.body.classList.remove('resizing'); remember()
      }
      document.body.classList.add('resizing')
      document.addEventListener('mousemove', move); document.addEventListener('mouseup', up)
    }
    rsz.onkeydown = function (e) {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
      e.preventDefault(); set(width() + (e.key === 'ArrowLeft' ? 24 : -24)); remember()
    }
    rsz.ondblclick = function () {
      ide.style.removeProperty('--rw')
      try { localStorage.removeItem(KEY) } catch (e) { /* nothing stored */ }
    }
  })()
  // ---- many chats: pick one from the strip. The list refreshes every few seconds. ----
  var CHATS = []
  function rememberChat() {
    try { localStorage.setItem(LASTKEY, SID) } catch (e) { /* not kept */ }
    try { history.replaceState(null, '', '?s=' + encodeURIComponent(SID)) } catch (e) { /* address stays */ }
  }
  function renderChats() {
    // The sidebar is always there, even with one chat, so it is clear which chat and project this page is showing.
    var b = $('chatsw'), p = $('chatpop')
    var cur = CHATS.filter(function (x) { return x.id === SID })[0]
    // Icon only: the chat's name is in the tooltip and at the top of the sidebar.
    b.innerHTML = '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3" width="12" height="10" rx="1.8"/><path d="M6 3v10"/></svg>'
    b.title = 'Chats' + (cur ? ' · ' + (cur.title || cur.name) : '') + ': running now and the last 7 days'
    b.setAttribute('aria-label', b.title)
    if (cur) b.appendChild(el('span', 'cd ' + chatDot(cur)))
    var others = CHATS.filter(function (x) { return x.id !== SID && !x.ended && x.waiting > 0 }).length
    if (others) b.appendChild(el('span', 'badge', String(others)))
    p.innerHTML = ''
    function group(title, list, empty) {
      p.appendChild(el('h4', '', title))
      if (!list.length) { p.appendChild(el('div', 'chatnone', empty)); return }
      list.forEach(function (x) {
        var row = el('button', 'chatrow' + (x.id === SID ? ' on' : '')); row.type = 'button'
        row.appendChild(el('span', 'cd ' + chatDot(x)))
        var t = el('span', 'ct', ''); var a = el('b', ''); a.textContent = x.title || x.name; t.appendChild(a)
        var g = el('small', ''); g.textContent = x.goal || 'No plan yet'; t.appendChild(g)
        var m = el('small', 'meta'); m.title = x.folder || ''
        // With a title as the name, the project folder moves down to this line.
        var pre = x.title ? x.name + ' · ' : ''
        m.textContent = pre + (x.ended ? ago(x.last) + (x.total ? ' · ' + x.done + '/' + x.total + ' files' : '') : (x.total ? x.done + '/' + x.total + ' files' : 'no plan yet'))
        t.appendChild(m)
        row.appendChild(t)
        if (!x.ended && x.waiting) row.appendChild(el('span', 'badge', x.waiting + ' to approve'))
        row.onclick = function () { p.classList.remove('open'); switchChat(x.id) }
        p.appendChild(row)
      })
    }
    group('Running now', CHATS.filter(function (x) { return !x.ended }), 'No chat is running.')
    var past = CHATS.filter(function (x) { return x.ended })
    if (past.length) group('Earlier · last 7 days · read-only', past, '')
  }
  function ago(t) {
    var s = Math.max(0, (Date.now() - t) / 1000)
    if (s < 90) return 'just now'
    if (s < 5400) return Math.round(s / 60) + ' min ago'
    if (s < 129600) return Math.round(s / 3600) + ' h ago'
    return Math.round(s / 86400) + ' days ago'
  }
  function chatDot(x) { return !x ? '' : x.ended ? 'cd-end' : x.waiting ? 'cd-wait' : x.running ? 'cd-run' : x.paused ? 'cd-wait' : '' }
  function pollChats() {
    api('/sessions').then(function (d) { if (d && d.chats) { CHATS = d.chats; renderChats() } }).catch(function () {})
  }
  // Hover opens the sidebar and moving away closes it after a moment. A click keeps it open (pinned) until the next
  // click on the button or anywhere outside; touch screens have no hover, so a tap pins it.
  var chatPinned = false, chatTimer = 0
  var canHover = window.matchMedia && matchMedia('(hover: hover)').matches
  function chatOpen(on) { clearTimeout(chatTimer); $('chatpop').classList.toggle('open', on); $('chatsw').setAttribute('aria-expanded', on ? 'true' : 'false') }
  function chatLeave() { if (chatPinned) return; clearTimeout(chatTimer); chatTimer = setTimeout(function () { chatOpen(false) }, 250) }
  $('chatsw').onclick = function (e) {
    e.stopPropagation()
    chatPinned = !chatPinned || !$('chatpop').classList.contains('open')
    chatOpen(chatPinned)
  }
  if (canHover) {
    ;['chatsw', 'chatpop'].forEach(function (id) {
      $(id).addEventListener('mouseenter', function () { chatOpen(true) })
      $(id).addEventListener('mouseleave', chatLeave)
    })
  }
  $('chatpop').onclick = function (e) { e.stopPropagation() }
  document.addEventListener('click', function () { chatPinned = false; chatOpen(false) })
  function switchChat(id) {
    if (id === SID) return
    if (Object.keys(EDIT).some(isDirty) && !window.confirm('Discard your unsaved changes and switch chats?')) return
    Object.keys(ASAVE).forEach(function (k) { clearTimeout(ASAVE[k]) })
    S = { active: false, goal: '', nodes: [], violations: [], log: [], qa: [] }
    FILES = {}; DIFFS = {}; EDIT = {}; CHAT = []; CHATSTATE = { working: false, since: 0 }; CH = {}; prevPhase = {}; prevGoal = ''
    ui.tabs = []; ui.file = ''; ui.sel = {}; ui.dirs = {}; ui.local = []; ui.tg = {}; ui.aboutPick = {}
    SID = id; rememberChat(); start()
  }
  function start() {
    Promise.all([api('/tree'), api('/state')]).then(function (r) {
      if (r[1] && r[1].error) {
        if (SID) { SID = ''; return start() } // a chat that is gone: fall back to the newest
        return void setTimeout(start, 2000) // no chat is registered yet: look again shortly
      }
      ROOT = r[0].root; REPO = r[0].name; TREE = r[0].tree; GIT = !!r[0].git
      if (r[1].chatId) { SID = r[1].chatId; rememberChat() }
      onState(r[1])
      connect()
      pollChats()
    })
  }
  setInterval(pollChats, 3000)
  start()
})()
