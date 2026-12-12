import { expect, test } from 'claude-code/testing'

// subagent-panes is not loaded in this test: a stand-in adds the noun, with a host that
// answers nothing, and calls it for the test by command. The unit's own hook sits above it.
const base = {
  name: 'base',
  register: (on: any) => {
    on('engine.create', async (_: any, e: any, next: any) => {
      const beneath = await next(e)

      return { ...beneath, panes: { host: async () => ({}) } }
    })
    on('command.run', async ($: any, e: any) => ({ text: JSON.stringify((await $.panes.host(JSON.parse(e.args))) ?? null) }))
  },
}
const host = async ($: any, action: unknown) => JSON.parse((await $.command.run({ command: 'host', args: JSON.stringify(action) })).text)

type Setup = { env?: Record<string, string>; panes?: string; fail?: boolean; print?: string; throws?: boolean }
const fake = (on: any, s: Setup = {}) => {
  const runs: string[][] = []
  const limits: unknown[] = []
  on('env.get', (_: unknown, e: any) => ({ value: s.env?.[e.name] }))
  on('process.run', (_: unknown, e: any) => {
    runs.push([...e.argv])
    limits.push(e.init?.timeoutMs)
    if (s.throws) throw new Error('tmux gone')
    if (s.fail) return { value: { exitCode: 1, stdout: '', stderr: 'no server' } }

    return { value: { exitCode: 0, stdout: e.argv[1] === 'list-panes' ? (s.panes ?? '') : (s.print ?? ''), stderr: '' } }
  })

  return Object.assign(runs, { limits })
}
const IN = { TMUX: '/tmp/tmux-1/default,1,0', TMUX_PANE: '%1' }
const place = { do: 'place', open: [] as string[] }

test('place: the first pane goes right of the session pane when it is wide', { plugins: [base] }, async ($, on) => {
  const runs = fake(on, { env: IN, panes: '%1 200 50\n' })

  expect(await host($, place)).toEqual({ place: { anchor: '%1', split: 'right' } })
  expect(runs[0]).toEqual(['tmux', 'list-panes', '-t', '%1', '-F', '#{pane_id} #{pane_width} #{pane_height}'])
})

test('place: a tall pane is split below, a cramped one is not split', { plugins: [base] }, async ($, on) => {
  fake(on, { env: IN, panes: '%1 100 60\n' })
  expect(await host($, place)).toEqual({ place: { anchor: '%1', split: 'below' } })
})

test('place: a pane too small on both sides answers nothing', { plugins: [base] }, async ($, on) => {
  fake(on, { env: IN, panes: '%1 60 12\n' })
  expect(await host($, place)).toEqual({})
})

test('place: not wide but too short to split below still splits right', { plugins: [base] }, async ($, on) => {
  fake(on, { env: IN, panes: '%1 90 19\n' })
  expect(await host($, place)).toEqual({ place: { anchor: '%1', split: 'right' } })
})

test('place: later panes go beside the largest open agent pane', { plugins: [base] }, async ($, on) => {
  fake(on, { env: IN, panes: '%1 100 50\n%2 80 50\n%3 80 48\n%9 300 90\n' })
  expect(await host($, { do: 'place', open: ['%2', '%3'] })).toEqual({ place: { anchor: '%2', split: 'below' } })
})

test('place: an open pane that is gone falls back to the session pane', { plugins: [base] }, async ($, on) => {
  fake(on, { env: IN, panes: '%1 200 50\n' })
  expect(await host($, { do: 'place', open: ['%7'] })).toEqual({ place: { anchor: '%1', split: 'right' } })
})

test('split: runs split-window detached and answers the printed id', { plugins: [base] }, async ($, on) => {
  const runs = fake(on, { env: IN, print: '%4\n' })
  const act = { do: 'split', place: { anchor: '%1', split: 'right' }, label: 'agent:x', argv: ['tail', '-n', '+1', '-F', '/h/a b/a1.log'] }

  expect(await host($, act)).toEqual({ pane: '%4' })
  expect(runs[0]).toEqual(['tmux', 'split-window', '-d', '-h', '-t', '%1', '-P', '-F', '#{pane_id}', 'tail', '-n', '+1', '-F', '/h/a b/a1.log'])
  await host($, { ...act, place: { anchor: '%2', split: 'below' } })
  expect(runs[1].slice(0, 6)).toEqual(['tmux', 'split-window', '-d', '-v', '-t', '%2'])
})

test('close: kills the pane', { plugins: [base] }, async ($, on) => {
  const runs = fake(on, { env: IN })

  expect(await host($, { do: 'close', pane: '%4' })).toEqual({})
  expect(runs).toEqual([['tmux', 'kill-pane', '-t', '%4']])
})

test('inside tmux inside Rex, tmux answers and rex is never run', { plugins: [base] }, async ($, on) => {
  const runs = fake(on, { env: { ...IN, REX_BLOCK: 'block:me' }, panes: '%1 200 50\n', print: '%4\n' })

  expect(await host($, place)).toEqual({ place: { anchor: '%1', split: 'right' } })
  expect(await host($, { do: 'split', place: { anchor: '%1', split: 'right' }, label: 'l', argv: ['tail'] })).toEqual({ pane: '%4' })
  expect(runs.some(argv => argv[0] === 'rex')).toBe(false)
})

test('without TMUX the action is passed down and nothing is run', { plugins: [base] }, async ($, on) => {
  const runs = fake(on, { env: {} })

  expect(await host($, place)).toEqual({})
  expect(await host($, { do: 'close', pane: '%4' })).toEqual({})
  expect(runs).toEqual([])
})

test('host failure: tmux fails or throws and every action answers nothing', { plugins: [base] }, async ($, on) => {
  fake(on, { env: IN, fail: true })
  expect(await host($, place)).toEqual({})
  expect(await host($, { do: 'split', place: { anchor: '%1', split: 'right' }, label: 'l', argv: ['tail'] })).toEqual({})
})

test('host failure: a throwing tmux is swallowed', { plugins: [base] }, async ($, on) => {
  fake(on, { env: IN, throws: true })
  expect(await host($, place)).toEqual({})
  expect(await host($, { do: 'close', pane: '%4' })).toEqual({})
})

test('every tmux call has a time limit', { plugins: [base] }, async ($, on) => {
  const runs = fake(on, { env: IN, panes: '%1 200 50\n', print: '%2\n' })

  await host($, place)
  await host($, { do: 'split', place: { anchor: '%1', split: 'right' }, label: 'l', argv: ['tail'] })
  await host($, { do: 'close', pane: '%2' })

  expect(runs.limits).toEqual([3000, 3000, 3000])
})
