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
  'if command -v perl >/dev/null 2>&1 && [ -f "$1" ]; then exec perl "$1" "$2" "$3"; else exec tail -n +1 -F "$2"; fi'
const OPEN_DEADLINE_MS = 4000
const SEND_LIMIT_MS = 3000
// Removes the log and inbox files in the session's folder that no tracked pane owns.
const LEFTOVERS =
  'cd "$1" 2>/dev/null || exit 0; shift; for f in *.log *.in; do [ -e "$f" ] || continue; k=0; for n in "$@"; do [ "$f" = "$n" ] && k=1; done; [ $k = 0 ] && rm -f "$f"; done; exit 0'
const MAX_LINE = 240
const MAX_REPLY_LINES = 12
const MAX_REPLY_CHARS = 1200

type Status = 'completed' | 'failed' | 'stopped'
type Pane = {
  pane: string
  log: string
  inbox: string
  terminal: Terminal
  handled: number
  root: string
  home: string
  // The uuid of the last message of the agent read, and the last text shown from it.
  after?: string
  lastText: string
  // When the agent reported completed or stopped (a count): the pane is a slot the next pane may take, oldest first. A failed pane has none.
  doneAt?: number
  timer?: { cancel: () => void }
  // What the last thing written was (a tool call's id, or nothing): a result goes under its own call only while that call's line is still the last.
  tail: string
}

const short = (model?: string) => (model ?? '').replace(/^claude-/, '').replace(/-\d{8}$/, '')

