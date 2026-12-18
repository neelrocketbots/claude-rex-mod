import type { EngineInterface, Register } from 'claude-code'

import { detect, type Sys, type Terminal } from './terminals'

const CLOSE_AFTER_MS = 20000
const POLL_MS = 1000
// Every terminal call, and every process a spawn waits on, is held to this.
const LIMIT = { timeoutMs: 3000 }

// What the pane runs, in one shell so no extra process is needed per spawn: the viewer
// (bin/pane.pl: the log, an input line that appends to the inbox) when perl and the script
// are there, else a plain tail of the log, which cannot be typed into.
const PANE_COMMAND =
  'if command -v perl >/dev/null 2>&1 && [ -f "$1" ]; then exec perl "$1" "$2" "$3" "$4"; else exec tail -n +1 -F "$2"; fi'
// Opening one pane (not counting its wait in the queue) is given up after this.
const OPEN_LIMIT_MS = 5000
const SEND_LIMIT_MS = 3000
// Removes the log and inbox files, and the pasted images, in the session's folder that no tracked pane owns.
const LEFTOVERS =
  'cd "$1" 2>/dev/null || exit 0; shift; for f in *.log *.in *.png; do [ -e "$f" ] || continue; k=0; for n in "$@"; do [ "$f" = "$n" ] && k=1; done; [ $k = 0 ] && rm -f "$f"; done; exit 0'
const MAX_LINE = 240
const MAX_REPLY_LINES = 12
const MAX_REPLY_CHARS = 1200

// A teammate between turns is idle: shown finished, closed like a completed pane, and given a fresh one when a message wakes it.
type Status = 'completed' | 'failed' | 'stopped' | 'idle'
// An agent the mod follows. Its log is written from the spawn on; its pane (a terminal's
// id for it) comes later, from the queue, and may never come.
type Pane = {
  id: string
  title: string
  // The terminal the session is in; the agent has no pane unless it answers.
  terminal: Terminal
  pane?: string
  // Counts spawns and reports in one order: a finished pane is a slot only for an agent spawned after its report.
  spawnedAt: number
  status?: Status
  // The pane could not be opened: its files go when the agent reports.
  gaveUp?: boolean
  log: string
  inbox: string
  handled: number
  root: string
  home: string
  // A step of the agent's loop in progress: its reply is read when it ends.
  step?: { done: Promise<void>; end: () => void }
  // The uuid of the last message of the agent read, and the last text shown from it.
  after?: string
  lastText: string
  // When the agent reported completed or stopped (a count): the pane is a slot the next pane may take, oldest first. A failed pane has none.
  doneAt?: number
  timer?: { cancel: () => void }
  // What the last thing written was (a tool call's id, or nothing): a result goes under its own call only while that call's line is still the last.
  tail: string
  // Calls started and not yet answered.
  running: number
  // The group line the calls since the last sentence are summed up in (summary detail).
  group?: Group
  groups: number
  // The last token figure sent to the viewer, and the output tokens of the steps so far.
  tokens: number
  out: number
  // The word the input line is addressed to: the agent's name, else its type, else none.
  name: string
  // What went wrong in the current opening, written to why.txt when it ends badly or oddly.
  notes: string[]
  // What it was followed from: a teammate woken from idle is followed again from it.
  spawn: Spawned
  // Messages typed in the pane that the agent has not read yet, oldest first, and how many were typed.
  queued: Typed[]
  typed: number
  // The images pasted in the pane and handed to the agent: files beside the inbox, removed with it.
  images: string[]
  // The footer last sent to the viewer (branch, changes, directory); undefined until the first.
  where?: string
}

// A message typed in the pane, from its send until the agent reads it. `shown`: its lines are in
// the log; `read`: the agent read it before they were.
type Typed = { id: string; text: string; shown?: boolean; read?: boolean }

// The tool calls between two sentences, shown as one growing line: parts in order of first use.
type Group = { id: string; parts: Map<string, { name: string; n: number }>; failed: number }

const short = (model?: string) => (model ?? '').replace(/^claude-/, '').replace(/-\d{8}$/, '')

const MAX_SUMMARY = 80
// The viewer wraps and cuts the task to what fits; the mod only bounds what it writes.
const MAX_PROMPT_LINES = 40
// Markers the viewer reads: a group line (id after it) replaces its last version; a status line is never scrolled.
const GROUP = '\x01'
const STATUS = '\x02'
// In an inbox line, before the path of each image pasted with it.
const IMAGE = '\x1f'
const MAX_RESULT_LINES = 3
// What a call carries beside the tool's own arguments.
const ENVELOPE = new Set(['tool', 'tool_use_id', 'agentId', 'parentAgentId', 'consent'])

// What a tool call is shown as: Tool(summary), the summary being what a person would look for.
const callLine = (e: Record<string, unknown>, pane: Pick<Pane, 'root' | 'home'>) => {
  const tool = String(e.tool)
  const first = Object.entries(e).find(([key, value]) => !ENVELOPE.has(key) && typeof value === 'string')?.[1]
  const arg =
    tool === 'Bash' ? e.command
    : ['Read', 'Edit', 'Write', 'NotebookEdit'].includes(tool) ? (e.file_path ?? e.notebook_path ?? first)
    : tool === 'Grep' || tool === 'Glob' ? (e.pattern ?? first)
    : first
  const summary = shorten(String(arg ?? '').replace(/\s+/g, ' ').trim(), pane)

  return '⏺ ' + tool + (summary ? '(' + (summary.length > MAX_SUMMARY ? head(summary, MAX_SUMMARY - 1) + '…' : summary) + ')' : '')
}

