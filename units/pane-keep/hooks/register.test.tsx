import { expect, mock, test } from 'claude-code/testing'

// A stand-in for subagent-panes, self-contained as an inline plugin must be: its noun holds
// the panes the 'seed' command gives it, deletes a closed pane's log as the real one does
// (by a process the test watches) and runs host actions as a process named 'host'. The
// 'finish' command does what subagent-panes' timer does after a report: close, then close
// the pane on the host.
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
          track: async () => undefined,
          append: async () => undefined,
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
    on('command.run', { command: 'listed' }, async () => ({ text: [...held.keys()].join(',') }))
    on('command.run', { command: 'finish' }, async ($: any, e: any) => {
      const gone = await $.panes.close(JSON.parse(e.args))
      if (gone) await $.panes.host({ do: 'close', pane: gone.pane })

      return { text: 'ok' }
    })
  },
}

const pane = (agentId: string, title: string) => ({
  agentId,
  pane: 'block:' + agentId,
  log: '/home/u/.cache/claude-subagent-panes/s1/' + agentId + '.log',
  title,
})
const A = pane('a1', 'Review totals.js')
const B = pane('a2', 'Fix shop tests')

// What the host was asked to do, as the test's hook sees the processes: closes and removed logs.
const watch = (on: any) => {
  const seen = { hostClosed: [] as string[], removed: [] as string[], sid: 's1', env: { REX_BLOCK: 'block:me', REX_SERVER: 'srv1' } as Record<string, string | undefined> }
  mock.store(on)
  on('env.get', (_: unknown, e: any) => ({ value: seen.env[e.name] }))
  on('session.id', () => ({ value: seen.sid }))
  on('command.register', () => ({ value: undefined }))
  on('session.start', () => ({ cwd: '/home/u' }))
  on('process.run', (_: unknown, e: any) => {
    if (e.argv[0] === 'host') {
      const action = JSON.parse(e.argv[1])
      if (action.do === 'close') seen.hostClosed.push(action.pane)
    }
    if (e.argv[0] === '/bin/rm') seen.removed.push(...e.argv.slice(2))

    return { value: { exitCode: 0, stdout: '', stderr: '' } }
  })

  return seen
}
const seed = ($: any, ...panes: unknown[]) => Promise.all(panes.map(p => $.command.run({ command: 'seed', args: JSON.stringify(p) })))
const finish = ($: any, agentId: string, status: string) => $.command.run({ command: 'finish', args: JSON.stringify({ agentId, status }) })
const log = async ($: any, args = '') => (await $.command.run({ command: 'subagent-log', args })).text

test("a failed subagent's pane is not closed", { plugins: [fakePanes] }, async ($, on) => {
  const seen = watch(on)
  await $.session.start({ cwd: '/home/u' })
  await seed($, A)

  await finish($, 'a1', 'failed')

  expect(seen.hostClosed).toEqual([])
  expect(seen.removed).toEqual([])
})

test('a stopped one closes like a completed one with the default', { plugins: [fakePanes] }, async ($, on) => {
  const seen = watch(on)
  await $.session.start({ cwd: '/home/u' })
  await seed($, A)

  await finish($, 'a1', 'stopped')

  expect(seen.hostClosed).toEqual(['block:a1'])
  expect(seen.removed).toContain(A.log)
})

test('a completed one closes as before', { plugins: [fakePanes] }, async ($, on) => {
  const seen = watch(on)
  await $.session.start({ cwd: '/home/u' })
  await seed($, A)

  await finish($, 'a1', 'completed')

  expect(seen.hostClosed).toEqual(['block:a1'])
  expect(seen.removed).toEqual([A.log])
  expect(await log($)).toBe('No kept subagent panes.')
})

test('keep all keeps a completed one', { plugins: [fakePanes], options: { keep: 'all' } }, async ($, on) => {
  const seen = watch(on)
  await $.session.start({ cwd: '/home/u' })
  await seed($, A)

  await finish($, 'a1', 'completed')

  expect(seen.hostClosed).toEqual([])
  expect(await log($)).toBe('Review totals.js  ' + A.log)
})

test('keep none closes a failed one', { plugins: [fakePanes], options: { keep: 'none' } }, async ($, on) => {
  const seen = watch(on)
  await $.session.start({ cwd: '/home/u' })
  await seed($, A)

  await finish($, 'a1', 'failed')

  expect(seen.hostClosed).toEqual(['block:a1'])
})

test('a kept log survives a reload: /subagent-log lists it by title and path', { plugins: [fakePanes] }, async ($, on) => {
  watch(on)
  await $.session.start({ cwd: '/home/u' })
  await seed($, A, B)
  await finish($, 'a1', 'failed')
  await finish($, 'a2', 'failed')

  // The module keeps nothing in variables: the list is read from the store each time.
  expect(await log($)).toBe('Review totals.js  ' + A.log + '\nFix shop tests  ' + B.log)
})

test('/subagent-log clear closes the kept panes and deletes their logs', { plugins: [fakePanes] }, async ($, on) => {
  const seen = watch(on)
  await $.session.start({ cwd: '/home/u' })
  await seed($, A, B)
  await finish($, 'a1', 'failed')
  await finish($, 'a2', 'failed')

  expect(await log($, 'clear')).toBe('Closed 2 kept subagent panes.')

  expect(seen.hostClosed).toEqual(['block:a1', 'block:a2'])
  expect(seen.removed).toContain(A.log)
  expect(seen.removed).toContain(B.log)
  expect(seen.removed).toContain(A.log.replace('.log', '.in'))
  expect(seen.removed).toContain(B.log.replace('.log', '.in'))
  expect(await log($)).toBe('No kept subagent panes.')
})