const MAX_SUMMARY = 80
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
const resultLines = (tool: string, result: Record<string, any> | undefined): string[] => {
  if (!result) return []
  const text = typeof result.deny === 'string' ? result.deny : String(result.text ?? '')
  const rows = text.replace(/\r/g, '').split('\n').map(row => row.trimEnd())
  while (rows.length && rows[rows.length - 1] === '') rows.pop()
  while (rows.length && rows[0] === '') rows.shift()
  if (typeof result.deny === 'string' || result.isError) return ['Error: ' + (rows[0] ?? '')]
  if (rows.length === 0) return []
  if (tool === 'Read') return ['Read ' + (result.result?.file?.numLines ?? rows.length) + ' lines']

  return [...rows.slice(0, MAX_RESULT_LINES), ...(rows.length > MAX_RESULT_LINES ? ['… +' + (rows.length - MAX_RESULT_LINES) + ' lines'] : [])]
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// A path under the session's directory is written relative to it, one under HOME as ~/...
export const shorten = (text: string, dirs: { root: string; home: string }) => {
  let out = text
  if (dirs.root.length > 1) out = out.split(dirs.root + '/').join('').replace(new RegExp(escape(dirs.root) + '(?![\\w./-])', 'g'), '.')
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
// What each agent reported: the pane is closed by it, and a line typed after it is not sent.
const reported = new Map<string, Status>()
// Spawns arrive together: placing one pane at a time lets each see the last.
let placing: Promise<unknown> = Promise.resolve()
// Work on observed calls (log lines, the timer): one chain keeps the lines in order, and
// nothing waits for it, so what the mod observes is never held up or failed.
let work: Promise<unknown> = Promise.resolve()
const later = (fn: () => Promise<unknown>) => {
  work = work.then(fn).catch(() => undefined)
}
let poller: { cancel: () => void } | undefined
// Whether this module load has looked for files no pane of it tracks.
let cleaned = false
let finished = 0
let busy = false

const sysOf = ($: EngineInterface): Sys => ({
  run: (argv, stdin) => $.process.run(argv, stdin === undefined ? LIMIT : { stdin, ...LIMIT }),
})

const append = async ($: EngineInterface, agentId: string, text: string, tail = '') => {
  const pane = held.get(agentId)
  if (!pane) return
  pane.tail = tail
  const capped = strip(text).split('\n').map(cap).join('\n')
  await sysOf($).run(['/bin/sh', '-c', 'cat >> "$1"', 'sh', pane.log], capped + '\n').catch(() => undefined)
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
    // A block: a blank line, then ⏺ and the text, its further lines indented under it.
    said.push('\n⏺ ' + text.split('\n').map(row => (row ? '  ' + row : row)).join('\n').slice(2))
  }
  if (said.length) await append($, agentId, said.join('\n'))
}

const removeFiles = async ($: EngineInterface, pane: Pane) => {
  await sysOf($).run(['/bin/rm', '-f', pane.log, pane.inbox]).catch(() => undefined)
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
  if (busy) return
  busy = true
  try {
    for (const [agentId, pane] of [...held]) {
      // No inbox before anything is typed is the normal case: look first, so no read fails.
      if (!(await $.fs.exists(pane.inbox))) continue
      const text = await $.fs.read(pane.inbox).catch(() => undefined)
      if (text === undefined) continue
      const lines = text.split('\n').slice(0, -1)
      const fresh = lines.slice(pane.handled)
      pane.handled = lines.length
      for (const typed of fresh) {
        if (typed.trim() === '') continue
        if (reported.has(agentId)) {
          await append($, agentId, '\n> ' + typed + '\n  (not delivered: the subagent had finished)')
          continue
        }
        const sent = await within($, SEND_LIMIT_MS, $.session.send({ to: { agentId }, text: typed }).catch(() => undefined))
        await append($, agentId, '\n> ' + typed + (sent?.isDelivered ? '' : '\n  (not delivered)'))
      }
    }
  } catch {
    // The next pass tries again.
  } finally {
    busy = false
  }
}

// Opens the pane for a new agent: the terminal answers where, the log is written, the
// terminal splits, and the pane is kept. No terminal, no place or no pane: nothing is kept.
// A spawn waits for it at most OPEN_DEADLINE_MS, its time in the queue included; once the
// spawn has gone on (ctl.over), the open stops at its next step and keeps nothing.
const open = async ($: EngineInterface, off: boolean, input: { agentId: string; title: string; model: string }, ctl: { over: boolean }) => {
  const sys = sysOf($)
  const home = await $.env.get('HOME')
  if (ctl.over || off || !home || (await $.env.get('SUBAGENT_PANES')) === 'off' || held.has(input.agentId)) return
  const terminal = detect(
    {
      TMUX_PANE: await $.env.get('TMUX_PANE'),
      ITERM_SESSION_ID: await $.env.get('ITERM_SESSION_ID'),
      TERM_PROGRAM: await $.env.get('TERM_PROGRAM'),
      REX_BLOCK: await $.env.get('REX_BLOCK'),
    },
    sys,
  )
  if (!terminal) return
  // A finished pane's slot is taken first, oldest first; the other panes are what is split otherwise.
  const done = [...held.values()].filter(p => p.doneAt !== undefined).sort((a, b) => (a.doneAt ?? 0) - (b.doneAt ?? 0))
  const plan = await terminal.place({
    slots: done.map(p => p.pane),
    open: [...held.values()].filter(p => p.doneAt === undefined).map(p => p.pane),
  })
  if (!plan || ctl.over) return
  const dir = home + '/.cache/claude-subagent-panes/' + (await $.session.id())
  const log = dir + '/' + input.agentId + '.log'
  const inbox = dir + '/' + input.agentId + '.in'
  // Only the person may read what the subagents did.
  // The viewer script is in the mod's own folder; without it the pane only tails.
  const env = await $.process.hookEnv().catch(() => ({}) as Record<string, string>)
  const script = env.CLAUDE_PLUGIN_ROOT ? env.CLAUDE_PLUGIN_ROOT + '/bin/pane.pl' : ''
  await sys.run(['/bin/mkdir', '-p', '-m', '700', dir])
  // After a reload or a crash: files of panes this module does not track.
  if (!cleaned) {
    cleaned = true
    const keep = [...held.values()].flatMap(p => [p.log, p.inbox]).concat([log, inbox]).map(path => path.slice(dir.length + 1))
    await sys.run(['/bin/sh', '-c', LEFTOVERS, 'sh', dir, ...keep]).catch(() => undefined)
  }
  if (ctl.over) return
  const title = oneLine(input.title) || 'subagent'
  await $.fs.write(log, title + '\n' + oneLine(short(input.model)) + '\n')
  const pane = await terminal.split(plan.place, 'agent:' + title.slice(0, 40), ['/bin/sh', '-c', PANE_COMMAND, 'sh', script, log, inbox])
  if (!pane || ctl.over) {
    if (pane) await terminal.close(pane)
    await sys.run(['/bin/rm', '-f', log])

    return
  }
  // The slot it took is closed at once, with its timer and files.
  const old = plan.reuse ? [...held].find(([, p]) => p.pane === plan.reuse) : undefined
  if (old) {
    old[1].timer?.cancel()
    held.delete(old[0])
    reported.delete(old[0])
    await terminal.close(old[1].pane)
    await removeFiles($, old[1])
  }
  held.set(input.agentId, { pane, log, inbox, terminal, handled: 0, root: await $.session.cwd().catch(() => ''), home, lastText: '', tail: '' })
  try {
    poller ??= $.clock.every(POLL_MS, () => void poll($))
  } catch {
    // No clock: typing is not polled.
  }
}

// Forgets the pane, closes it on the terminal and removes its files.
const closeAgent = async ($: EngineInterface, agentId: string) => {
  const pane = held.get(agentId)
  if (!pane) return
  held.delete(agentId)
  // The pane is gone: a later pane under the same id starts with no reported status.
  reported.delete(agentId)
  try {
    await pane.terminal.close(pane.pane)
  } finally {
    await removeFiles($, pane)
  }
}

export const register: Register = (on, options) => {
  const off = options.panes === 'off'

  on('agent.spawn', async ($, e, next) => {
    const started = await next(e)
    if (!off && 'agentId' in started && started.agentId) {
      const input = { agentId: started.agentId, title: e.description || 'subagent', model: started.model }
      const ctl = { over: false }
      const run = placing.then(() => open($, off, input, ctl))
      placing = run.catch(() => undefined)
      await within($, OPEN_DEADLINE_MS, run.catch(() => undefined))
      ctl.over = true
    }

    return started
  })

  on('tool.call', async ($, e, next) => {
    const agentId = e.agentId
    const tool = String(e.tool)
    const pane = agentId ? held.get(agentId) : undefined
    // The call's own line is written as it starts; the mod's internal tools are not shown.
    const id = String(e.tool_use_id ?? '') || tool + Math.random()
    const shown = !off && agentId && pane && !tool.startsWith('Subagent')
    if (shown) later(() => append($, agentId, '\n' + callLine(e as unknown as Record<string, unknown>, pane), id))
    const result = await next(e)
    if (shown) {
      later(async () => {
        const rows = resultLines(tool, result as Record<string, any>)
        if (rows.length === 0) return
        // The log only grows: under its call while that is the last line, else named.
        if (held.get(agentId)?.tail === id) await append($, agentId, rows.map((row, i) => (i === 0 ? '  ⎿  ' : '     ') + row).join('\n'), id)
        else await append($, agentId, '  ⎿  ' + tool + ': ' + (rows[0] ?? ''))
      })
    }

    return result
  })

  on('agent.report', async ($, e, next) => {
    const report = await next(e)
    const agentId = e.agentId
    const status = e.status
    // Only an agent with a pane has a status to remember.
    const mine = held.get(agentId)
    if (mine) {
      reported.set(agentId, status)
      if (status !== 'failed') mine.doneAt = ++finished
    }
    later(async () => {
      // An agent with no pane has nothing to show or to close.
      const pane = held.get(agentId)
      if (!pane) return
      // The last thing it said, so the report below is not shown a second time.
      await pull($, agentId).catch(() => undefined)
      const same = pane.lastText !== '' && pane.lastText === String(e.text ?? '').trim()
      await append($, agentId, '\n' + (status === 'failed' ? '✗ ' : '✓ ') + status + (same ? '' : '\n\n' + clip(String(e.text ?? ''))))
      // Left open long enough to read, then closed. A failed one is left for the person.
      if (status !== 'failed') pane.timer = $.clock.after(CLOSE_AFTER_MS, () => void closeAgent($, agentId).catch(() => undefined))
    })

    return report
  })

  // What the agent says is read after each step of its loop, detached like the rest.
  on('turn.step', async function* ($, e, next) {
    const result = yield* next(e)
    const agentId = e.agentId
    if (!off && agentId && held.has(agentId)) later(() => pull($, agentId))

    return result
  })

  // Awaited, since the mod's $ answers only until this hook returns. Panes close all at
  // once, so many cannot use up the end's time limit. A pane whose agent failed stays,
  // and every pane's files go.
  on('session.end', async ($, e, next) => {
    try {
      poller?.cancel()
    } catch {
      // Ending must never fail for the poller.
    }
    poller = undefined
    const panes = [...held]
    held.clear()
    const statuses = new Map(reported)
    reported.clear()
    await Promise.all(
      panes.map(async ([agentId, pane]) => {
        try {
          // An agent that never reported counts as stopped.
          if ((statuses.get(agentId) ?? 'stopped') !== 'failed') await pane.terminal.close(pane.pane)
        } catch {
          // Ending must never wait on or fail for a pane.
        }
        await removeFiles($, pane)
      }),
    ).catch(() => undefined)

    return next(e)
  })
}
