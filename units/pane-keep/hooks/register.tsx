import type { EngineInterface, Register } from 'claude-code'

type Kept = Awaited<ReturnType<EngineInterface['panes']['list']>>[number]

const PREFIX = 'kept:'

// A pane that failed or was stopped stays open with its log, so the person can read what
// went wrong. Entries live in $.store, one key per agent, so they outlast a reload and a
// restart; `/subagent-log` lists them and `/subagent-log clear` closes them for good.
export const register: Register = (on, options) => {
  const keeps = (status: string) =>
    options.keep === 'all' || (options.keep === 'failed' && (status === 'failed' || status === 'stopped'))

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'subagent-log',
      description: 'List the kept subagent panes and their logs; "clear" closes them and deletes the logs',
    })

    return next(e)
  })

  // Answering without next keeps the pane: subagent-panes then neither forgets it nor
  // deletes its log, and the caller has nothing to close on the host.
  on('panes.close', async ($, e, next) => {
    try {
      const kept = await $.store.get(PREFIX + e.agentId)
      if (kept === undefined && keeps(e.status)) {
        const pane = (await $.panes.list()).find(p => p.agentId === e.agentId)
        if (pane) {
          await $.store.set(PREFIX + e.agentId, pane)

          return { value: undefined }
        }
      }
    } catch {
      // A store that fails must not leave a pane the caller expects closed.
    }

    // Anything else, including a pane already kept (what `clear` closes), closes as usual.
    return next(e)
  })

  on('command.run', { command: 'subagent-log' }, async ($, e) => {
    const ids = (await $.store.keys()).filter(k => k.startsWith(PREFIX))
    const kept = (await Promise.all(ids.map(k => $.store.get(k)))) as Kept[]
    if (kept.length === 0) return { text: 'No kept subagent panes.' }
    if (String(e.args ?? '').trim() !== 'clear') return { text: kept.map(p => p.title + '  ' + p.log).join('\n') }

    for (const [i, pane] of kept.entries()) {
      // Forgets the pane in subagent-panes (the entry is kept, so it lets go), then closes it
      // on the host; after a reload that unit no longer knows it, and the log is removed here.
      await $.panes.close({ agentId: pane.agentId, status: 'completed' }).catch(() => undefined)
      await $.panes.host({ do: 'close', pane: pane.pane }).catch(() => undefined)
      await $.process.run(['/bin/rm', '-f', pane.log, pane.log.replace(/\.log$/, '.in')]).catch(() => undefined)
      await $.store.delete(ids[i] as string)
    }

    return { text: 'Closed ' + kept.length + ' kept subagent ' + (kept.length === 1 ? 'pane' : 'panes') + '.' }
  })
}
