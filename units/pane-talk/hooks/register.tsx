import type { EngineInterface, Register } from 'claude-code'

// What the pane runs in place of a plain tail: the log is followed in the background, and
// every line typed in the pane is appended to the inbox, which this unit reads. The tail
// is stopped when the reader ends.
const READER =
  'tail -n +1 -F "$1" & t=$!; trap \'kill $t\' EXIT; while IFS= read -r line; do printf "%s\\n" "$line" >> "$2"; done'
const POLL_MS = 1000

// Lines handled so far per agent, and agents that have reported. Module variables: a reload
// forgets them with the panes subagent-panes holds, so a fresh pane starts from line one.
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
      const text = await $.fs.read(inboxOf(pane.log)).catch(() => undefined)
      if (text === undefined) continue
      const lines = text.split('\n').slice(0, -1)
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

  // The pane runs the reader beside the tail; the host splits it as it would the plain tail.
  on('panes.host', async ($, e, next) => {
    const log = e.do === 'split' && e.argv[0] === 'tail' ? e.argv.at(-1) : undefined
    if (e.do === 'split' && log?.endsWith('.log'))
      return next({ ...e, argv: ['/bin/sh', '-c', READER, 'sh', log, inboxOf(log)] })

    return next(e)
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
    await $.process.run(['/bin/rm', '-f', inboxOf(pane.log)]).catch(() => undefined)

    return gone
  })
}
