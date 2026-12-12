import type { EngineInterface, Register } from 'claude-code'

import { detect, type Sys, type Terminal } from './terminals'

const CLOSE_AFTER_MS = 20000
const POLL_MS = 1000
// Every terminal call, and every process a spawn waits on, is held to this.
const LIMIT = { timeoutMs: 3000 }

// What the pane runs: the log is followed in the background with the terminal's echo off
// (the typed line is shown once, as the "you: ..." line in the log), and every line typed
// is appended to the inbox, which the poll reads. The tail stops when the reader ends.
const READER =
  'stty -echo 2>/dev/null; tail -n +1 -F "$1" & t=$!; trap \'kill $t; stty echo 2>/dev/null\' EXIT; while IFS= read -r line; do printf "%s\\n" "$line" >> "$2"; done'

type Status = 'completed' | 'failed' | 'stopped'
type Pane = { pane: string; log: string; inbox: string; terminal: Terminal; handled: number }

const short = (model?: string) => (model ?? '').replace(/^claude-/, '').replace(/-\d{8}$/, '')

// One line for a tool call: the tool and the argument a person would look for.
const line = (e: Record<string, unknown>) => {
  const arg = e.command ?? e.file_path ?? e.pattern ?? e.description ?? e.url ?? e.query ?? ''

  return (String(e.tool) + ' ' + String(arg).replace(/\s+/g, ' ')).trim().slice(0, 120)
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
  await sysOf($).run(['/bin/sh', '-c', 'cat >> "$1"', 'sh', pane.log], text + '\n').catch(() => undefined)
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
          await append($, agentId, 'not sent: this subagent has already reported')
          continue
        }
        const sent = await $.session.send({ to: { agentId }, text: typed }).catch(() => undefined)
        await append($, agentId, sent?.isDelivered ? 'you: ' + typed : 'not sent: ' + (sent?.reason ?? 'the subagent did not answer'))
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
  await sys.run(['/bin/mkdir', '-p', '-m', '700', dir])
  await $.fs.write(log, input.title + '\n' + short(input.model) + '\n\n')
  const pane = await terminal.split(place, 'agent:' + input.title.slice(0, 40), ['/bin/sh', '-c', READER, 'sh', log, inbox])
  if (!pane) {
    await sys.run(['/bin/rm', '-f', log])

    return
  }
  held.set(input.agentId, { pane, log, inbox, terminal, handled: 0 })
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
    if (!off && agentId) {
      const text = '→ ' + line(e as unknown as Record<string, unknown>)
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
    const text = '\n' + (status === 'completed' ? '✓ ' : '✗ ') + status + '\n\n' + e.text
    later(async () => {
      // An agent with no pane has nothing to show or to close.
      if (!held.has(agentId)) return
      await append($, agentId, text)
      // Left open long enough to read, then closed. A failed one is left for the person.
      if (status !== 'failed') $.clock.after(CLOSE_AFTER_MS, () => void closeAgent($, agentId).catch(() => undefined))
    })

    return report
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
