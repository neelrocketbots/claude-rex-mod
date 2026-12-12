import type { EngineInterface, Register } from 'claude-code'

// What the pane runs in place of a plain tail: the log is followed in the background, and
// every line typed in the pane is appended to the inbox, which this unit reads. The tail
// is stopped when the reader ends.
const READER =
  'tail -n +1 -F "$1" & t=$!; trap \'kill $t\' EXIT; while IFS= read -r line; do printf "%s\\n" "$line" >> "$2"; done'
const POLL_MS = 1000

// Lines handled so far per agent, and agents that have reported. Module variables: a reload
// forgets them with the panes subagent-panes holds. A pane first seen by the poll (not made
// since the module loaded) starts at its inbox's current end, so a reload never resends.
const handled = new Map<string, number>()
const reported = new Set<string>()
let busy = false
let polling = false

const inboxOf = (log: string) => log.replace(/\.log$/, '.in')

// One pass over every open pane's inbox: new lines go to the subagent, and each line is
// echoed into the pane, or answered there when it cannot be delivered.
const poll = async ($: EngineInterface) => {
  if (busy) return
  busy = true
  try {
    for (const pane of await $.panes.list()) {
      // No inbox before anything is typed is the normal case: look first, so no read fails.
      const text = (await $.fs.exists(inboxOf(pane.log))) ? await $.fs.read(inboxOf(pane.log)).catch(() => undefined) : undefined
      const lines = text === undefined ? [] : text.split('\n').slice(0, -1)
      // First sight of a pane that was open before this module loaded: what is typed already was handled.
      if (!handled.has(pane.agentId)) {
        handled.set(pane.agentId, lines.length)
        continue
      }
      if (text === undefined) continue
      const fresh = lines.slice(handled.get(pane.agentId) ?? 0)
      handled.set(pane.agentId, lines.length)
      for (const line of fresh) {
        if (line.trim() === '') continue
        if (reported.has(pane.agentId)) {
          await $.panes.append({ agentId: pane.agentId, text: 'not sent: this subagent has already reported' })
          continue
        }
        const sent = await $.session.send({ to: { agentId: pane.agentId }, text: line }).catch(() => undefined)
        await $.panes.append({
          agentId: pane.agentId,
          text: sent?.isDelivered ? 'you: ' + line : 'not sent: ' + (sent?.reason ?? 'the subagent did not answer'),
        })
      }
    }
  } catch {
    // The next pass tries again.
  } finally {
    busy = false
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    // One poller per module load, however many times the session starts.
    if (!polling) {
      polling = true
      $.clock.every(POLL_MS, () => poll($))
    }

    return next(e)
  })

  // The pane runs the reader beside the tail. The spawn asks panes.command for what the
  // split runs, whichever terminal unit makes the split, so this cannot be bypassed.
  on('panes.command', async ($, e, next) => {
    const made = await next(e)
    if (!made?.value || !e.log.endsWith('.log')) return made
    // A pane made now has nothing typed yet.
    handled.set(e.agentId, 0)

    return { value: ['/bin/sh', '-c', READER, 'sh', e.log, inboxOf(e.log)] }
  })

  on('agent.report', async ($, e, next) => {
    const report = await next(e)
    reported.add(e.agentId)

    return report
  })

  // The inbox goes with the pane; a pane that is kept (nothing answered) keeps its inbox too.
  on('panes.close', async ($, e, next) => {
    const gone = await next(e)
    // A call on a noun answers { value }.
    const pane = gone?.value
    // No pane came back: another unit kept it, and its state stays as it was.
    if (!pane) return gone
    handled.delete(e.agentId)
    reported.delete(e.agentId)
    await $.process.run(['/bin/rm', '-f', inboxOf(pane.log)], { timeoutMs: 3000 }).catch(() => undefined)

    return gone
  })
}