test('/subagent-log clear leaves a pane kept by another terminal instance: logs and entry go, the pane stays', { plugins: [fakePanes] }, async ($, on) => {
  const seen = watch(on)
  await $.session.start({ cwd: '/home/u' })
  await seed($, A, B)
  await finish($, 'a1', 'failed')
  seen.env.TMUX = '/tmp/tmux-1/default,1,0'
  await finish($, 'a2', 'failed')

  // Clearing from the tmux session: a2 was made there, a1 was Rex's.
  expect(await log($, 'clear')).toBe('Closed 1 kept subagent pane.\nReview totals.js: pane left open, close it by hand')

  expect(seen.hostClosed).toEqual(['block:a2'])
  expect(seen.removed).toContain(A.log)
  expect(seen.removed).toContain(A.log.replace('.log', '.in'))
  expect(await log($)).toBe('No kept subagent panes.')
})

test('a different tmux server with the same pane id is a stranger', { plugins: [fakePanes] }, async ($, on) => {
  const seen = watch(on)
  seen.env = { TMUX: '/tmp/tmux-1/default,1,0' }
  await $.session.start({ cwd: '/home/u' })
  await seed($, A)
  await finish($, 'a1', 'failed')
  seen.env = { TMUX: '/tmp/tmux-1/other,9,0' }

  expect(await log($, 'clear')).toBe('Review totals.js: pane left open, close it by hand')

  expect(seen.hostClosed).toEqual([])
  expect(seen.removed).toContain(A.log)
  expect(seen.removed).toContain(A.log.replace('.log', '.in'))
  expect(await log($)).toBe('No kept subagent panes.')
})

test('the same tmux server closes its own kept pane', { plugins: [fakePanes] }, async ($, on) => {
  const seen = watch(on)
  seen.env = { TMUX: '/tmp/tmux-1/default,1,0' }
  await $.session.start({ cwd: '/home/u' })
  await seed($, A)
  await finish($, 'a1', 'failed')

  expect(await log($, 'clear')).toBe('Closed 1 kept subagent pane.')
  expect(seen.hostClosed).toEqual(['block:a1'])
})

test('iTerm2 panes close only in the session that made them', { plugins: [fakePanes] }, async ($, on) => {
  const seen = watch(on)
  seen.env = { TERM_PROGRAM: 'iTerm.app', ITERM_SESSION_ID: 'w0t0p0:G1' }
  await $.session.start({ cwd: '/home/u' })
  await seed($, A)
  await finish($, 'a1', 'failed')
  seen.sid = 's2'

  expect(await log($, 'clear')).toBe('Review totals.js: pane left open, close it by hand')
  expect(seen.hostClosed).toEqual([])
})

test('outside any terminal nothing is closed on the host', { plugins: [fakePanes] }, async ($, on) => {
  const seen = watch(on)
  seen.env = {}
  await $.session.start({ cwd: '/home/u' })
  await seed($, A)
  await finish($, 'a1', 'failed')

  expect(await log($, 'clear')).toBe('Review totals.js: pane left open, close it by hand')
  expect(seen.hostClosed).toEqual([])
})

const listed = async ($: any) => (await $.command.run({ command: 'listed' })).text

test('a kept pane stays when the session ends: a second close answers nothing and removes nothing', { plugins: [fakePanes] }, async ($, on) => {
  const seen = watch(on)
  await $.session.start({ cwd: '/home/u' })
  await seed($, A)
  await finish($, 'a1', 'failed')

  await finish($, 'a1', 'stopped')

  expect(seen.hostClosed).toEqual([])
  expect(seen.removed).toEqual([])
  expect(await listed($)).toBe('a1')
  expect(await log($)).toBe('Review totals.js  ' + A.log)
})

test('clear then closes a kept pane on a host match, and it is gone for good', { plugins: [fakePanes] }, async ($, on) => {
  const seen = watch(on)
  await $.session.start({ cwd: '/home/u' })
  await seed($, A)
  await finish($, 'a1', 'failed')
  await finish($, 'a1', 'stopped')

  expect(await log($, 'clear')).toBe('Closed 1 kept subagent pane.')
  expect(seen.hostClosed).toEqual(['block:a1'])
  expect(await listed($)).toBe('')
  await finish($, 'a1', 'failed')
  expect(await log($)).toBe('No kept subagent panes.')
})

test('clear without a host match forgets the pane in subagent-panes and leaves it open', { plugins: [fakePanes] }, async ($, on) => {
  const seen = watch(on)
  await $.session.start({ cwd: '/home/u' })
  await seed($, A)
  await finish($, 'a1', 'failed')
  seen.env = {}

  expect(await log($, 'clear')).toBe('Review totals.js: pane left open, close it by hand')
  expect(seen.hostClosed).toEqual([])
  expect(await listed($)).toBe('')
  await finish($, 'a1', 'failed')
  expect(await log($)).toBe('No kept subagent panes.')
})
