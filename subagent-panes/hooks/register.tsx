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
}

const short = (model?: string) => (model ?? '').replace(/^claude-/, '').replace(/-\d{8}$/, '')

// One line for a tool call: the tool and the argument a person would look for.
const line = (e: Record<string, unknown>, pane: Pick<Pane, 'root' | 'home'>) => {
  const arg = e.command ?? e.file_path ?? e.pattern ?? e.description ?? e.url ?? e.query ?? ''

  return (String(e.tool) + ' ' + shorten(String(arg).replace(/\s+/g, ' '), pane)).trim().slice(0, 120)
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// A path under the session's directory is written relative to it, one under HOME as ~/...
export const shorten = (text: string, dirs: { root: string; home: string }) => {
  let out = text
  if (dirs.root.length > 1) out = out.split(dirs.root + '/').join('').replace(new RegExp(escape(dirs.root) + '(?![\\w./-])', 'g'), '.')
  if (dirs.home.length > 1) out = out.split(dirs.home + '/').join('~/').replace(new RegExp(escape(dirs.home) + '(?![\\w./-])', 'g'), '~')

  return out
}

const cap = (text: string) => (text.length > MAX_LINE ? text.slice(0, MAX_LINE - 1) + '…' : text)

// A model's line must not pass for one of the viewer's own: it keys on the first characters.
const plain = (text: string) => (/^(✓|✗|→|you: )/.test(text) ? ' ' + text : text)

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
  if (out.length > MAX_REPLY_CHARS) {
    out = out.slice(0, MAX_REPLY_CHARS)
    cut = true
  }

  return (cut ? out + '…' : out).split('\n').map(row => plain(cap(row))).join('\n')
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
let busy = false

const sysOf = ($: EngineInterface): Sys => ({
  run: (argv, stdin) => $.process.run(argv, stdin === undefined ? LIMIT : { stdin, ...LIMIT }),
})

const append = async ($: EngineInterface, agentId: string, text: string) => {
  const pane = held.get(agentId)
  if (!pane) return
  const capped = text.split('\n').map(cap).join('\n')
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
    said.push(text)
  }
  if (said.length) await append($, agentId, said.join('\n'))
}

const removeFiles = async ($: EngineInterface, pane: Pane) => {
  await sysOf($).run(['/bin/rm', '-f', pane.log, pane.inbox]).catch(() => undefined)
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
          await append($, agentId, 'you: ' + typed + '\n  (not delivered: the subagent had finished)')
          continue
        }
        const sent = await $.session.send({ to: { agentId }, text: typed }).catch(() => undefined)
        await append($, agentId, 'you: ' + typed + (sent?.isDelivered ? '' : '\n  (not delivered)'))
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
const open = async ($: EngineInterface, off: boolean, input: { agentId: string; title: string; model: string }) => {
  const sys = sysOf($)
  const home = await $.env.get('HOME')
  if (off || !home || (await $.env.get('SUBAGENT_PANES')) === 'off' || held.has(input.agentId)) return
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
  const place = await terminal.place([...held.values()].map(p => p.pane))
  if (!place) return
  const dir = home + '/.cache/claude-subagent-panes/' + (await $.session.id())
  const log = dir + '/' + input.agentId + '.log'
  const inbox = dir + '/' + input.agentId + '.in'
  // Only the person may read what the subagents did.
  // The viewer script is in the mod's own folder; without it the pane only tails.
  const env = await $.process.hookEnv().catch(() => ({}) as Record<string, string>)
  const script = env.CLAUDE_PLUGIN_ROOT ? env.CLAUDE_PLUGIN_ROOT + '/bin/pane.pl' : ''
  await sys.run(['/bin/mkdir', '-p', '-m', '700', dir])
  await $.fs.write(log, input.title + '\n' + short(input.model) + '\n\n')
  const pane = await terminal.split(place, 'agent:' + input.title.slice(0, 40), ['/bin/sh', '-c', PANE_COMMAND, 'sh', script, log, inbox])
  if (!pane) {
    await sys.run(['/bin/rm', '-f', log])

    return
  }
  held.set(input.agentId, { pane, log, inbox, terminal, handled: 0, root: await $.session.cwd().catch(() => ''), home, lastText: '' })
  poller ??= $.clock.every(POLL_MS, () => void poll($))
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
      const run = placing.then(() => open($, off, input))
      placing = run.catch(() => undefined)
      await run.catch(() => undefined)
    }

    return started
  })

  on('tool.call', async ($, e, next) => {
    const result = await next(e)
    const agentId = e.agentId
    const pane = agentId ? held.get(agentId) : undefined
    if (!off && agentId && pane) {
      const text = '→ ' + line(e as unknown as Record<string, unknown>, pane)
      later(() => append($, agentId, text))
    }

    return result
  })

  on('agent.report', async ($, e, next) => {
    const report = await next(e)
    const agentId = e.agentId
    const status = e.status
    // Only an agent with a pane has a status to remember.
    if (held.has(agentId)) reported.set(agentId, status)
    later(async () => {
      // An agent with no pane has nothing to show or to close.
      const pane = held.get(agentId)
      if (!pane) return
      // The last thing it said, so the report below is not shown a second time.
      await pull($, agentId).catch(() => undefined)
      const same = pane.lastText !== '' && pane.lastText === String(e.text ?? '').trim()
      await append($, agentId, '\n' + (status === 'failed' ? '✗ ' : '✓ ') + status + (same ? '' : '\n\n' + clip(String(e.text ?? ''))))
      // Left open long enough to read, then closed. A failed one is left for the person.
      if (status !== 'failed') $.clock.after(CLOSE_AFTER_MS, () => void closeAgent($, agentId).catch(() => undefined))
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
    poller?.cancel()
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