// What a call answered, as the lines under it: up to three, then how many more.
const resultLines = (tool: string, result: Record<string, any> | undefined, e: Record<string, any>, pane: Pick<Pane, 'root' | 'home'>): string[] => {
  if (!result) return []
  const text = (typeof result.deny === 'string' ? result.deny : String(result.text ?? ''))
    // The wrapper tags a failed call's text comes in, and the note a write adds.
    .replace(/<\/?[a-z]+(?:[_-][a-z]+)+>/gi, '')
    .replace(/\s*\(file state is current[^)]*\)\s*$/, '')
  const rows = shorten(text, pane).replace(/\r/g, '').split('\n').map(row => row.trimEnd())
  while (rows.length && rows[rows.length - 1] === '') rows.pop()
  while (rows.length && rows[0] === '') rows.shift()
  const failed = typeof result.deny === 'string' || result.isError
  if (!failed && tool === 'Write') {
    const content = String(e.content ?? '')
    const count = content === '' ? 0 : content.replace(/\n$/, '').split('\n').length

    return ['Wrote ' + count + ' lines to ' + shorten(String(e.file_path ?? ''), pane)]
  }
  if (!failed && tool === 'Edit') return ['Updated ' + shorten(String(e.file_path ?? ''), pane)]
  if (failed) {
    const rest = rows.slice(1)

    return ['Error: ' + (rows[0] ?? ''), ...rest.slice(0, 2), ...(rest.length > 2 ? ['… +' + (rest.length - 2) + ' lines'] : [])]
  }
  if (rows.length === 0) return []
  if (tool === 'Read') return ['Read ' + (result.result?.file?.numLines ?? rows.length) + ' lines']
  // wc and the like pad their numbers: drop the indent the shown lines share.
  const shown = rows.slice(0, MAX_RESULT_LINES)
  const indent = Math.min(...shown.filter(row => row.trim() !== '').map(row => (/^ */.exec(row) as RegExpExecArray)[0].length))
  const flush = shown.map(row => row.slice(indent))

  return [...flush, ...(rows.length > MAX_RESULT_LINES ? ['… +' + (rows.length - MAX_RESULT_LINES) + ' lines'] : [])]
}

const plural = (n: number, one: string, many = one + 's') => n + ' ' + (n === 1 ? one : many)

// How a tool's calls add up in a group line, and what makes two tools one part.
const partKey = (tool: string) =>
  tool === 'Grep' || tool === 'Glob' ? 'search' : tool === 'Edit' || tool === 'NotebookEdit' ? 'edit' : tool
const partText = (key: string, name: string, n: number) =>
  key === 'Bash' ? 'ran ' + plural(n, 'shell command')
  : key === 'Read' ? 'read ' + plural(n, 'file')
  : key === 'search' ? 'searched for ' + plural(n, 'pattern')
  : key === 'edit' ? 'edited ' + plural(n, 'file')
  : key === 'Write' ? 'wrote ' + plural(n, 'file')
  : key === 'WebFetch' ? 'fetched ' + plural(n, 'page')
  : key === 'WebSearch' ? 'ran ' + plural(n, 'web search', 'web searches')
  : 'used ' + name + (n === 1 ? '' : ' ' + n + ' times')

const groupText = (g: Group) => {
  const text = [...g.parts].map(([key, part]) => partText(key, part.name, part.n)).join(', ')

  return '  ' + text.charAt(0).toUpperCase() + text.slice(1) + (g.failed ? ' · ' + g.failed + ' failed' : '')
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// A path under the session's directory is written relative to it, one under HOME as ~/... (the directory itself too).
export const shorten = (text: string, dirs: { root: string; home: string }) => {
  let out = text
  if (dirs.root.length > 1) {
    const root = escape(dirs.root)
    // A cd into the directory the agent is in already: dropped with its separator.
    out = out
      .replace(new RegExp("^\\s*cd\\s+(['\"]?)" + root + '\\1\\s*(?:&&|;)\\s*'), '')
      .replace(new RegExp("\\s*(?:&&|;)\\s*cd\\s+(['\"]?)" + root + '\\1(?=\\s*(?:&&|;|$))', 'g'), '')
      .replace(new RegExp("(['\"])" + root + '\\1/', 'g'), '')
      .replace(new RegExp('(?<![\\w./~-])' + root + '/', 'g'), '')
  }
  if (dirs.home.length > 1) out = out.split(dirs.home + '/').join('~/').replace(new RegExp(escape(dirs.home) + '(?![\\w./-])', 'g'), '~')

  return out
}

// The first n characters, never half of one.
const head = (text: string, n: number) => Array.from(text).slice(0, n).join('')
const length = (text: string) => Array.from(text).length

const cap = (text: string) => (length(text) > MAX_LINE ? head(text, MAX_LINE - 1) + '…' : text)

// What a terminal must never be sent: escape sequences (CSI, OSC and the other string
// forms up to BEL or ST, and the two-character ones) and every control character but the
// newline. Tabs become spaces.
export const strip = (text: string) =>
  text
    .replace(/\t/g, '    ')
    .replace(/\x1b[\]P_^X][^\x07\x1b\n]*(?:\x07|\x1b\\)?/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]?/g, '')
    .replace(/\x1b[ -/]*[0-~]?/g, '')
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '')

// The task a subagent was given, at the top of its log: a few lines, each behind a bar.
const promptBlock = (prompt: string, dirs: { root: string; home: string }) => {
  const rows = shorten(strip(String(prompt ?? '')), dirs).split('\n').map(row => row.trimEnd())
  while (rows.length && rows[rows.length - 1] === '') rows.pop()
  while (rows.length && rows[0] === '') rows.shift()
  if (rows.length === 0) return ''
  const shown = rows.slice(0, MAX_PROMPT_LINES).map(row => '┃ ' + cap(row))
  if (rows.length > MAX_PROMPT_LINES) shown.push('┃ … +' + (rows.length - MAX_PROMPT_LINES) + ' lines')

  // A blank row separates the block from the model line.
  return '\n' + shown.join('\n') + '\n'
}

// One word to address the subagent by: stripped, cut at the first space, 30 characters.
const addressee = (text?: string) => head(oneLine(String(text ?? '')).split(' ')[0] ?? '', 30)

// A description on one line.
const oneLine = (text: string) => strip(text).replace(/\s+/g, ' ').trim()

