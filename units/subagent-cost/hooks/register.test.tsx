import type { AgentInfo } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

const agent = (over: Partial<AgentInfo>): AgentInfo =>
  ({
    id: 'a1',
    description: 'Review totals.js',
    type: 'general-purpose',
    status: 'running',
    kind: 'local_agent',
    taskStatus: 'running',
    label: 'Review totals.js',
    startTime: 1000,
    cwd: '/',
    model: 'claude-haiku-5-5',
    tokenCount: 30876,
    tokenSamples: [],
    hasRow: true,
    cost: { usd: 0.25 },
    ...over,
  }) as AgentInfo

const two = [agent({}), agent({ id: 'a2', description: 'Fix totals.js', model: 'claude-sonnet-5-5', tokenCount: 800, cost: { usd: 0.17 } })]

// The status line and toasts the unit raises, and a list of agents the test can swap.
const watch = (on: any, agents: () => AgentInfo[]) => {
  const seen = { clock: mock.clock(on), status: [] as Array<string | undefined>, toasts: [] as string[] }
  on('agent.list', () => ({ value: agents() }))
  on('ui.status', (_: unknown, e: any) => {
    seen.status.push(e.text)

    return { value: undefined }
  })
  on('ui.toast', (_: unknown, e: any) => {
    seen.toasts.push(e.text)

    return { value: undefined }
  })
  on('agent.report', (_: unknown, e: any) => ({ text: e.text }))
  on('command.register', () => ({ value: undefined }))

  return seen
}
// The unit's work on a report runs detached: let it settle.
const report = async ($: any, seen: { clock: { advance: (ms: number) => Promise<unknown> } }) => {
  await $.agent.report({ agentId: 'a1', subagentType: 'general-purpose', status: 'completed', text: 'x' } as never)
  await seen.clock.advance(0)
}

test('the status line shows the total of the agents\' cost', async ($, on) => {
  const seen = watch(on, () => two)

  await report($, seen)

  expect(seen.status.at(-1)).toBe('subagents $0.42')
})

test('an agent with no cost counts as 0, and a zero total hides the line', async ($, on) => {
  const seen = watch(on, () => [agent({ cost: undefined })])

  await report($, seen)

  expect(seen.status.at(-1)).toBeUndefined()
})

test('the status line follows the cost every 5 seconds while an agent runs', async ($, on) => {
  let list = [agent({ cost: { usd: 0.1 } })]
  const seen = watch(on, () => list)
  const clock = seen.clock
  on('session.start', () => ({ cwd: '/' }))
  await $.session.start({ source: 'startup', cwd: '/' } as never)

  await clock.advance(5000)
  list = [agent({ cost: { usd: 0.3 } })]
  await clock.advance(5000)

  expect(seen.status).toEqual(['subagents $0.10', 'subagents $0.30'])
})

test('the command answers a table with a total line', async ($, on) => {
  watch(on, () => two)

  const out = await $.command.run({ command: 'subagent-cost', args: '' } as never)

  expect(out.text).toBe(
    ['Review totals.js | haiku-5-5 | 30.9k tok | $0.25', 'Fix totals.js | sonnet-5-5 | 800 tok | $0.17', 'Total: $0.42'].join('\n'),
  )
})

test('the budget toast fires once, when the total first passes it', { options: { budget: 0.3 } }, async ($, on) => {
  const seen = watch(on, () => two)

  await report($, seen)
  await report($, seen)

  expect(seen.toasts).toEqual(['Subagents have cost $0.42 (budget $0.30)'])
})

test('under budget there is no toast', { options: { budget: 1 } }, async ($, on) => {
  const seen = watch(on, () => two)

  await report($, seen)

  expect(seen.toasts).toEqual([])
})

test('with no budget there is no toast', async ($, on) => {
  const seen = watch(on, () => two)

  await report($, seen)

  expect(seen.toasts).toEqual([])
})
