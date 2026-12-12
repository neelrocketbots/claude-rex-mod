import { expect, mock, test } from 'claude-code/testing'

// A stand-in for subagent-panes, self-contained as an inline plugin must be: its noun holds
// the panes the 'seed' command gives it, and what a method does is a process the test
// watches ('host' and 'append' name it, the log is removed with /bin/rm). The 'host' and
// 'finish' commands call the noun the way subagent-panes' own hooks do.
const fakePanes = {
  name: 'fake-panes',
  register: (on: any) => {
    const held = new Map<string, any>()
    on('engine.create', async (_: any, e: any, next: any) => {
      const beneath = await next(e)

      return {
        ...beneath,
        panes: {
          host: async (action: unknown) => {
            await beneath.process.run(['host', JSON.stringify(action)])

            return {}
          },
          command: async (input: { log: string }) => ['tail', '-n', '+1', '-F', input.log],
          track: async () => undefined,
          append: async (input: unknown) => {
            await beneath.process.run(['append', JSON.stringify(input)])
          },
          close: async (input: { agentId: string }) => {
            const gone = held.get(input.agentId)
            if (!gone) return undefined
            held.delete(input.agentId)
            await beneath.process.run(['/bin/rm', '-f', gone.log])

            return gone
          },
          list: async () => [...held.values()],
        },
      }
    })
    on('command.run', { command: 'seed' }, async (_: any, e: any) => {
      const p = JSON.parse(e.args)
      held.set(p.agentId, p)

      return { text: 'ok' }
    })
    on('command.run', { command: 'command' }, async ($: any, e: any) => ({ text: JSON.stringify(await $.panes.command(JSON.parse(e.args))) }))
    on('command.run', { command: 'close' }, async ($: any, e: any) => {
      await $.panes.close(JSON.parse(e.args))

      return { text: 'ok' }
    })
  },
}

const LOG = '/home/u/.cache/claude-subagent-panes/s1/a1.log'
const INBOX = '/home/u/.cache/claude-subagent-panes/s1/a1.in'
const pane = { agentId: 'a1', pane: 'block:a1', log: LOG, title: 'Review totals.js' }

// The world beneath: the inbox file is whatever the test says, session.send is recorded,
// and the processes the noun runs are kept in order.
const world = (on: any, delivered: unknown = { isDelivered: true }) => {
  const seen = { sent: [] as unknown[], appended: [] as string[], hosted: [] as any[], removed: [] as string[], reads: 0, inbox: undefined as string | undefined }
  const clock = mock.clock(on)
  on('command.register', () => ({ value: undefined }))
  on('session.start', () => ({ cwd: '/home/u' }))
  on('agent.report', (_: unknown, e: any) => ({ text: e.text }))
  on('fs.exists', (_: unknown, e: any) => ({ value: e.path === INBOX && seen.inbox !== undefined }))
  on('fs.read', (_: unknown, e: any) => {
    seen.reads++
    if (e.path !== INBOX || seen.inbox === undefined) throw new Error('ENOENT')

    return { value: seen.inbox }
  })
  on('session.send', (_: unknown, e: any) => {
    seen.sent.push({ to: e.to, text: e.text })

    return delivered
  })
  on('process.run', (_: unknown, e: any) => {
    if (e.argv[0] === 'append') seen.appended.push(JSON.parse(e.argv[1]).text)
    if (e.argv[0] === 'host') seen.hosted.push(JSON.parse(e.argv[1]))
    if (e.argv[0] === '/bin/rm') seen.removed.push(e.argv[2])

    return { value: { exitCode: 0, stdout: '', stderr: '' } }
  })

  return { seen, clock }
}
const seed = ($: any) => $.command.run({ command: 'seed', args: JSON.stringify(pane) })
// A pane made while the module is loaded: the spawn asks panes.command for what it runs.
const start = async ($: any) => {
  await $.session.start({ cwd: '/home/u' })
  await seed($)
  await $.command.run({ command: 'command', args: JSON.stringify({ agentId: 'a1', log: LOG }) })
}

test('a line typed in the pane is sent to that subagent', { plugins: [fakePanes] }, async ($, on) => {
  const { seen, clock } = world(on)
  await start($)

  seen.inbox = 'stop after this file\n'
  await clock.advance(1000)

  // The unit asks with { to: { agentId: 'a1' } }; a hook reads the engine's spelling of it, the id.
  expect(seen.sent).toEqual([{ to: 'a1', text: 'stop after this file' }])
  expect(seen.appended).toEqual(['you: stop after this file'])
})

