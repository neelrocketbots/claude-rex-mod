import { atom, read, update } from 'claude-code'
import type { AgentInfo, Register } from 'claude-code'

import type { CallLog } from '../types'

const PANE = 'subagents'
const KEPT = 3 // tool calls shown under each agent

// The latest tool calls of each subagent, by agent id.
const calls = atom({ plugin: 'subagent-list', key: 'calls' } as const, {} as CallLog, {
  shape: 'calls-1',
})
// Bumped to redraw the pane: the agent list itself is read while drawing.
const tick = atom({ plugin: 'subagent-list', key: 'tick' } as const, 0, {
  shape: 'tick-1',
})

const isLive = (a: AgentInfo) =>
  a.status === 'pending' || a.status === 'running' || a.status === 'waiting'

const mark = (a: AgentInfo) =>
  isLive(a) ? '●' : a.status === 'completed' ? '✓' : a.status === 'idle' ? '○' : '✗'

const tint = (a: AgentInfo) =>
  isLive(a) ? 'yellow' : a.status === 'completed' ? 'green' : a.status === 'idle' ? undefined : 'red'

const short = (model?: string) =>
  (model ?? '').replace(/^claude-/, '').replace(/-\d{8}$/, '')

const span = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000))

  return s < 60 ? s + 's' : Math.floor(s / 60) + 'm ' + (s % 60) + 's'
}

const kilo = (n: number) => (n < 1000 ? String(n) : (n / 1000).toFixed(1) + 'k')

// One line for a tool call: the tool and the argument a person would look for.
const line = (e: Record<string, unknown>) => {
  const arg = e.command ?? e.file_path ?? e.pattern ?? e.description ?? e.url ?? e.query ?? ''

  return (String(e.tool) + ' ' + String(arg).replace(/\s+/g, ' ')).trim().slice(0, 120)
}

// The pane is a view: its own work runs detached, and whatever it throws or rejects is swallowed.
const quietly = (work: () => unknown) => {
  try {
    void Promise.resolve(work()).catch(() => undefined)
  } catch {
    // a synchronous failure is swallowed too
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'subagents',
      description: 'Show this session\'s subagents in a pane',
    })
    quietly(() => $.ui.open({ id: PANE, title: 'Subagents' }))
    // Elapsed time and tokens move while an agent runs: redraw every two seconds
    // then, and say how many run in the status line.
    $.clock.every(2000, async () => {
      try {
        const live = (await $.agent.list()).filter(isLive).length
        $.ui.status(live === 0 ? undefined : live + (live === 1 ? ' subagent' : ' subagents') + ' running')
        if (live > 0) await update($, tick, n => n + 1)
      } catch {
        // The next tick tries again.
      }
    })

    return next(e)
  })

  on('command.run', { command: 'subagents' }, async $ => {
    await $.ui.open({ id: PANE, title: 'Subagents' })

    return { text: 'Subagents pane opened.' }
  })

  on('agent.spawn', async ($, e, next) => {
    const started = await next(e)
    // A redraw or a pane that fails must not fail the spawn.
    await update($, tick, n => n + 1).catch(() => undefined)

    return started
  })

  on('tool.call', async ($, e, next) => {
    const result = await next(e)
    const id = e.agentId
    if (id) {
      const text = line(e as unknown as Record<string, unknown>)
      // The pane is a view: the call is answered first, and the write that follows is detached.
      quietly(() => update($, calls, log => ({ ...log, [id]: [...(log[id] ?? []), text].slice(-KEPT) })))
    }

    return result
  })

  on('agent.report', async ($, e, next) => {
    const report = await next(e)
    await update($, tick, n => n + 1).catch(() => undefined)

    return report
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    await read($, tick)
    const log = await read($, calls)
    const now = await $.clock.now()
    const agents = [...(await $.agent.list())].sort((a, b) => b.startTime - a.startTime)
    const live = agents.filter(isLive).length

    return (
      <Box flexDirection="column">
        {agents.length === 0 && <Text dimColor>No subagents yet.</Text>}
        {agents.length > 0 && (
          <Text dimColor>
            {live} running · {agents.length - live} finished
          </Text>
        )}
        {agents.map(a => (
          <Box flexDirection="column" marginTop={1}>
            <Text>
              <Text color={tint(a)}>{mark(a)}</Text> {a.description}
            </Text>
            <Text dimColor>
              {'  '}
              {[a.status, short(a.model), isLive(a) ? span(now - a.startTime) : '', kilo(a.tokenCount) + ' tok']
                .filter(Boolean)
                .join(' · ')}
            </Text>
            {isLive(a) &&
              (log[a.id] ?? []).map(text => (
                <Text dimColor>
                  {'  → '}
                  {text}
                </Text>
              ))}
          </Box>
        ))}
      </Box>
    )
  })
}
