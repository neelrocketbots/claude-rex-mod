import type { EngineInterface, Register } from 'claude-code'
import type { PanesHostAction, PanesHostResult, PanesPane } from '../types'

import { choosePlace } from './layout'

const CLOSE_AFTER_MS = 20000
// A host call that a spawn waits on never holds it longer than this.
const HOST_TIMEOUT = { timeoutMs: 3000 }

const short = (model?: string) => (model ?? '').replace(/^claude-/, '').replace(/-\d{8}$/, '')

// One line for a tool call: the tool and the argument a person would look for.
const line = (e: Record<string, unknown>) => {
  const arg = e.command ?? e.file_path ?? e.pattern ?? e.description ?? e.url ?? e.query ?? ''

  return (String(e.tool) + ' ' + String(arg).replace(/\s+/g, ' ')).trim().slice(0, 120)
}

// One terminal pane per subagent, each a plain `tail` of a log this unit writes, so
// the subagent stays an in-process one and costs nothing extra. The panes are module
// variables: a reload forgets ones that are open, which then stay until closed by hand.
const held = new Map<string, PanesPane>()
// What each agent reported, so the session ending closes a finished pane as the status it finished with.
const reported = new Map<string, 'completed' | 'failed' | 'stopped'>()
// Spawns arrive together: placing one pane at a time lets each see the last.
let placing: Promise<unknown> = Promise.resolve()
// The unit's work on observed calls (log lines, the timer): one chain keeps the lines in
// order, and nothing waits for it, so what the unit observes is never held up or failed.
let work: Promise<unknown> = Promise.resolve()
// Calling $ after the hook returned is safe here: the unit hooks no events on its own noun.
const later = (fn: () => Promise<unknown>) => {
  work = work.then(fn).catch(() => undefined)
}

// What a noun body reaches, handed in as closures over `beneath`: a noun's methods have
// no `$`, and cannot call the noun's own events. What chains several of them (opening,
// closing) is done by the unit's hooks, which hold `$`.
type Reach = {
  run: (argv: string[], stdin?: string) => Promise<{ stdout: string }>
  rexBlock: () => Promise<string | undefined>
}

const panesOf = (reach: Reach) => {
  // Each Rex command answers null when it fails or prints nothing.
  const rex = async (...argv: string[]): Promise<any> => {
    try {
      return JSON.parse((await reach.run(['rex', ...argv])).stdout || 'null')
    } catch {
      return null
    }
  }

  return {
    // Host work for Rex; {} for every action when the session is not in a Rex block.
    host: async (action: PanesHostAction): Promise<PanesHostResult> => {
      const session = await reach.rexBlock()
      if (!session) return {}
      if (action.do === 'place') {
        const size = await rex('block', 'call', '-b', session, 'size')
        const listed = await rex('block', 'ls', '--json')
        const windowId = (listed?.blocks ?? []).find((b: any) => b.block_id === session)?.window_id
        if (!windowId) return {}
        const place = choosePlace(await rex('window', 'inspect', windowId, '--json'), size, session, action.open)

        return place ? { place } : {}
      }
      if (action.do === 'split') {
        const made = await rex(
          'split', '-b', action.place.anchor, '--split=' + action.place.split,
          '--label', action.label, '--focus=false', '--json', '--', ...action.argv,
        )
        const pane = (made?.block_ids ?? [])[0]

        return pane ? { pane } : {}
      }
      await rex('block', 'close', action.pane)

      return {}
    },
    track: async (pane: PanesPane) => {
      held.set(pane.agentId, pane)
    },
    append: async (input: { agentId: string; text: string }) => {
      const pane = held.get(input.agentId)
      if (!pane) return
      await reach.run(['/bin/sh', '-c', 'cat >> "$1"', 'sh', pane.log], input.text + '\n').catch(() => undefined)
    },
    // What the pane runs; a unit may hook this to wrap the reader (pane-talk does).
    command: async (input: { agentId: string; log: string }) => ['tail', '-n', '+1', '-F', input.log],
    close: async (input: { agentId: string; status: 'completed' | 'failed' | 'stopped' }) => {
      const pane = held.get(input.agentId)
      if (!pane) return undefined
      held.delete(input.agentId)
      await reach.run(['/bin/rm', '-f', pane.log]).catch(() => undefined)

      return pane
    },
    list: async () => [...held.values()],
  }
}