// What a subagent said, kept to a few lines: one blank line at most between others.
const clip = (text: string) => {
  const lines: string[] = []
  for (const raw of text.replace(/\r/g, '').split('\n')) {
    const row = raw.trimEnd()
    if (row === '' && (lines.length === 0 || lines[lines.length - 1] === '')) continue
    lines.push(row)
  }
  while (lines[lines.length - 1] === '') lines.pop()
  let out = lines.slice(0, MAX_REPLY_LINES).join('\n')
  let cut = lines.length > MAX_REPLY_LINES
  if (length(out) > MAX_REPLY_CHARS) {
    out = head(out, MAX_REPLY_CHARS)
    cut = true
  }

  return (cut ? out + '…' : out).split('\n').map(cap).join('\n')
}

// Module state: a reload forgets the panes that are open, which then stay until closed by hand.
const held = new Map<string, Pane>()
// Panes open one at a time, in spawn order, detached: no spawn waits for a terminal.
let placing: Promise<unknown> = Promise.resolve()
// Each session folder's preparation (made private, swept of leftovers), once, shared by every spawn.
const prepared = new Map<string, Promise<void>>()
// The opening in the queue now, and whether the session is ending: nothing opens once it is.
let current: Promise<unknown> | undefined
let ending = false
// Work on observed calls (log lines, the timer): one chain per agent keeps its lines in
// order, and nothing waits for it, so what the mod observes is never held up or failed.
const chains = new Map<string, Promise<unknown>>()
const enqueue = (key: string, fn: () => Promise<unknown>) => {
  const run = (chains.get(key) ?? Promise.resolve()).then(fn).catch(() => undefined)
  chains.set(key, run)

  return run
}
const later = (key: string, fn: () => Promise<unknown>) => void enqueue(key, fn)
// How long a call line waits for the reply of its own step to be read.
const STEP_WAIT_MS = 1500
// How long a call that started beside a running one is held, to be written with its result.
const HOLD_MS = 2000
let poller: { cancel: () => void } | undefined
let clockSeq = 0
let busy = false

const sysOf = ($: EngineInterface): Sys => ({
  run: (argv, stdin) => $.process.run(argv, stdin === undefined ? LIMIT : { stdin, ...LIMIT }),
})

const write = async ($: EngineInterface, pane: Pane, raw: string) => {
  await sysOf($).run(['/bin/sh', '-c', 'cat >> "$1"', 'sh', pane.log], raw).catch(() => undefined)
}

const append = async ($: EngineInterface, agentId: string, text: string, tail = '') => {
  const pane = held.get(agentId)
  if (!pane) return
  pane.tail = tail
  const capped = strip(text).split('\n').map(cap).join('\n')
  await write($, pane, capped + '\n')
}

// A line the viewer reads as a marker: only the mod writes the marker byte (append strips it from
// everything else), and what follows it is built from the mod's own words, stripped.
const mark = async ($: EngineInterface, pane: Pane, marker: string, text: string, blank = false) => {
  if (held.get(pane.id) !== pane) return
  pane.tail = ''
  await write($, pane, (blank ? '\n' : '') + marker + strip(text).split('\n').map(cap).join(' ') + '\n')
}

// Counts a call in the agent's current group (a new one after a sentence) and writes the line.
const count = async ($: EngineInterface, pane: Pane, tool: string) => {
  const key = partKey(tool)
  const fresh = !pane.group
  const group = (pane.group ??= { id: 'g' + ++pane.groups, parts: new Map(), failed: 0 })
  const part = group.parts.get(key)
  if (part) part.n++
  else group.parts.set(key, { name: head(oneLine(tool), 40), n: 1 })
  await mark($, pane, GROUP + group.id + ' ', groupText(group), fresh)

  return group
}

const fail = async ($: EngineInterface, pane: Pane, group: Group) => {
  group.failed++
  await mark($, pane, GROUP + group.id + ' ', groupText(group))
}

// The tokens the agent generated (its steps' output, summed), sent to the viewer when they have changed.
const tokens = async ($: EngineInterface, panes: Pane[], finished = false) => {
  for (const pane of panes) {
    if (!(finished || pane.status === undefined) || held.get(pane.id) !== pane) continue
    const n = pane.out
    if (!(n > 0) || n === pane.tokens) continue
    pane.tokens = n
    await mark($, pane, STATUS, 'tokens ' + n)
  }
}

// How many polls pass between two looks at each agent's directory.
const WHERE_EVERY = 5
let whereTick = 0
let locating = false

const tilde = (path: string, home: string) => (home.length > 1 && path === home ? '~' : home.length > 1 && path.startsWith(home + '/') ? '~' + path.slice(home.length) : path)

// The pane's footer, as a statusline would have it: the directory, then the branch (a detached
// head's short hash), how many paths changed and the commits ahead and behind. The viewer colours
// it and cuts the directory first in a narrow pane. A directory under the session's is written
// from it (a worktree's).
export const whereText = (cwd: string, status: string, dirs: { root: string; home: string }) => {
  let branch = ''
  let oid = ''
  let ahead = 0
  let behind = 0
  let changed = 0
  for (const row of status.split('\n')) {
    if (row.startsWith('# branch.head ')) branch = row.slice(14).trim()
    else if (row.startsWith('# branch.oid ')) oid = row.slice(13).trim()
    else if (row.startsWith('# branch.ab ')) {
      const ab = /\+(\d+) -(\d+)/.exec(row)
      ahead = Number(ab?.[1]) || 0
      behind = Number(ab?.[2]) || 0
    } else if (row !== '' && !row.startsWith('#')) changed++
  }
  if (branch === '(detached)') branch = oid.slice(0, 7)
  const git = branch ? ['⎇ ' + branch, changed ? '±' + changed : '', ahead ? '↑' + ahead : '', behind ? '↓' + behind : ''].filter(part => part !== '').join(' ') : ''
  const dir = dirs.root.length > 1 && cwd.startsWith(dirs.root + '/') ? cwd.slice(dirs.root.length + 1) : tilde(cwd, dirs.home)

  return [oneLine(dir), oneLine(git)].filter(part => part !== '').join('  ')
}

