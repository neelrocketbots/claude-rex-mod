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

const fake = (on: any, env: Record<string, string>, mode: { fail?: boolean; throws?: boolean; print?: string; prints?: string[] } = {}) => {
  const runs: string[][] = []
  const limits: unknown[] = []
  on('env.get', (_: unknown, e: any) => ({ value: env[e.name] }))
  on('process.run', (_: unknown, e: any) => {
    runs.push([...e.argv])
    limits.push(e.init?.timeoutMs)
    if (mode.throws) throw new Error('osascript gone')
    if (mode.fail) return { value: { exitCode: 1, stdout: '', stderr: 'not allowed' } }

    return { value: { exitCode: 0, stdout: mode.prints ? (mode.prints.shift() ?? '') : (mode.print ?? ''), stderr: '' } }
  })

  return Object.assign(runs, { limits })
}
const IN = { TERM_PROGRAM: 'iTerm.app', ITERM_SESSION_ID: 'w0t0p0:GUID-1' }
const argv = ['tail', '-n', '+1', '-F', '/h/a1.log']
const split = (place: unknown, label = 'agent:x', args = argv) => ({ do: 'split', place, label, argv: args })

test('place: the first pane goes below the session, later ones right of the last opened', { plugins: [base] }, async ($, on) => {
  const runs = fake(on, IN)

  expect(await host($, { do: 'place', open: [] })).toEqual({ place: { anchor: 'GUID-1', split: 'below' } })
  expect(await host($, { do: 'place', open: ['G2', 'G3'] })).toEqual({ place: { anchor: 'G3', split: 'right' } })
  expect(runs).toEqual([])
})

test('split right: splits the session vertically with the command and answers the new id', { plugins: [base] }, async ($, on) => {
  const runs = fake(on, IN, { print: 'GUID-2\n' })

  expect(await host($, split({ anchor: 'GUID-1', split: 'right' }))).toEqual({ pane: 'GUID-2' })
  expect(runs).toHaveLength(1)
  expect(runs[0].slice(0, 2)).toEqual(['/usr/bin/osascript', '-e'])
  const script = runs[0][2]
  expect(script).toContain('unique id of target is "GUID-1"')
  expect(script).toContain('split vertically with default profile command "\'tail\' \'-n\' \'+1\' \'-F\' \'/h/a1.log\'"')
  expect(script).toContain('set name of made to "agent:x"')
  expect(script).toContain('return unique id of made')
})

test('split below: splits horizontally', { plugins: [base] }, async ($, on) => {
  const runs = fake(on, IN, { print: 'GUID-2\n' })

  await host($, split({ anchor: 'GUID-1', split: 'below' }))
  expect(runs[0][2]).toContain('split horizontally with default profile command')
})

test('split: quotes and backslashes in the command and the title are escaped for sh and AppleScript', { plugins: [base] }, async ($, on) => {
  const runs = fake(on, IN, { print: 'GUID-2' })

  await host($, split({ anchor: 'GUID-1', split: 'right' }, 'agent:say "hi" \\ it\'s', ['tail', '-F', "/h/it's \\ \"a\".log"]))
  const script = runs[0][2]
  // sh turns it's into 'it'\\''s; AppleScript doubles each backslash and escapes each double quote
  expect(script).toContain(String.raw`set name of made to "agent:say \"hi\" \\ it's"`)
  expect(script).toContain(String.raw`"'tail' '-F' '/h/it'\\''s \\ \"a\".log'"`)
})

test('close: closes the session whose id is the pane', { plugins: [base] }, async ($, on) => {
  const runs = fake(on, IN)

  expect(await host($, { do: 'close', pane: 'GUID-2' })).toEqual({})
  expect(runs[0][0]).toBe('/usr/bin/osascript')
  expect(runs[0][2]).toContain('unique id of target is "GUID-2"')
  expect(runs[0][2]).toContain('close target')
})

test('inside tmux inside iTerm2, this unit passes down and runs nothing', { plugins: [base] }, async ($, on) => {
  const runs = fake(on, { ...IN, TMUX: '/tmp/t,1,0' })

  expect(await host($, { do: 'place', open: [] })).toEqual({})
  expect(await host($, split({ anchor: 'GUID-1', split: 'right' }))).toEqual({})
  expect(runs).toEqual([])
})

test('without iTerm2 (another terminal program) the action is passed down and nothing is run', { plugins: [base] }, async ($, on) => {
  const runs = fake(on, { TERM_PROGRAM: 'Apple_Terminal', ITERM_SESSION_ID: 'w0t0p0:GUID-1' })

  expect(await host($, { do: 'place', open: [] })).toEqual({})
  expect(await host($, { do: 'close', pane: 'x' })).toEqual({})
  expect(runs).toEqual([])
})

test('host failure: osascript fails or throws and the actions answer nothing', { plugins: [base] }, async ($, on) => {
  fake(on, IN, { fail: true, print: 'GUID-2' })
  expect(await host($, split({ anchor: 'GUID-1', split: 'right' }))).toEqual({})
})

test('host failure: a throwing osascript is swallowed', { plugins: [base] }, async ($, on) => {
  fake(on, IN, { throws: true })
  expect(await host($, split({ anchor: 'GUID-1', split: 'right' }))).toEqual({})
  expect(await host($, { do: 'close', pane: 'GUID-2' })).toEqual({})
})

test('a split whose anchor session is gone is tried once more on the own pane of the session', { plugins: [base] }, async ($, on) => {
  const runs = fake(on, IN, { prints: ['', 'GUID-3\n'] })

  expect(await host($, split({ anchor: 'GUID-9', split: 'right' }))).toEqual({ pane: 'GUID-3' })
  expect(runs).toHaveLength(2)
  expect(runs[0][2]).toContain('unique id of target is "GUID-9"')
  expect(runs[1][2]).toContain('unique id of target is "GUID-1"')
  expect(runs[1][2]).toContain('split vertically')
})

test('a split that answers nothing on the own pane of the session is not tried again', { plugins: [base] }, async ($, on) => {
  const runs = fake(on, IN, { print: '' })

  expect(await host($, split({ anchor: 'GUID-1', split: 'right' }))).toEqual({})
  expect(runs).toHaveLength(1)
})

test('every osascript call has a time limit', { plugins: [base] }, async ($, on) => {
  const runs = fake(on, IN, { print: 'GUID-2' })

  await host($, split({ anchor: 'GUID-1', split: 'right' }))
  await host($, { do: 'close', pane: 'GUID-2' })

  expect(runs.limits).toEqual([3000, 3000])
})
