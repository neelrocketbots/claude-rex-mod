import { expect, mock, test } from 'claude-code/testing'

// The noun's methods are not on a test's `$`: an inline plugin calls them for the test,
// by the command it is run as, and hands the answer back as the command's text.
const caller = {
  name: 'caller',
  register: (on: any) => {
    on('command.run', async ($: any, e: any) => {
      const input = JSON.parse(e.args || '{}')
      const out =
        e.command === 'append' ? await $.panes.append(input)
        : e.command === 'close' ? await $.panes.close(input)
        : e.command === 'host' ? await $.panes.host(input)
        : e.command === 'track' ? await $.panes.track(input)
        : e.command === 'command' ? await $.panes.command(input)
        : await $.panes.list()

      return { text: JSON.stringify(out ?? null) }
    })
  },
}
const call = async ($: any, command: string, input: unknown = {}) =>
  JSON.parse((await $.command.run({ command, args: JSON.stringify(input) })).text)

type Fake = { runs: string[][]; logs: Map<string, string>; limits: Array<number | undefined>; down: boolean }

// A stand-in for Rex: it keeps the window's layout and answers the commands the unit runs.
// `broken` is a Rex that is not running: every command exits 1 and prints nothing.
// `gone` is a pane the person closed by hand: closing it exits 1.
const host = (
  on: any,
  rexBlock: string | undefined,
  size = { columns: 200, rows: 50, cell_width_px: 8, cell_height_px: 16 },
  mode: { broken?: boolean; gone?: boolean; off?: boolean; noHome?: boolean; throws?: boolean | 'append' } = {},
): Fake => {
  const fake: Fake = { runs: [], logs: new Map(), limits: [], down: false }
  let made = 0
  let layout: any = { rect: [0, 0, 1, 1], block_id: 'block:me' }
  const split = (node: any, block: string, dir: string, fresh: string): any => {
    if (node.block_id === block) {
      const [x, y, w, h] = node.rect
      const before = { rect: dir === 'right' ? [x, y, w / 2, h] : [x, y, w, h / 2], block_id: block }
      const after = { rect: dir === 'right' ? [x + w / 2, y, w / 2, h] : [x, y + h / 2, w, h / 2], block_id: fresh }

      return { rect: node.rect, split: { before, after } }
    }
    if (!node.split) return node

    return { rect: node.rect, split: { before: split(node.split.before, block, dir, fresh), after: split(node.split.after, block, dir, fresh) } }
  }
  const find = (node: any, block: string): any =>
    node.block_id === block ? node.rect : node.split ? find(node.split.before, block) ?? find(node.split.after, block) : undefined
  on('env.get', (_: unknown, e: any) => ({
    value: e.name === 'REX_BLOCK' ? rexBlock : e.name === 'HOME' ? (mode.noHome ? '' : '/home/u') : e.name === 'SUBAGENT_PANES' && mode.off ? 'off' : undefined,
  }))
  on('session.id', () => ({ value: 's1' }))
  on('session.end', () => ({ sessionId: 's1' }))
  on('fs.write', (_: unknown, e: any) => {
    fake.logs.set(e.path, e.text)

    return { value: undefined }
  })
  on('process.run', (_: unknown, e: any) => {
    const argv: string[] = [...e.argv]
    fake.runs.push(argv)
    fake.limits.push(e.init?.timeoutMs)
    if (fake.down) throw new Error('host down')
    if (mode.throws === true || (mode.throws === 'append' && argv[0] === '/bin/sh')) throw new Error('host down')
    if (argv[0] === '/bin/rm') fake.logs.delete(argv[2] as string)
    if (argv[0] === '/bin/sh') {
      const path = String(argv.at(-1))
      fake.logs.set(path, (fake.logs.get(path) ?? '') + (e.init?.stdin ?? ''))
    }
    if (argv[0] !== 'rex') return { value: { exitCode: 0, stdout: '', stderr: '' } }
    if (mode.broken || (mode.gone && argv[2] === 'close')) return { value: { exitCode: 1, stdout: '', stderr: 'no such block' } }
    let out: unknown = null
    // the session's own pane shrinks as the window is split
    if (argv[1] === 'block' && argv[2] === 'call') {
      const [, , w, h] = find(layout, 'block:me') as [number, number, number, number]
      out = { ...size, columns: size.columns * w, rows: size.rows * h }
    }
    if (argv[1] === 'block' && argv[2] === 'ls') out = { blocks: [{ block_id: 'block:me', window_id: 'window:w' }] }
    if (argv[1] === 'window') out = { layers: [{ layout }] }
    if (argv[1] === 'split') {
      const fresh = 'block:n' + ++made
      layout = split(layout, String(argv[3]), String(argv[4]).replace('--split=', ''), fresh)
      out = { block_ids: [fresh] }
    }

    return { value: { exitCode: 0, stdout: JSON.stringify(out), stderr: '' } }
  })
  let agents = 0
  on('agent.spawn', () => ({ model: 'claude-haiku-5-5', agentId: 'a' + ++agents }))
  on('tool.call', () => ({ result: {} }))
  on('agent.report', (_: unknown, e: any) => ({ text: e.text }))

  return fake
}