// Where each running agent works, sent to its viewer when it has changed: at once for a new
// agent, then every few polls. Detached from the poll, so a slow git holds up no typed message.
const locate = async ($: EngineInterface) => {
  if (locating) return
  const due = whereTick++ % WHERE_EVERY === 0
  const todo = [...held.values()].filter(pane => pane.status === undefined && (due || pane.where === undefined))
  if (todo.length === 0) return
  locating = true
  try {
    const agents = await $.agent.list().catch(() => [])
    await Promise.all(
      todo.map(async pane => {
        const cwd = agents.find(agent => agent.id === pane.id)?.cwd || pane.root
        if (!cwd) return
        // No optional locks: the look must never be in the way of the agent's own git.
        const ran = await $.process.run(['git', '--no-optional-locks', '-C', cwd, 'status', '--porcelain=v2', '--branch'], LIMIT).catch(() => undefined)
        // A look that did not answer keeps what is shown.
        if (!ran && pane.where !== undefined) return
        const text = whereText(cwd, ran?.exitCode === 0 ? ran.stdout : '', pane)
        if (text === pane.where || held.get(pane.id) !== pane) return
        pane.where = text
        if (text) await write($, pane, STATUS + 'where ' + cap(text) + '\n')
      }),
    )
  } finally {
    locating = false
  }
}

// The line under a typed message: replaced, as a group line is, when the agent reads it.
const QUEUED = '  (queued)'
const READ = '  (read)'
const UNREAD = '  (not read: the subagent finished first)'

// A row handing the agent what was sent to it while it worked: each typed message its text
// holds, oldest first and once per occurrence, is read from here on.
const took = ($: EngineInterface, agentId: string, text: string) => {
  const pane = held.get(agentId)
  if (!pane || pane.queued.length === 0) return
  let rest = text
  for (const typed of [...pane.queued]) {
    const at = rest.indexOf(typed.text)
    if (at < 0) continue
    rest = rest.slice(0, at) + rest.slice(at + typed.text.length)
    pane.queued.splice(pane.queued.indexOf(typed), 1)
    // In the agent's chain, behind the lines of the message itself.
    later(agentId, async () => {
      if (typed.shown) await mark($, pane, GROUP + typed.id + ' ', READ)
      else typed.read = true
    })
  }
}

// What the agent has said since the last read: each new assistant text, as plain lines.
// Tool calls (the arrow lines cover them), user and tool-result rows, and thinking are left out.
const pull = async ($: EngineInterface, agentId: string) => {
  const pane = held.get(agentId)
  if (!pane) return
  const found = await $.session.messages(pane.after ? { agentId, after: pane.after } : { agentId, last: 4096 })
  if (!Array.isArray(found)) return
  const said: string[] = []
  for (const message of found) {
    if (message.uuid) pane.after = message.uuid
    if (message.role !== 'assistant') continue
    const text = clip(message.text ?? '')
    if (!text) continue
    pane.lastText = message.text.trim()
    // A sentence ends the group of calls before it.
    pane.group = undefined
    // A block: a blank line, then ⏺ and the text, its further lines indented under it.
    said.push('\n⏺ ' + text.split('\n').map(row => (row ? '  ' + row : row)).join('\n').slice(2))
  }
  if (said.length) await append($, agentId, said.join('\n'))
}

// Through the agent's chain, so a line being appended cannot recreate the log after it.
const removeFiles = async ($: EngineInterface, pane: Pane) => {
  await enqueue(pane.id, () => sysOf($).run(['/bin/rm', '-f', pane.log, pane.inbox, ...pane.images]).catch(() => undefined))
}

// A wait that never holds longer than ms: the answer, or nothing.
const within = async <T,>($: EngineInterface, ms: number, wait: Promise<T>): Promise<T | undefined> => {
  let timer: { cancel: () => void } | undefined
  const late = new Promise<undefined>(resolve => {
    try {
      timer = $.clock.after(ms, () => resolve(undefined))
    } catch {
      // No clock: the wait is unbounded.
    }
  })
  try {
    return await Promise.race([wait, late])
  } finally {
    timer?.cancel()
  }
}

// One pass over every open pane's inbox: new lines go to the subagent, and each is echoed
// into the pane as "you: ...", or answered there when it cannot be delivered.
const poll = async ($: EngineInterface) => {
  void locate($).catch(() => undefined)
  if (busy) return
  busy = true
  try {
    await tokens($, [...held.values()]).catch(() => undefined)
    for (const [agentId, pane] of [...held]) {
      if (!pane.pane) continue
      // No inbox before anything is typed is the normal case: look first, so no read fails.
      if (!(await $.fs.exists(pane.inbox))) continue
      const text = await $.fs.read(pane.inbox).catch(() => undefined)
      if (text === undefined) continue
      const lines = text.split('\n').slice(0, -1)
      const fresh = lines.slice(pane.handled)
      pane.handled = lines.length
      for (const line of fresh) {
        // The viewer puts each pasted image's file after the text, a unit separator before each.
        const [typed = '', ...files] = line.split(IMAGE)
        if (typed.trim() === '') continue
        // Only the pane's own image files count, each named by the mark the line still carries.
        const images = files
          .map(path => ({ path, n: new RegExp('^' + escape(pane.inbox.slice(0, -3)) + '\\.img(\\d+)\\.(?:png|jpe?g|gif|webp)$').exec(path)?.[1] }))
          .filter(image => image.n !== undefined && typed.includes('[Image #' + image.n + ']'))
        pane.images.push(...images.map(image => image.path))
        if (pane.status !== undefined) {
          await append($, agentId, '\n> ' + typed + '\n  (not delivered: the subagent had finished)')
          continue
        }
        // A message is plain text: an image goes as its file, which the agent opens itself.
        const text = typed + (images.length ? '\n\n' + images.map(image => '[Image #' + image.n + '] is the file ' + image.path + ' (open it with the Read tool to see it)').join('\n') : '')
        // Delivered means queued for the agent, not read: the message waits from before the send,
        // so a read that comes at once is not missed, and its line says which of the two it is.
        const entry: Typed = { id: 'm' + ++pane.typed, text: text.trim() }
        pane.queued.push(entry)
        const sent = await within($, SEND_LIMIT_MS, $.session.send({ to: { agentId }, text }).catch(() => undefined))
        if (!sent?.isDelivered) {
          const at = pane.queued.indexOf(entry)
          if (at >= 0) pane.queued.splice(at, 1)
          await append($, agentId, '\n> ' + typed + '\n  (not delivered)')
          continue
        }
        await enqueue(agentId, async () => {
          await append($, agentId, '\n> ' + typed)
          // The calls after it are a new group, under it.
          pane.group = undefined
          entry.shown = true
          await mark($, pane, GROUP + entry.id + ' ', entry.read ? READ : QUEUED)
        })
      }
    }
  } catch {
    // The next pass tries again.
  } finally {
    busy = false
  }
}

