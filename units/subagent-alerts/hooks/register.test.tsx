import type { AgentInfo } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

const agent = (over: Partial<AgentInfo>): AgentInfo =>
  ({
    id: 'a1',
    description: 'Review totals.js',
    type: 'general-purpose',
    status: 'completed',
    kind: 'local_agent',
    taskStatus: 'completed',
    label: 'Review totals.js',
    startTime: 1000,
    cwd: '/',
    model: 'claude-haiku-5-5',
    tokenCount: 10,
    tokenSamples: [],
    hasRow: true,
    ...over,
  }) as AgentInfo

// What the unit raises, with the agents the test says exist. `broken`: afplay is missing.
const watch = (on: any, agents: AgentInfo[], broken = false) => {
  const seen = { clock: mock.clock(on), toasts: [] as string[], notices: [] as string[], runs: [] as string[][] }
  on('agent.list', () => ({ value: agents }))
  on('ui.toast', (_: unknown, e: any) => {
    seen.toasts.push(e.text)

    return { value: undefined }
  })
  on('ui.notify', (_: unknown, e: any) => {
    seen.notices.push(e.text)

    return { value: { isSent: true, channel: 'terminal' } }
  })
  on('process.run', (_: unknown, e: any) => {
    seen.runs.push([...e.argv])
    if (broken) throw new Error('no afplay')

    return { value: { exitCode: 0, stdout: '', stderr: '' } }
  })
  let made = 0
  on('agent.spawn', () => ({ agentId: 'a' + ++made, model: 'haiku' }))
  on('agent.report', (_: unknown, e: any) => ({ text: e.text }))

  return seen
}
const start = async ($: any, n: number) => {
  for (let i = 0; i < n; i++) await $.agent.spawn({ prompt: 'x', description: 'd' } as never)
}
const report = async ($: any, seen: { clock: { advance: (ms: number) => Promise<unknown> } }, status = 'completed', agentId = 'a1') => {
  const out = await $.agent.report({ agentId, subagentType: 'general-purpose', status, text: 'x' } as never)
  // The unit's work on a report runs detached: let it settle.
  await seen.clock.advance(0)

  return out
}

test('a finished subagent toasts its description from the agent list', async ($, on) => {
  const seen = watch(on, [agent({})])

  await report($, seen)

  expect(seen.toasts).toEqual(['✓ Review totals.js'])
})

test('a failed one toasts with its status', async ($, on) => {
  const seen = watch(on, [agent({ status: 'failed' })])

  await report($, seen, 'failed')

  expect(seen.toasts).toEqual(['✗ Review totals.js (failed)'])
})

test('toast off raises no toast', { options: { toast: false } }, async ($, on) => {
  const seen = watch(on, [agent({})])

  await report($, seen)

  expect(seen.toasts).toEqual([])
})

test('notify failed notifies a failure only', async ($, on) => {
  // a3 keeps running, so neither report is the last
  const seen = watch(on, [agent({ status: 'failed' }), agent({ id: 'a2', description: 'Fix totals.js' }), agent({ id: 'a3', status: 'running' })])

  await report($, seen, 'completed', 'a2')
  await report($, seen, 'failed')

  expect(seen.notices).toEqual(['✗ Review totals.js (failed)'])
})

test('notify all notifies every report', { options: { notify: 'all' } }, async ($, on) => {
  const seen = watch(on, [agent({}), agent({ id: 'a2', status: 'running' })])

  await report($, seen)

  expect(seen.notices).toEqual(['✓ Review totals.js'])
})

test('notify off notifies no single report', { options: { notify: 'off' } }, async ($, on) => {
  const seen = watch(on, [agent({ status: 'failed' }), agent({ id: 'a2', status: 'running' })])

  await report($, seen, 'failed')

  expect(seen.notices).toEqual([])
})

test('the last of several to report raises All subagents finished with notify failed', { options: { notify: 'failed' } }, async ($, on) => {
  // a1 is still listed as running when its own report arrives
  const seen = watch(on, [agent({ status: 'running' }), agent({ id: 'a2' })])
  await start($, 2)

  await report($, seen)

  expect(seen.notices).toEqual(['All subagents finished'])
})

test('one subagent alone raises no All subagents finished', { options: { notify: 'failed' } }, async ($, on) => {
  const seen = watch(on, [agent({})])

  await report($, seen)

  expect(seen.notices).toEqual([])
})

const AFPLAY = ['/usr/bin/afplay', '/System/Library/Sounds/Glass.aiff']

test('notify failed: a completed lone agent plays nothing', { options: { sound: 'Glass' } }, async ($, on) => {
  const seen = watch(on, [agent({})])

  await report($, seen)

  expect(seen.runs).toEqual([])
})

test('notify failed: a failed agent plays the sound', { options: { sound: 'Glass' } }, async ($, on) => {
  const seen = watch(on, [agent({ status: 'failed' })])

  await report($, seen, 'failed')

  expect(seen.runs).toEqual([AFPLAY])
})

test('notify all: a completed agent plays the sound', { options: { sound: 'Glass', notify: 'all' } }, async ($, on) => {
  const seen = watch(on, [agent({})])

  await report($, seen)

  expect(seen.runs).toEqual([AFPLAY])
})

test('All subagents finished plays the sound with notify failed', { options: { sound: 'Glass', notify: 'failed' } }, async ($, on) => {
  const seen = watch(on, [agent({ status: 'running' }), agent({ id: 'a2' })])
  await start($, 2)

  await report($, seen)

  expect(seen.runs).toEqual([AFPLAY])
})

test('notify off raises no notification and no sound, even for the last of a batch or a failure', { options: { sound: 'Glass', notify: 'off' } }, async ($, on) => {
  const seen = watch(on, [agent({ status: 'failed', }), agent({ id: 'a2' })])
  await start($, 2)

  await report($, seen, 'failed')

  expect(seen.notices).toEqual([])
  expect(seen.runs).toEqual([])
})

test('sound off runs nothing', { options: { notify: 'all' } }, async ($, on) => {
  const seen = watch(on, [agent({})])

  await report($, seen)

  expect(seen.runs).toEqual([])
})

test('a failing afplay does not break the report', { options: { sound: 'Ping', notify: 'all' } }, async ($, on) => {
  const seen = watch(on, [agent({})], true)

  const out = await report($, seen)

  expect(out.text).toBe('x')
  expect(seen.toasts).toEqual(['✓ Review totals.js'])
})

test('the last report of a batch raises only All subagents finished', { options: { notify: 'all' } }, async ($, on) => {
  const seen = watch(on, [agent({ status: 'running' }), agent({ id: 'a2' })])
  await start($, 2)

  await report($, seen)

  expect(seen.notices).toEqual(['All subagents finished'])
})

test('All subagents finished is per batch: a later lone agent raises nothing', { options: { notify: 'failed' } }, async ($, on) => {
  const agents = [agent({ status: 'running' }), agent({ id: 'a2', status: 'running' })]
  const seen = watch(on, agents)
  await start($, 2)

  // a2 reports while a1 still runs: nothing yet
  agents[1] = agent({ id: 'a2' })
  await report($, seen, 'completed', 'a2')
  expect(seen.notices).toEqual([])
  // a1 is the last of the batch
  agents[0] = agent({})
  await report($, seen)
  expect(seen.notices).toEqual(['All subagents finished'])

  // a lone third agent starts and finishes
  await start($, 1)
  agents.push(agent({ id: 'a3' }))
  await report($, seen, 'completed', 'a3')

  expect(seen.notices).toEqual(['All subagents finished'])
})