const splits = (runs: string[][]) =>
  runs.filter(argv => argv[0] === 'rex' && argv[1] === 'split').map(argv => argv[3] + ' ' + argv[4])
const spawn = ($: any, description: string) => $.agent.spawn({ prompt: 'x', description } as never)
const LOG = '/home/u/.cache/claude-subagent-panes/s1/a1.log'

test('in Rex, a subagent gets a pane beside the session and its calls are logged there', { plugins: [caller] }, async ($, on) => {
  const clock = mock.clock(on)
  const { runs, logs } = host(on, 'block:me')

  await spawn($, 'Review totals.js')
  await $.tool.call({ tool: 'Bash', command: 'node --test', agentId: 'a1' })
  await clock.advance(0)

  const split = runs.find(argv => argv[0] === 'rex' && argv[1] === 'split')
  expect(split?.join(' ')).toContain('-b block:me --split=right')
  expect(split?.join(' ')).toContain('--label agent:Review totals.js --focus=false')
  expect(split?.join(' ')).toContain('tail -n +1 -F ' + LOG)
  expect(split?.join(' ')).not.toContain('--ratio')
  expect(logs.get(LOG)).toBe('Review totals.js\nhaiku-5-5\n\n→ Bash node --test\n')
  expect(await call($, 'list')).toEqual([{ agentId: 'a1', pane: 'block:n1', log: LOG, title: 'Review totals.js' }])
})

test('a wide window tiles: the first pane beside the session, the next ones split the largest agent pane along its longer side', async ($, on) => {
  const { runs } = host(on, 'block:me')

  for (const name of ['one', 'two', 'three']) await spawn($, name)

  // 200x50 cells of 8x16: the session splits right; the 100x50 agent pane is as wide as tall, so right again; then the larger half
  expect(splits(runs)).toEqual(['block:me --split=right', 'block:n1 --split=right', 'block:n1 --split=below'])
})

test('a tall window stacks: panes go below, never side by side', async ($, on) => {
  const { runs } = host(on, 'block:me', { columns: 100, rows: 128, cell_width_px: 14, cell_height_px: 28 })

  for (const name of ['one', 'two']) await spawn($, name)

  expect(splits(runs)).toEqual(['block:me --split=below', 'block:n1 --split=below'])
})

test('a pane too small to split is left alone and no pane is opened', { plugins: [caller] }, async ($, on) => {
  const { runs } = host(on, 'block:me', { columns: 60, rows: 12, cell_width_px: 8, cell_height_px: 16 })

  await spawn($, 'one')

  expect(splits(runs)).toEqual([])
  expect(await call($, 'list')).toEqual([])
})

test('outside Rex, nothing is run on the host', async ($, on) => {
  const { runs } = host(on, undefined)

  await spawn($, 'Review totals.js')
  await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'a1' })

  expect(runs.length).toBe(0)
})

test('SUBAGENT_PANES=off opens no pane even in Rex', async ($, on) => {
  const { runs } = host(on, 'block:me', undefined, { off: true })

  await spawn($, 'one')

  expect(runs.length).toBe(0)
})