// Starts the agent's log at its spawn, so nothing it does is lost whether or not a pane opens
// for it. Nothing here calls the terminal.
const track = async ($: EngineInterface, input: { agentId: string; title: string; model: string; prompt: string; name: string; spawnedAt: number; teammate?: boolean; after?: string }): Promise<{ agent: Pane; title: string } | undefined> => {
  const sys = sysOf($)
  // A spawn after a session end is a new session in this module.
  ending = false
  const home = await $.env.get('HOME')
  if (!home || (await $.env.get('SUBAGENT_PANES')) === 'off' || held.has(input.agentId)) return undefined
  const notes: string[] = []
  const terminal = detect(
    {
      TMUX_PANE: await $.env.get('TMUX_PANE'),
      ITERM_SESSION_ID: await $.env.get('ITERM_SESSION_ID'),
      TERM_PROGRAM: await $.env.get('TERM_PROGRAM'),
      REX_BLOCK: await $.env.get('REX_BLOCK'),
    },
    { ...sys, note: line => void notes.push(line) },
  )
  if (!terminal) return undefined
  const dir = home + '/.cache/claude-subagent-panes/' + (await $.session.id())
  const log = dir + '/' + input.agentId + '.log'
  const inbox = dir + '/' + input.agentId + '.in'
  // Every spawn waits for this before writing its header, so the sweep cannot take a header
  // written by a spawn at the same moment.
  let ready = prepared.get(dir)
  if (!ready) {
    ready = (async () => {
      // Only the person may read what the subagents did.
      await sys.run(['/bin/mkdir', '-p', '-m', '700', dir])
      // After a reload or a crash: files of panes this module does not track.
      const keep = [...held.values()].flatMap(p => [p.log, p.inbox]).map(path => path.slice(dir.length + 1))
      await sys.run(['/bin/sh', '-c', LEFTOVERS, 'sh', dir, ...keep]).catch(() => undefined)
    })()
    prepared.set(dir, ready)
    ready.catch(() => prepared.delete(dir))
  }
  await ready
  const title = oneLine(input.title) || 'subagent'
  const root = await $.session.cwd().catch(() => '')
  await $.fs.write(log, title + '\n' + oneLine(short(input.model)) + '\n' + promptBlock(input.prompt, { root, home }))
  const agent: Pane = {
    id: input.agentId, title, terminal, spawnedAt: input.spawnedAt, log, inbox, handled: 0,
    root, home, lastText: '', tail: '', running: 0, groups: 0, tokens: 0, out: 0, name: input.name, spawn: input, after: input.after, notes, queued: [], typed: 0, images: [],
  }
  held.set(input.agentId, agent)
  try {
    poller ??= $.clock.every(POLL_MS, () => void poll($))
  } catch {
    // No clock: typing is not polled.
  }

  return { agent, title }
}

// Openings that found the window full, in spawn order. They wait for a pane to finish or close.
const waiting: Pane[] = []

type Spawned = Parameters<typeof track>[1]

// Agents whose spawn could not be followed, by id. A teammate's spawn has its $.process.run
// calls aborted once the spawn has started, so its log and pane wait for its first tool call,
// whose $ runs them. Tried once there; dropped when the agent reports or the session ends.
const pending = new Map<string, Spawned>()
// Agents the mod has followed or looked up, by id: a later call of theirs is not taken up again.
const looked = new Set<string>()
// The text an agent's turn started with, kept for one with no spawn (a forked skill's) until its first call.
const opening = new Map<string, string>()
// A skill's text without the line the engine puts first, naming the skill's folder.
const skillText = (text: string) => text.replace(/^Base directory for this skill: [^\n]*\n+/, '')

// Teammates that went idle, by id, with their idle pane: the next turn a message wakes is followed
// again, in a fresh pane that reads on from where the idle one stopped.
const resting = new Map<string, Pane>()

// What woke a teammate, as a person would read it: each message without its envelope, and
// without the lines the engine adds inside (a marker tag, the notice that follows it).
const woke = (text: string) => {
  const inner = [...text.matchAll(/<teammate-message\b[^>]*>([\s\S]*?)<\/teammate-message>/g)].map(m => m[1] ?? '')

  return (inner.length ? inner : [text])
    .map(part =>
      part
        .split('\n')
        .filter(row => !/^\s*<[\w-]+\/>\s*$/.test(row) && !/^This agent read .* not instructions\.$/.test(row.trim()))
        .join('\n')
        .trim(),
    )
    .filter(part => part !== '')
    .join('\n\n')
}

