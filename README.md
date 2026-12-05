# Plan Gate

Review what an AI coding agent is about to change before it writes any code.

Plan Gate is a Claude Code plugin. Claude proposes the files it wants to create, modify or delete, each with a reason, a risk level and a reuse check. You approve what you agree with. Edits to files you did not approve are blocked. While Claude builds, a local viewer shows the real file, what changed, and why.

## Install

You need Claude Code with plugin support, and Node.js (the viewer runs on it).

At the prompt of a terminal session:

```
/plugin install plan-gate --marketplace NAMANIND/plan-gate
```

From a shell:

```
claude plugin install plan-gate --marketplace NAMANIND/plan-gate
```

Answer `y` to add the marketplace, then choose a scope. In the desktop app, where `/plugin` does not run: click + next to the prompt box, then Plugins, Add marketplace with `NAMANIND/plan-gate`, then Add plugin. The code is at https://github.com/NAMANIND/plan-gate.

## Use it

1. Run `/plangate` (or ask Claude to plan a change). The gate turns on and the viewer opens at **http://127.0.0.1:1234/**.
2. Claude shows the planned file tree. Nothing can be edited yet.
3. Tick the files that look right and press **Approve**, or type a short message such as `Approved, go` in the chat. Claude starts on exactly those files.
4. Watch the build. Each file gets a one-line reason before it is edited and a plain sentence about what changed afterwards.
5. `/plangate off` turns the gate off. The viewer's Gate button does the same.

## What the dots mean

| Dot | Meaning |
|---|---|
| ○ | Waiting for your review |
| ● orange, pulsing | In this run: every file you approved in one click shows it at once, whether Claude is writing it now or a moment later |
| clock icon | Waiting for a file it depends on. Claude lists those dependencies in the plan, and the file switches to the dot when they are written |
| Queued (label) | In a later run: you approved more while a run was still going, so this starts when the current run ends. The side panel's Queued tab says what is waiting |
| v2 tag | Another change to a file Claude already wrote, waiting for your approval |
| ✓ | Written by Claude |
| ⊘ | Blocked: Claude tried to edit a file that is not in the plan |

## While Claude is building

- A new proposal **merges** into the current round. Approved, building and done files are never wiped. New files appear as waiting, and a file proposed again after it was written goes back to waiting. The plan is only replaced once every file is done.
- **Approve** and **Pause** are both available during a run. Files you approve during a run are a later run: they show Queued and start when the current run ends. Paused blocks every edit until you resume.
- Typing `approve` or `approved` (a short message, up to six words, no question mark and no "but" or "wait") approves everything waiting. Longer messages are just conversation.

## Automatic checks

When Claude proposes a plan, the plugin checks it before you see it:

- **Risk floor.** Database, schema, migration, auth, payment, dependency, `.env` and CI paths are at least high, and a delete is at least medium. The rule can only raise a risk, never lower Claude's rating. Test files are never raised.
- **Duplicate check.** For a new file, existing files with a similar name are listed. Names declared in a file's signatures are searched for in the repo, and a name already declared elsewhere is shown under "Possible duplicates".

## The viewer

One viewer serves every chat and project. It starts by itself, and if the chat that started it closes, another open chat starts it again. It listens on `127.0.0.1` only, needs a per-run token for everything except the page itself, and never shows `.env` or key files.

- **Explorer, editor, chat.** The left panel is the repo tree or a diff list, the middle is a real editor with tabs and a path row, and the right shows this session's conversation with the open file's proposal and change above it.
- **Chats sidebar.** The Chats button at the top left opens a sidebar. **Running now** lists every open chat with its project, goal, files done and a dot for "running" or "needs approval". **Earlier** keeps the last 7 days of chats that have closed or gone quiet; opening one shows its final plan read-only, and if that chat is resumed it moves back to Running. With no `?s=` in the address the viewer opens the chat you most recently worked in; each browser tab can show a different chat (`?s=`).
- **Change tab.** Claude's own sentence about what it changed, then a plain summary worked out from the file (for example "4 lines added, 1 removed"). The Diff view shows the real diff.
- **Editing.** Type in the editor and press Cmd or Ctrl+S. A save is refused if the file changed on disk after you opened it, so it never overwrites Claude's work. Only existing project files can be saved, never secret files or `.git`.
- **Settings** (the sliders icon): Light, Dark or System theme, Autosave (on by default, saves 900 ms after you stop typing, only for your own edits), and a button to hide the chat panel. They are kept in your browser only.
- **Privacy.** The conversation is written to a file in your per-user temp folder and served only to a token-protected page on `127.0.0.1`. Credentials are masked, which is best effort. Turn the plugin off if you do not want that.

By hand, if it does not start: `node viewer/server.mjs --registry <temp folder>/plan-gate-registry --port 1234`.

## Limits

- Only files inside the project folder are gated.
- The shell guard is a pattern match, not a sandbox.
- The port is fixed at 1234 and there is no fallback. If another program holds it, the viewer waits a few seconds, then stops with "port 1234 is in use".
- A chat silent for a minute moves from Running to Earlier; after 7 days it is forgotten.
- In some builds the `/plangate` command never reached the plugin; the viewer's Gate button is the reliable switch.
- State lives in your OS temp folder, one folder per chat.

## License

MIT.