test('three spawns tile: spawned together, each gets its own pane placed after the last split', { plugins: [caller] }, async ($, on) => {
  const { runs } = host(on, 'block:me')

  const started = await Promise.all(['one', 'two', 'three'].map(name => spawn($, name)))

  expect(started.map((s: any) => s.agentId).sort()).toEqual(['a1', 'a2', 'a3'])
  expect(splits(runs)).toEqual(['block:me --split=right', 'block:n1 --split=right', 'block:n1 --split=below'])
  const panes = (await call($, 'list')).map((p: any) => p.pane)
  expect(new Set(panes).size).toBe(3)
})

test('host failure: Rex answers nothing, the spawn still resolves and no pane is recorded', { plugins: [caller] }, async ($, on) => {
  host(on, 'block:me', undefined, { broken: true })

  const started = await spawn($, 'one')

  expect(started.agentId).toBe('a1')
  expect(await call($, 'list')).toEqual([])
})

test('pane already gone: a later append and the close are harmless, and the log is removed', { plugins: [caller] }, async ($, on) => {
  const clock = mock.clock(on)
  const { logs } = host(on, 'block:me', undefined, { gone: true })

  await spawn($, 'one')
  expect(logs.has(LOG)).toBe(true)
  await $.agent.report({ agentId: 'a1', subagentType: 'general-purpose', status: 'completed', text: 'x' } as never)
  await clock.advance(20000)
  await call($, 'append', { agentId: 'a1', text: 'late' })
  await call($, 'close', { agentId: 'a1', status: 'stopped' })

  expect(logs.has(LOG)).toBe(false)
  expect(await call($, 'list')).toEqual([])
})

test('a pane closes 20 s after the report, with its log', { plugins: [caller] }, async ($, on) => {
  const clock = mock.clock(on)
  const { runs, logs } = host(on, 'block:me')

  await spawn($, 'one')
  await $.agent.report({ agentId: 'a1', subagentType: 'general-purpose', status: 'completed', text: 'All good.' } as never)
  await clock.advance(0)

  expect(logs.get(LOG)).toBe('one\nhaiku-5-5\n\n\n✓ completed\n\nAll good.\n')
  expect(runs.some(argv => argv.join(' ') === 'rex block close block:n1')).toBe(false)
  await clock.advance(19000)
  expect(runs.some(argv => argv.join(' ') === 'rex block close block:n1')).toBe(false)
  await clock.advance(1000)

  expect(runs.some(argv => argv.join(' ') === 'rex block close block:n1')).toBe(true)
  expect(logs.has(LOG)).toBe(false)
  expect(await call($, 'list')).toEqual([])
})

test('a failed agent is marked failed in its pane', async ($, on) => {
  const clock = mock.clock(on)
  const { logs } = host(on, 'block:me')

  await spawn($, 'one')
  await $.agent.report({ agentId: 'a1', subagentType: 'general-purpose', status: 'failed', text: 'Out of turns.' } as never)
  await clock.advance(0)

  expect(logs.get(LOG)).toContain('✗ failed\n\nOut of turns.')
})

test('a terminal unit answers host by hooking it, and the split and close go through that hook', { plugins: [caller, {
  name: 'other-terminal',
  register: (on: any) => {
    on('panes.host', async ($: any, e: any, next: any) => {
      if ((await $.env.get('REX_BLOCK')) !== undefined) return next(e)
      if (e.do === 'place') return { value: { place: { anchor: 'w1', split: 'below' } } }
      if (e.do === 'split') return { value: { pane: 'w1.9' } }
      await $.process.run(['other-term', 'kill', e.pane])

      return { value: {} }
    })
  },
}] }, async ($, on) => {
  const clock = mock.clock(on)
  const { runs } = host(on, undefined)

  await spawn($, 'one')
  expect(await call($, 'list')).toEqual([{ agentId: 'a1', pane: 'w1.9', log: LOG, title: 'one' }])
  await $.agent.report({ agentId: 'a1', subagentType: 'general-purpose', status: 'completed', text: 'x' } as never)
  await clock.advance(20000)

  expect(runs.some(argv => argv.join(' ') === 'other-term kill w1.9')).toBe(true)
  expect(runs.some(argv => argv[0] === 'rex')).toBe(false)
})