// Opens the pane for a new agent: the host answers where, the log is written, the host
// splits, and the pane is tracked. No place or no pane back: nothing is tracked.
const open = async ($: EngineInterface, input: { agentId: string; title: string; model: string }) => {
  const home = await $.env.get('HOME')
  if (!home || (await $.env.get('SUBAGENT_PANES')) === 'off' || (await $.panes.list()).some(p => p.agentId === input.agentId))
    return
  const { place } = await $.panes.host({ do: 'place', open: (await $.panes.list()).map(p => p.pane) })
  // No room, or no terminal: the list pane, if installed, still shows the agent.
  if (!place) return
  const dir = home + '/.cache/claude-subagent-panes/' + (await $.session.id())
  const log = dir + '/' + input.agentId + '.log'
  // Only the person may read what the subagents did.
  await $.process.run(['/bin/mkdir', '-p', '-m', '700', dir], HOST_TIMEOUT)
  await $.fs.write(log, input.title + '\n' + short(input.model) + '\n\n')
  const { pane } = await $.panes.host({
    do: 'split',
    place,
    label: 'agent:' + input.title.slice(0, 40),
    argv: await $.panes.command({ agentId: input.agentId, log }),
  })
  if (!pane) {
    await $.process.run(['/bin/rm', '-f', log], HOST_TIMEOUT)

    return
  }
  await $.panes.track({ agentId: input.agentId, pane, log, title: input.title })
}

// Forgets the pane (a unit that keeps panes answers nothing) and closes it on the host.
const closeAgent = async ($: EngineInterface, agentId: string, status: 'completed' | 'failed' | 'stopped') => {
  try {
    const gone = await $.panes.close({ agentId, status })
    if (gone) await $.panes.host({ do: 'close', pane: gone.pane })
  } finally {
    // The pane is gone: a later pane under the same id starts with no reported status.
    reported.delete(agentId)
  }
}

export const register: Register = on => {
  on('engine.create', async ($, e, next) => {
    const beneath: Omit<EngineInterface, 'panes'> = await next(e)

    return {
      ...beneath,
      panes: panesOf({
        run: (argv, stdin) => beneath.process.run(argv, stdin === undefined ? HOST_TIMEOUT : { stdin, ...HOST_TIMEOUT }),
        rexBlock: () => beneath.env.get('REX_BLOCK'),
      }),
    }
  })

  on('agent.spawn', async ($, e, next) => {
    const started = await next(e)
    if ('agentId' in started && started.agentId) {
      const input = { agentId: started.agentId, title: e.description || 'subagent', model: started.model }
      const run = placing.then(() => open($, input))
      placing = run.catch(() => undefined)
      await run.catch(() => undefined)
    }

    return started
  })

  // A session that ends before the 20 s timer would leave its panes and logs: close them
  // now, awaited, since the unit's `$` answers only until this hook returns. A pane another
  // unit keeps (it answers nothing) stays.
  on('session.end', async ($, e, next) => {
    try {
      // All at once, so many panes cannot use up the end's time limit.
      await Promise.all(
        (await $.panes.list()).map(async pane => {
          // Only an agent that never reported is stopped by the end.
          const gone = await $.panes.close({ agentId: pane.agentId, status: reported.get(pane.agentId) ?? 'stopped' }).catch(() => undefined)
          reported.delete(pane.agentId)
          if (gone) await $.panes.host({ do: 'close', pane: gone.pane }).catch(() => undefined)
        }),
      )
    } catch {
      // Ending must never wait on or fail for a pane.
    }

    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    const result = await next(e)
    const agentId = e.agentId
    const text = '→ ' + line(e as unknown as Record<string, unknown>)
    if (agentId) later(() => $.panes.append({ agentId, text }))

    return result
  })

  on('agent.report', async ($, e, next) => {
    const report = await next(e)
    const agentId = e.agentId
    const status = e.status
    // Only an agent with a pane has a status to remember.
    if ((await Promise.resolve($.panes.list()).catch(() => [])).some(p => p.agentId === agentId)) reported.set(agentId, status)
    const text = '\n' + (status === 'completed' ? '✓ ' : '✗ ') + status + '\n\n' + e.text
    later(async () => {
      // An agent with no pane has nothing to show or to close.
      if (!(await $.panes.list()).some(p => p.agentId === agentId)) return
      await $.panes.append({ agentId, text }).catch(() => undefined)
      // Left open long enough to read, then closed with its log.
      await Promise.resolve($.clock.after(CLOSE_AFTER_MS, () => void closeAgent($, agentId, status).catch(() => undefined)))
    })

    return report
  })
}