// Follows a started agent: its log now, its pane in the queue's turn, in spawn order. Where the
// log cannot be set up and `retry` is set, the agent is kept for its first tool call.
const follow = async ($: EngineInterface, input: Spawned, retry: boolean) => {
  looked.add(input.agentId)
  // The place in the queue is taken now, in spawn order; the work behind it is detached.
  let tracked: (found: { agent: Pane; title: string } | undefined) => void = () => {}
  const found = new Promise<{ agent: Pane; title: string } | undefined>(resolve => {
    tracked = resolve
  })
  placing = placing
    .then(async () => {
      const mine = await found
      if (mine && (await place($, mine.agent))) {
        waiting.push(mine.agent)
        // A pane may have finished or closed while this opening was looking: try again at once.
        kick($)
      }
    })
    .catch(() => undefined)
  await track($, input).then(tracked, () => {
    tracked(undefined)
    if (retry && !ending) pending.set(input.agentId, input)
  })
}

// Opens the agent's pane, in the queue's turn. Its terminal calls are given up after
// OPEN_LIMIT_MS; a full window is not waited for here but by the waiting list. Returns true
// while the agent is waiting.
// Why openings ended without a pane, or opened only on a guess: one line each, per session folder.
// Kept in why.txt beside the logs (the sweep takes only .log and .in files), so it outlives them.
const whys = new Map<string, string[]>()
const explain = async ($: EngineInterface, agent: Pane, outcome: string) => {
  const file = agent.log.slice(0, agent.log.lastIndexOf('/') + 1) + 'why.txt'
  const lines = whys.get(file) ?? []
  whys.set(file, lines)
  lines.push(new Date().toISOString() + ' ' + agent.id + ' (' + agent.title + '): ' + [outcome, ...agent.notes].join('; '))
  await $.fs.write(file, lines.join('\n') + '\n').catch(() => undefined)
}

const place = async ($: EngineInterface, agent: Pane): Promise<boolean> => {
  if (ending) return false
  agent.notes.length = 0
  const ctl = { over: false }
  let settled = false
  const run = openPane($, agent, agent.title, ctl).catch(() => undefined).finally(() => {
    settled = true
  })
  current = run
  const result = await within($, OPEN_LIMIT_MS, run)
  ctl.over = true
  // Given up: its outstanding terminal call is waited for (it is bounded) before the next opening starts.
  if (!settled) await within($, LIMIT.timeoutMs, run)
  if (result === 'wait' && held.get(agent.id) === agent) return true
  if (!settled) agent.notes.push('timed out after ' + OPEN_LIMIT_MS + ' ms')
  // An opening the session's end cut short has nothing to explain.
  if (!agent.pane && !ending) await explain($, agent, 'no pane')
  else if (agent.pane && agent.notes.length) await explain($, agent, 'opened')
  if (!agent.pane) giveUp($, agent)

  return false
}

// Tries the waiting openings, in spawn order, in the queue; stops at the first that still
// finds no room, since the rest would find the same.
const serve = async ($: EngineInterface) => {
  for (const agent of [...waiting]) {
    if (held.get(agent.id) !== agent) {
      waiting.splice(waiting.indexOf(agent), 1)
      continue
    }
    if (await place($, agent)) return
    waiting.splice(waiting.indexOf(agent), 1)
  }
}

// A pane finished or closed: room may have appeared.
const kick = ($: EngineInterface) => {
  if (waiting.length === 0) return
  placing = placing.then(() => serve($)).catch(() => undefined)
}

// The pane could not be opened: its log goes when the agent has reported (now, if it has).
const giveUp = ($: EngineInterface, agent: Pane) => {
  if (held.get(agent.id) !== agent) return
  agent.gaveUp = true
  if (agent.status !== undefined) {
    held.delete(agent.id)
    void removeFiles($, agent)
  }
}

// Closes the pane 20 s from now, unless the agent failed: a failed pane is left for the person.
const armClose = ($: EngineInterface, agent: Pane) => {
  if (!agent.pane || agent.timer || agent.status === undefined || agent.status === 'failed') return
  try {
    agent.timer = $.clock.after(CLOSE_AFTER_MS, () => void closeAgent($, agent.id).catch(() => undefined))
  } catch {
    // No clock: the pane stays until the session ends.
  }
}

// Opens the pane: the terminal answers where, then splits; the slot of a pane finished before
// this agent was spawned is taken, and closed at once. Stops at its next step once over.
// Where the split finds its anchor gone (a slot whose timer fired, a pane the person closed),
// the opening is planned once more without it.
const openPane = async ($: EngineInterface, agent: Pane, title: string, ctl: { over: boolean }): Promise<'wait' | undefined> => {
  const gone = new Set<string>()
  for (let round = 0; round < 2; round++) {
    const step = await openOnce($, agent, title, ctl, gone)
    if (step.retry === undefined) return step.wait ? 'wait' : undefined
    gone.add(step.retry)
  }

  return undefined
}

const openOnce = async (
  $: EngineInterface, agent: Pane, title: string, ctl: { over: boolean }, gone: Set<string>,
): Promise<{ wait?: boolean; retry?: string }> => {
  const live = () => !ctl.over && !ending && held.get(agent.id) === agent
  if (!live()) return {}
  const mine = [...held.values()].filter(p => p !== agent && p.pane && !gone.has(p.pane))
  const finished = mine.filter(p => p.doneAt !== undefined).sort((a, b) => (a.doneAt ?? 0) - (b.doneAt ?? 0))
  const slots = finished.filter(p => (p.doneAt ?? 0) < agent.spawnedAt)
  const plan = await agent.terminal.place({
    slots: slots.map(p => p.pane as string),
    open: mine.filter(p => !slots.includes(p)).map(p => p.pane as string),
    later: finished.filter(p => !slots.includes(p)).map(p => p.pane as string),
  })
  if (plan === 'full') {
    // Waits only when some pane has a running subagent, which will finish: else nothing would free room.
    const wait = live() && mine.some(p => p.status === undefined)
    if (!wait) agent.notes.push('no room in the window')

    return { wait }
  }
  if (!plan) agent.notes.push('no place: the terminal did not say where')
  if (!plan || !live()) return {}
  // The viewer script is in the mod's own folder; without it the pane only tails.
  const env = await $.process.hookEnv().catch(() => ({}) as Record<string, string>)
  const script = env.CLAUDE_PLUGIN_ROOT ? env.CLAUDE_PLUGIN_ROOT + '/bin/pane.pl' : ''
  if (!live()) return {}
  const pane = await agent.terminal.split(plan.place, 'agent:' + head(title, 40), ['/bin/sh', '-c', PANE_COMMAND, 'sh', script, agent.log, agent.inbox, agent.name])
  if (!pane) {
    agent.notes.push('the split opened no pane')
    // No answer from an agent pane: it may be gone; plan once more without it. The session's own pane is never an anchor to retry.
    const agentAnchor = mine.some(p => p.pane === plan.place.anchor)

    return agentAnchor && live() ? { retry: plan.place.anchor } : {}
  }
  if (!live()) {
    await agent.terminal.close(pane)

    return {}
  }
  agent.pane = pane
  const old = plan.reuse ? [...held.values()].find(p => p.pane === plan.reuse) : undefined
  if (old) {
    old.timer?.cancel()
    held.delete(old.id)
    await agent.terminal.close(plan.reuse as string)
    await removeFiles($, old)
  }
  // An agent that reported before its pane opened gets it, finished, for 20 s.
  armClose($, agent)

  return {}
}