test("another unit's hook on panes.close that answers undefined keeps the pane", { plugins: [caller, {
  name: 'keeper',
  register: (on: any) => {
    on('panes.close', () => ({ value: undefined }))
  },
}] }, async ($, on) => {
  const clock = mock.clock(on)
  const { runs, logs } = host(on, 'block:me')

  await spawn($, 'one')
  await $.agent.report({ agentId: 'a1', subagentType: 'general-purpose', status: 'completed', text: 'x' } as never)
  await clock.advance(20000)

  expect(runs.some(argv => argv.slice(0, 3).join(' ') === 'rex block close')).toBe(false)
  expect(logs.has(LOG)).toBe(true)
  expect((await call($, 'list')).length).toBe(1)
})

test('a pane that is not wide, whose half width fits and half height does not, splits right', async ($, on) => {
  const { runs } = host(on, 'block:me', { columns: 90, rows: 19, cell_width_px: 8, cell_height_px: 40 })

  await spawn($, 'one')

  expect(splits(runs)).toEqual(['block:me --split=right'])
})

test('with HOME unset or empty, no pane is opened', async ($, on) => {
  const { runs } = host(on, 'block:me', undefined, { noHome: true })

  await spawn($, 'one')

  expect(splits(runs)).toEqual([])
})

const EXPECTED = JSON.stringify({
  started: { model: 'claude-haiku-5-5', agentId: 'a1' },
  called: { result: {} },
  report: { text: 'done' },
})
const observed = async ($: any, clock: any) => {
  const started = await spawn($, 'one')
  const called = await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'a1' })
  const report = await $.agent.report({ agentId: 'a1', subagentType: 'general-purpose', status: 'completed', text: 'done' } as never)
  await clock.advance(20000)

  return JSON.stringify({ started, called, report })
}

test('a failing append leaves the observed answers intact and the pane is still closed', async ($, on) => {
  const clock = mock.clock(on)
  const { runs } = host(on, 'block:me', undefined, { throws: 'append' })

  const answers = await observed($, clock)

  expect(answers).toBe(EXPECTED)
  expect(runs.some(argv => argv.join(' ') === 'rex block close block:n1')).toBe(true)
})

test('a failing open leaves the spawn answer intact', async ($, on) => {
  const clock = mock.clock(on)
  host(on, 'block:me', undefined, { throws: true })

  expect(await observed($, clock)).toBe(EXPECTED)
})

test('with no failure the observed answers are the ones the failing tests compare with', async ($, on) => {
  const clock = mock.clock(on)
  host(on, 'block:me')

  expect(await observed($, clock)).toBe(EXPECTED)
})

test('a session that ends before the timer closes its panes and removes their logs', { plugins: [caller] }, async ($, on) => {
  mock.clock(on)
  const { runs, logs } = host(on, 'block:me')

  await spawn($, 'one')
  await $.session.end({ reason: 'exit' } as never)

  expect(runs.some(argv => argv.join(' ') === 'rex block close block:n1')).toBe(true)
  expect(logs.has(LOG)).toBe(false)
  expect(await call($, 'list')).toEqual([])
})

test('a session that ends leaves a pane another unit keeps', { plugins: [caller, {
  name: 'keeper',
  register: (on: any) => {
    on('panes.close', () => ({ value: undefined }))
  },
}] }, async ($, on) => {
  mock.clock(on)
  const { runs, logs } = host(on, 'block:me')

  await spawn($, 'one')
  await $.session.end({ reason: 'exit' } as never)

  expect(runs.some(argv => argv.slice(0, 3).join(' ') === 'rex block close')).toBe(false)
  expect(logs.has(LOG)).toBe(true)
})

test('a failing host at the end does not fail the session end', { plugins: [caller] }, async ($, on) => {
  mock.clock(on)
  const fake = host(on, 'block:me')

  await spawn($, 'one')
  fake.down = true

  await $.session.end({ reason: 'exit' } as never)
})

