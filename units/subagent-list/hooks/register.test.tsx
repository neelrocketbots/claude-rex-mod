import type { AgentInfo } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

const PANE = {
  plugin: 'subagent-list',
  component: 'Pane',
  requestId: 'subagents',
  props: {
    title: 'Subagents',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 20 },
    view: {},
  },
} as const

const agent = (over: Partial<AgentInfo>): AgentInfo => ({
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
  ...over,
} as AgentInfo)

test('an empty session says so', async ($, on) => {
  on('agent.list', () => ({ value: [] }))
  on('clock.now', () => ({ value: 5000 }))

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  expect((await ui.find({ type: 'Text', text: /No subagents/ }))?.text).toBe('No subagents yet.')
  await ui.unmount()
})

test('a running subagent shows its task, model, time, tokens and latest call', async ($, on) => {
  on('agent.list', () => ({ value: [agent({})] }))
  on('clock.now', () => ({ value: 66000 }))
  on('tool.call', () => ({ result: {} }))

  await $.tool.call({ tool: 'Bash', command: 'node --test', agentId: 'a1' })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  expect(await ui.find({ type: 'Text', text: /Review totals\.js/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /running · haiku-5-5 · 1m 5s · 30\.9k tok/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /→ Bash node --test/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /1 running · 0 finished/ })).toBeTruthy()
  await ui.unmount()
})

test('a main-loop tool call is not logged, and a finished agent hides its calls', async ($, on) => {
  on('agent.list', () => ({ value: [agent({ status: 'completed', taskStatus: 'completed' })] }))
  on('clock.now', () => ({ value: 66000 }))
  on('tool.call', () => ({ result: {} }))

  await $.tool.call({ tool: 'Bash', command: 'ls' })
  await $.tool.call({ tool: 'Bash', command: 'pwd', agentId: 'a1' })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  expect(await ui.find({ type: 'Text', text: /→/ })).toBeFalsy()
  expect(await ui.find({ type: 'Text', text: /completed · haiku-5-5 · 30\.9k tok/ })).toBeTruthy()
  await ui.unmount()
})

test('nothing is run on the host', async ($, on) => {
  const runs: unknown[] = []
  on('process.run', (_: unknown, e: unknown) => {
    runs.push(e)

    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('agent.spawn', () => ({ model: 'claude-haiku-5-5', agentId: 'a1' }))
  on('tool.call', () => ({ result: {} }))

  await $.agent.spawn({ prompt: 'x', description: 'Review totals.js' } as never)
  await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'a1' })

  expect(runs.length).toBe(0)
})

test('a pane that fails to open does not fail the session start', async ($, on) => {
  on('command.register', () => ({ value: { command: 'subagents' } }))
  on('ui.open', () => {
    throw new Error('no room')
  })
  on('session.start', () => ({ cwd: '/' }))

  expect(await $.session.start({ cwd: '/' } as never)).toEqual({ cwd: '/' })
})

test('a redraw tick that fails leaks nothing, and a later tick still runs', async ($, on) => {
  const clock = mock.clock(on)
  let fail = true
  const asked: number[] = []
  on('command.register', () => ({ value: { command: 'subagents' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', () => ({ cwd: '/' }))
  on('ui.status', () => ({ value: undefined }))
  on('agent.list', () => {
    asked.push(1)
    if (fail) throw new Error('list down')

    return { value: [] }
  })

  await $.session.start({ cwd: '/' } as never)
  await clock.advance(2000)
  fail = false
  await clock.advance(2000)

  expect(asked.length).toBe(2)
})

test('tool.call answers with the answer of the engine', async ($, on) => {
  on('tool.call', () => ({ result: { ok: true } }))

  expect(await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'a1' })).toEqual({ result: { ok: true } })
})