// Forgets the pane, closes it on the terminal and removes its files.
const closeAgent = async ($: EngineInterface, agentId: string) => {
  const agent = held.get(agentId)
  if (!agent) return
  // Closed early (a teammate woken): its timer must not close what is held under its id next.
  agent.timer?.cancel()
  held.delete(agentId)
  try {
    if (agent.pane) await agent.terminal.close(agent.pane)
  } finally {
    await removeFiles($, agent)
    kick($)
  }
}

export const register: Register = (on, options) => {
  const off = options.panes === 'off'
  const full = options.detail === 'full'

  on('agent.spawn', async ($, e, next) => {
    const started = await next(e)
    if (!off && 'agentId' in started && started.agentId) {
      // The moment of the spawn is taken now, before any wait: a report that comes while this
      // agent's log is being set up must not make that agent's pane a slot for it.
      const input = { agentId: started.agentId, title: e.description || 'subagent', model: started.model, prompt: e.prompt, name: addressee(e.name) || addressee(e.subagentType), spawnedAt: ++clockSeq, teammate: e.isTeammate === true }
      await follow($, input, true)
    }

    return started
  })

  on('tool.call', async ($, e, next) => {
    const agentId = e.agentId
    // An agent whose spawn could not be followed is followed from its first call, with this call's $.
    const late = agentId ? pending.get(agentId) : undefined
    if (late && agentId) {
      pending.delete(agentId)
      await follow($, late, false)
    }
    // An agent with no spawn (a forked skill, such as /code-review's reviewer) is followed from
    // its first call, as the engine lists it, headed by the text its turn started with.
    if (!off && agentId && !late && !looked.has(agentId) && !held.has(agentId)) {
      looked.add(agentId)
      const info = (await $.agent.list().catch(() => [])).find(a => a.id === agentId)
      const prompt = skillText(opening.get(agentId) ?? '')
      opening.delete(agentId)
      if (info) {
        const input = { agentId, title: info.description || info.name || 'subagent', model: info.model ?? '', prompt, name: addressee(info.name) || addressee(info.type), spawnedAt: ++clockSeq }
        await follow($, input, false)
      }
    }
    const tool = String(e.tool)
    const pane = agentId ? held.get(agentId) : undefined
    // The call's own line is written as it starts; the mod's internal tools are not shown.
    const id = String(e.tool_use_id ?? '') || tool + Math.random()
    const shown = !off && agentId && pane && !tool.startsWith('Subagent')
    if (shown && !full) {
      // Summary detail: the call is counted in its group as it starts, and a failure adds to it.
      let group: Group | undefined
      later(agentId, async () => {
        // What the agent said before the call comes first (the step's reply may not be read yet).
        await pull($, agentId)
        const step = held.get(agentId)?.step
        if (step) {
          await within($, STEP_WAIT_MS, step.done)
          await pull($, agentId)
        }
        if (held.get(agentId) === pane) group = await count($, pane, tool)
      })
      const failed = () => later(agentId, async () => (group ? fail($, pane, group) : undefined))
      try {
        const result = (await next(e)) as Record<string, any> | undefined
        if (typeof result?.deny === 'string' || result?.isError) failed()

        return result as never
      } catch (error) {
        failed()
        throw error
      }
    }
    const line = shown ? callLine(e as unknown as Record<string, unknown>, pane) : ''
    let written = false
    let timer: { cancel: () => void } | undefined
    // Writes the call's line (with its result's lines, when given), once. What the agent said
    // before the call comes first, as in Claude Code's own view. The step's reply may not be
    // read yet: the line waits for it, but never longer than STEP_WAIT_MS.
    const emit = async (under: string[] = []) => {
      if (written || !agentId) return
      written = true
      await pull($, agentId)
      const step = held.get(agentId)?.step
      if (step) {
        await within($, STEP_WAIT_MS, step.done)
        await pull($, agentId)
      }
      await append($, agentId, '\n' + line + under.map((row, i) => '\n' + (i === 0 ? '  ⎿  ' : '     ') + row).join(''), id)
    }
    if (shown) {
      const alone = pane.running === 0
      pane.running++
      if (alone) later(agentId, () => emit())
      else {
        // Another call of this agent is running: its line waits to be written with its result,
        // but a call that runs long is shown anyway.
        try {
          timer = $.clock.after(HOLD_MS, () => later(agentId, () => emit()))
        } catch {
          later(agentId, () => emit())
        }
      }
    }
    try {
      const result = await next(e)
      if (shown) {
        timer?.cancel()
        later(agentId, async () => {
          const rows = resultLines(tool, result as Record<string, any>, e as unknown as Record<string, any>, pane)
          if (!written) return emit(rows)
          if (rows.length === 0) return
          // The log only grows: under its call while that is the last line, else named with it.
          if (held.get(agentId)?.tail === id) await append($, agentId, rows.map((row, i) => (i === 0 ? '  ⎿  ' : '     ') + row).join('\n'), id)
          else await append($, agentId, rows.map((row, i) => (i === 0 ? '  ⎿  ' + line.slice(2) + ': ' : '     ') + row).join('\n'))
        })
      }

      return result
    } finally {
      if (shown) pane.running--
    }
  })

  on('agent.report', async ($, e, next) => {
    const report = await next(e)
    const agentId = e.agentId
    const status = e.status
    pending.delete(agentId)
    resting.delete(agentId)
    const mine = held.get(agentId)
    if (mine) {
      mine.status = status
      if (status !== 'failed') mine.doneAt = ++clockSeq
      // A finished pane is a slot for the openings that wait.
      if (mine.pane) kick($)
    }
    later(agentId, async () => {
      // An agent the mod does not follow has nothing to show or to close.
      const pane = held.get(agentId)
      if (!pane) return
      // The last thing it said, so the report below is not shown a second time.
      await pull($, agentId).catch(() => undefined)
      await tokens($, [pane], true).catch(() => undefined)
      // What it never read says so, in place of its (queued).
      for (const typed of pane.queued.splice(0)) if (typed.shown) await mark($, pane, GROUP + typed.id + ' ', UNREAD)
      const same = pane.lastText !== '' && pane.lastText === String(e.text ?? '').trim()
      await append($, agentId, '\n' + (status === 'failed' ? '✗ ' : '✓ ') + status + (same ? '' : '\n\n' + clip(String(e.text ?? ''))))
      // Left open long enough to read, then closed (a pane not yet open starts the 20 s when it opens).
      armClose($, pane)
      // A pane that could not be opened leaves no log behind.
      if (pane.gaveUp) giveUp($, pane)
    })

    return report
  })

  // A message typed in a pane is read when the engine stores the row that hands it to the agent
  // (a queued_command attachment, or a delivery): never the queue's own record of it.
  on('session.append', async ($, e, next) => {
    const stored = await next(e)
    try {
      const agentId = e.agentId
      if (!off && agentId && e.door !== 'queue' && (e.door === 'delivery' || e.message.name === 'queued_command') && held.get(agentId)?.queued.length) {
        took($, agentId, e.message.content.map(block => (block.type === 'text' ? block.text : '')).join('\n'))
      }
    } catch {
      // The row is stored whatever the pane makes of it.
    }

    return stored
  })

  // A teammate's turn ends with it idle until a message wakes it (it sends no report then):
  // its pane is finished as a report would finish it, and closes 20 s later.
  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    const agentId = e.agentId
    const pane = agentId ? held.get(agentId) : undefined
    if (!off && agentId && pane?.spawn.teammate && pane.status === undefined) {
      resting.set(agentId, pane)
      pane.status = 'idle'
      pane.doneAt = ++clockSeq
      if (pane.pane) kick($)
      later(agentId, async () => {
        if (held.get(agentId) !== pane) return
        await pull($, agentId).catch(() => undefined)
        await tokens($, [pane], true).catch(() => undefined)
        await append($, agentId, '\n✓ idle')
        armClose($, pane)
        if (pane.gaveUp) giveUp($, pane)
      })
    }

    return done
  })

  // A message woke a teammate: its idle pane, if still open, is closed (its viewer takes no
  // more), and the turn gets a fresh one headed by the message. One never followed yet is too.
  on('turn.start', async ($, e, next) => {
    const agentId = e.agentId
    if (!off && agentId && !looked.has(agentId) && !held.has(agentId)) opening.set(agentId, e.text)
    const was = agentId ? resting.get(agentId) : undefined
    const woken = was?.spawn ?? (agentId ? pending.get(agentId) : undefined)
    if (!off && agentId && woken) {
      resting.delete(agentId)
      pending.delete(agentId)
      // Closing waits for the idle pane's last read, so `after` is where it stopped.
      if (held.get(agentId)?.status === 'idle') await closeAgent($, agentId)
      await follow($, { ...woken, prompt: woke(e.text), spawnedAt: ++clockSeq, after: was?.after }, true)
    }

    return next(e)
  })

  // What the agent says is read after each step of its loop, detached like the rest.
  on('turn.step', async function* ($, e, next) {
    const agentId = e.agentId
    const pane = agentId ? held.get(agentId) : undefined
    let end = () => {}
    if (!off && pane) pane.step = { done: new Promise<void>(resolve => { end = resolve }), end }
    try {
      // Every chunk passes through unchanged; the result is read for its usage and returned as it is.
      const stream = next(e)
      for await (const chunk of stream) yield chunk
      const result = await stream.result
      if (pane) pane.out += Number(result?.usage?.output_tokens) || 0
      if (!off && agentId && held.has(agentId)) later(agentId, () => pull($, agentId))

      return result
    } finally {
      if (pane?.step) pane.step = undefined
      end()
    }
  })

  // Awaited, since the mod's $ answers only until this hook returns. Panes close all at
  // once, so many cannot use up the end's time limit. A pane whose agent failed stays,
  // and every agent's files go, a pane or not.
  on('session.end', async ($, e, next) => {
    try {
      poller?.cancel()
    } catch {
      // Ending must never fail for the poller.
    }
    poller = undefined
    // No opening starts from here; the one in flight is waited for (bounded), so none is left open untracked.
    ending = true
    await within($, LIMIT.timeoutMs, Promise.resolve(current).catch(() => undefined))
    const panes = [...held.values()]
    // Panes not yet opened are not opened: the queue finds nothing held, and nothing waits.
    held.clear()
    pending.clear()
    resting.clear()
    looked.clear()
    opening.clear()
    waiting.length = 0
    await Promise.all(
      panes.map(async pane => {
        try {
          // An agent that never reported counts as stopped.
          if (pane.pane && (pane.status ?? 'stopped') !== 'failed') await pane.terminal.close(pane.pane)
        } catch {
          // Ending must never wait on or fail for a pane.
        }
        await removeFiles($, pane)
      }),
    ).catch(() => undefined)

    return next(e)
  })
}