test('the log folder is private and every host call a spawn waits on has a time limit', { plugins: [caller] }, async ($, on) => {
  mock.clock(on)
  const { limits, runs } = host(on, 'block:me')

  await spawn($, 'one')

  expect(runs.some(argv => argv.join(' ') === '/bin/mkdir -p -m 700 /home/u/.cache/claude-subagent-panes/s1')).toBe(true)
  expect(limits.length).toBeGreaterThan(3)
  expect(limits.every(ms => ms === 3000)).toBe(true)
})

test('the pane command is a plain tail of the log, and the split runs what another unit makes of it', { plugins: [caller, {
  name: 'wrapper',
  register: (on: any) => {
    on('panes.command', async (_: any, e: any, next: any) => {
      const plain = await next(e)

      return { value: ['wrapped', ...plain.value] }
    })
  },
}] }, async ($, on) => {
  const { runs } = host(on, 'block:me')

  expect(await call($, 'command', { agentId: 'a1', log: 'x.log' })).toEqual(['wrapped', 'tail', '-n', '+1', '-F', 'x.log'])
  await spawn($, 'one')

  expect(runs.find(argv => argv[1] === 'split')?.join(' ')).toContain('-- wrapped tail -n +1 -F ' + LOG)
})

// Another unit that keeps what failed or stopped, as pane-keep does by default.
const keepsFailed = {
  name: 'keeps-failed',
  register: (on: any) => {
    on('panes.close', (_: any, e: any, next: any) => (e.status === 'failed' || e.status === 'stopped' ? { value: undefined } : next(e)))
  },
}

test('a session ending after a completed report closes the pane as completed, so a keeper lets it go', { plugins: [caller, keepsFailed] }, async ($, on) => {
  mock.clock(on)
  const { runs, logs } = host(on, 'block:me')

  await spawn($, 'one')
  await $.agent.report({ agentId: 'a1', subagentType: 'general-purpose', status: 'completed', text: 'x' } as never)
  await $.session.end({ reason: 'exit' } as never)

  expect(runs.some(argv => argv.join(' ') === 'rex block close block:n1')).toBe(true)
  expect(logs.has(LOG)).toBe(false)
})

test('a session ending after a failed report closes the pane as failed, so a keeper keeps it', { plugins: [caller, keepsFailed] }, async ($, on) => {
  mock.clock(on)
  const { runs } = host(on, 'block:me')

  await spawn($, 'one')
  await $.agent.report({ agentId: 'a1', subagentType: 'general-purpose', status: 'failed', text: 'x' } as never)
  await $.session.end({ reason: 'exit' } as never)

  expect(runs.some(argv => argv.slice(0, 3).join(' ') === 'rex block close')).toBe(false)
})

test('an agent that never reported is closed as stopped at the end', { plugins: [caller, keepsFailed] }, async ($, on) => {
  mock.clock(on)
  const { runs } = host(on, 'block:me')

  await spawn($, 'one')
  await $.session.end({ reason: 'exit' } as never)

  // the keeper keeps stopped panes: it saw status stopped
  expect(runs.some(argv => argv.slice(0, 3).join(' ') === 'rex block close')).toBe(false)
})

test('a status is forgotten when its pane closes: a new pane under the same id that never reports is stopped at the end', { plugins: [caller, keepsFailed] }, async ($, on) => {
  const clock = mock.clock(on)
  const { runs } = host(on, 'block:me')

  await spawn($, 'one')
  await $.agent.report({ agentId: 'a1', subagentType: 'general-purpose', status: 'completed', text: 'x' } as never)
  await clock.advance(20000)
  expect(runs.filter(argv => argv.join(' ') === 'rex block close block:n1').length).toBe(1)
  // the same agent id gets a new pane, which never reports
  await call($, 'track', { agentId: 'a1', pane: 'block:n9', log: LOG, title: 'again' })
  await $.session.end({ reason: 'exit' } as never)

  // closed as stopped, which the keeper keeps: it was not closed as completed
  expect(runs.some(argv => argv.join(' ') === 'rex block close block:n9')).toBe(false)
})