test('a line is sent once, and a later one on the next poll', { plugins: [fakePanes] }, async ($, on) => {
  const { seen, clock } = world(on)
  await start($)

  seen.inbox = 'one\n'
  await clock.advance(1000)
  await clock.advance(1000)
  seen.inbox = 'one\ntwo\n'
  await clock.advance(1000)

  expect(seen.sent.map((s: any) => s.text)).toEqual(['one', 'two'])
})

test('an empty line sends nothing', { plugins: [fakePanes] }, async ($, on) => {
  const { seen, clock } = world(on)
  await start($)

  seen.inbox = '\n   \n'
  await clock.advance(1000)

  expect(seen.sent).toEqual([])
  expect(seen.appended).toEqual([])
})

test('a line typed after the subagent reported sends nothing and says so in the pane', { plugins: [fakePanes] }, async ($, on) => {
  const { seen, clock } = world(on)
  await start($)
  await $.agent.report({ agentId: 'a1', status: 'completed', text: 'done' } as never)

  seen.inbox = 'one more thing\n'
  await clock.advance(1000)

  expect(seen.sent).toEqual([])
  expect(seen.appended).toEqual(['not sent: this subagent has already reported'])
})

test('a message the engine does not deliver is reported in the pane', { plugins: [fakePanes] }, async ($, on) => {
  const { seen, clock } = world(on, { isDelivered: false, reason: 'no such agent' })
  await start($)

  seen.inbox = 'hello\n'
  await clock.advance(1000)

  expect(seen.appended).toEqual(['not sent: no such agent'])
})

test('a pane with no inbox yet is left alone, and nothing is read', { plugins: [fakePanes] }, async ($, on) => {
  const { seen, clock } = world(on)
  await start($)

  await clock.advance(3000)

  expect(seen.reads).toBe(0)
  expect(seen.sent).toEqual([])
  expect(seen.appended).toEqual([])
})

test('the pane runs a reader beside the tail, with the inbox next to the log', { plugins: [fakePanes] }, async ($, on) => {
  world(on)
  await $.session.start({ cwd: '/home/u' })

  const argv = JSON.parse((await $.command.run({ command: 'command', args: JSON.stringify({ agentId: 'a1', log: LOG }) })).text)

  expect(argv.slice(0, 2)).toEqual(['/bin/sh', '-c'])
  expect(argv.slice(3)).toEqual(['sh', LOG, INBOX])
  expect(argv[2]).toContain('tail -n +1 -F "$1"')
  expect(argv[2]).toContain('>> "$2"')
})

test('after a reload alone, lines typed before it are not sent again', { plugins: [fakePanes] }, async ($, on) => {
  const { seen, clock } = world(on)
  await $.session.start({ cwd: '/home/u' })
  await seed($)

  seen.inbox = 'old one\nold two\n'
  await clock.advance(1000)
  seen.inbox = 'old one\nold two\nnew\n'
  await clock.advance(1000)

  expect(seen.sent).toEqual([{ to: 'a1', text: 'new' }])
})

test('the inbox is deleted when the pane closes', { plugins: [fakePanes] }, async ($, on) => {
  const { seen } = world(on)
  await start($)

  await $.command.run({ command: 'close', args: JSON.stringify({ agentId: 'a1', status: 'completed' }) })

  expect(seen.removed).toEqual([LOG, INBOX])
})

// Another unit that keeps a pane the way pane-keep does: it answers the close with nothing,
// without next. Placed above pane-talk's hook and then below it.
const keeper = (tier: 'prepend' | 'append') => ({
  name: 'keeper-' + tier,
  tier,
  register: (on: any) => {
    on('panes.close', () => ({ value: undefined }))
  },
})

for (const tier of ['prepend', 'append'] as const) {
  test('a kept pane (' + tier + ' the keeper) keeps its state: nothing is re-sent, and a late line says so once', { plugins: [fakePanes, keeper(tier)] }, async ($, on) => {
    const { seen, clock } = world(on)
    await start($)
    seen.inbox = 'one\n'
    await clock.advance(1000)
    await $.agent.report({ agentId: 'a1', status: 'failed', text: 'broke' } as never)

    await $.command.run({ command: 'close', args: JSON.stringify({ agentId: 'a1', status: 'failed' }) })
    seen.inbox = 'one\ntwo\n'
    await clock.advance(1000)
    await clock.advance(1000)

    expect(seen.removed).toEqual([])
    expect(seen.sent).toEqual([{ to: 'a1', text: 'one' }])
    expect(seen.appended).toEqual(['you: one', 'not sent: this subagent has already reported'])
  })
}

test('a second session.start does not start a second poller', { plugins: [fakePanes] }, async ($, on) => {
  const { seen, clock } = world(on)
  await start($)
  await $.session.start({ cwd: '/home/u' })

  seen.inbox = 'one\n'
  await clock.advance(1000)

  expect(seen.sent).toEqual([{ to: 'a1', text: 'one' }])
})
