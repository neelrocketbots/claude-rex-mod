import type { EngineInterface, Register } from 'claude-code'

type Pane = Awaited<ReturnType<EngineInterface['panes']['list']>>[number]
// Which terminal a pane was made in, and which instance of it: pane ids repeat (tmux %3), and
// $.store is shared by every session and outlives restarts, so a pane is closed only by the
// terminal instance that made it.
type Where = { host: 'rex' | 'tmux' | 'iterm' | undefined; instance: string | undefined; sessionId: string }
type Kept = Pane & Partial<Where>

// Same order as the terminal units answer: tmux first, then iTerm2, then Rex.
const whereAmI = async ($: EngineInterface): Promise<Where> => {
  const sessionId = await $.session.id()
  const tmux = await $.env.get('TMUX')
  if (tmux) return { host: 'tmux', instance: tmux, sessionId }
  if ((await $.env.get('TERM_PROGRAM')) === 'iTerm.app' && (await $.env.get('ITERM_SESSION_ID')))
    return { host: 'iterm', instance: sessionId, sessionId }
  if (await $.env.get('REX_BLOCK')) return { host: 'rex', instance: await $.env.get('REX_SERVER'), sessionId }

  return { host: undefined, instance: undefined, sessionId }
}

const PREFIX = 'kept:'

// Agent ids whose pane `clear` is closing right now: only those pass a close on. Any other close
// of a kept pane (the session ending, /clear) answers nothing, so the pane stays.
const clearing = new Set<string>()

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
          await $.store.set(PREFIX + e.agentId, { ...pane, ...(await whereAmI($)) })

          return { value: undefined }
        }
      }
    } catch {
      // A store that fails must not leave a pane the caller expects closed.
    }

    try {
      // A pane already kept stays unless this unit's own `clear` is the one closing it.
      if ((await $.store.get(PREFIX + e.agentId)) !== undefined && !clearing.has(e.agentId)) return { value: undefined }
    } catch {
      // A store that fails must not leave a pane the caller expects closed.
    }

    return next(e)
  })

  on('command.run', { command: 'subagent-log' }, async ($, e) => {
    const ids = (await $.store.keys()).filter(k => k.startsWith(PREFIX))
    const kept = (await Promise.all(ids.map(k => $.store.get(k)))) as Kept[]
    if (kept.length === 0) return { text: 'No kept subagent panes.' }
    if (String(e.args ?? '').trim() !== 'clear') return { text: kept.map(p => p.title + '  ' + p.log).join('\n') }

    const here = await whereAmI($)
    const left: string[] = []
    let closed = 0
    for (const [i, pane] of kept.entries()) {
      // Only the terminal instance that made a pane may close it; any other pane id may be a stranger's.
      const mine = here.host !== undefined && !!here.instance && pane.host === here.host && pane.instance === here.instance
      // Always forgotten in subagent-panes, so it does not come back; the hook above lets this one pass.
      clearing.add(pane.agentId)
      try {
        await $.panes.close({ agentId: pane.agentId, status: 'completed' }).catch(() => undefined)
      } finally {
        clearing.delete(pane.agentId)
      }
      if (mine) {
        await $.panes.host({ do: 'close', pane: pane.pane }).catch(() => undefined)
        closed++
      } else {
        left.push(pane.title + ': pane left open, close it by hand')
      }
      await $.process.run(['/bin/rm', '-f', pane.log, pane.log.replace(/\.log$/, '.in')]).catch(() => undefined)
      await $.store.delete(ids[i] as string)
    }
    const done = closed > 0 || left.length === 0 ? ['Closed ' + closed + ' kept subagent ' + (closed === 1 ? 'pane' : 'panes') + '.'] : []

    return { text: [...done, ...left].join('\n') }
  })
}
