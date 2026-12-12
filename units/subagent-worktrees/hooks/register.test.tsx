import { expect, test } from 'claude-code/testing'

type Run = { argv: string[]; cwd?: string }

// A fake git: records each run, answers the few commands the unit makes, and knows
// which folders exist. `mode` breaks it in the ways a test needs.
const host = (on: any, mode: { outside?: boolean; origin?: string; addFails?: boolean; existing?: string[]; dirty?: string; since?: boolean } = {}) => {
  const runs: Run[] = []
  const exists = new Set(mode.existing ?? [])
  on('process.run', (_: unknown, e: any) => {
    const argv: string[] = [...e.argv]
    runs.push({ argv, cwd: e.init?.cwd ?? e.cwd })
    const ok = (stdout = '') => ({ value: { exitCode: 0, stdout, stderr: '' } })
    const no = (stderr: string) => ({ value: { exitCode: 128, stderr, stdout: '' } })
    const sub = argv.slice(1).join(' ')
    if (sub === 'rev-parse --show-toplevel') return mode.outside ? no('not a git repository') : ok('/repo\n')
    if (sub === 'symbolic-ref --short refs/remotes/origin/HEAD') return mode.origin ? ok(mode.origin + '\n') : no('no origin')
    if (argv[1] === 'worktree' && argv[2] === 'add') {
      if (mode.addFails) return no('fatal: already exists')
      exists.add(String(argv[5]))
      return ok()
    }
    if (argv[1] === 'worktree' && argv[2] === 'remove') {
      if (mode.dirty && !argv.includes('--force')) return no('contains modified files')
      exists.delete(String(argv.at(-1)))
      return ok()
    }
    if (sub === 'rev-parse HEAD') return ok('abc123\n')
    if (argv[1] === 'status') return ok(mode.dirty ?? '')
    if (argv[1] === 'rev-list') return ok(mode.since ? '2\n' : '0\n')
    return ok()
  })
  on('fs.exists', (_: unknown, e: any) => ({ value: exists.has(e.path) }))
  on('vcs.isolate', () => ({ deny: 'engine' }))
  on('vcs.status', () => ({ unknown: 'engine' }))
  on('vcs.release', () => ({ kept: 'engine' }))

  return { runs, exists }
}

const ask = ($: any, over: Record<string, unknown> = {}) =>
  $.vcs.isolate({ name: 'try-1', from: '/repo/src', for: 'agent', agentId: 'a1', base: 'head', ...over })
const git = (runs: Run[], sub: string) => runs.find(r => r.argv[0] === 'git' && r.argv.slice(1).join(' ').startsWith(sub))

test("an agent's isolation in a Git checkout gets <root>/.worktrees/<name> on branch agent/<name>", async ($, on) => {
  const { runs } = host(on)

  const got = await ask($)

  expect(got).toMatchObject({ path: '/repo/.worktrees/try-1', vcs: 'git', branch: 'agent/try-1', revision: 'abc123' })
  expect(git(runs, 'rev-parse --show-toplevel')?.cwd).toBe('/repo/src')
  const add = git(runs, 'worktree add')
  expect(add?.argv).toEqual(['git', 'worktree', 'add', '-b', 'agent/try-1', '/repo/.worktrees/try-1', 'HEAD'])
  expect(add?.cwd).toBe('/repo')
})

test('base fresh starts from the default branch of origin, else from HEAD', async ($, on) => {
  const { runs } = host(on, { origin: 'origin/main' })

  await ask($, { base: 'fresh' })

  expect(git(runs, 'worktree add')?.argv.at(-1)).toBe('origin/main')
})

test('base fresh without an origin falls back to HEAD', async ($, on) => {
  const { runs } = host(on)

  await ask($, { base: 'fresh' })

  expect(git(runs, 'worktree add')?.argv.at(-1)).toBe('HEAD')
})

test("a session's isolation is passed down", async ($, on) => {
  const { runs } = host(on)

  expect(await ask($, { for: 'session', agentId: undefined })).toEqual({ deny: 'engine' })
  expect(runs).toEqual([])
})

test('outside a Git checkout it is passed down', async ($, on) => {
  const { runs } = host(on, { outside: true })

  expect(await ask($)).toEqual({ deny: 'engine' })
  expect(git(runs, 'worktree add')).toBeUndefined()
})

test("git worktree add failing passes down to the engine's own", async ($, on) => {
  host(on, { addFails: true })

  expect(await ask($)).toEqual({ deny: 'engine' })
})

test('a host that throws passes down too', async ($, on) => {
  on('process.run', () => {
    throw new Error('host down')
  })
  on('vcs.isolate', () => ({ deny: 'engine' }))

  expect(await ask($)).toEqual({ deny: 'engine' })
})

test('a name with a slash is used as given in the branch and with - in the folder', async ($, on) => {
  const { runs } = host(on)

  const got = await ask($, { name: 'fix/totals' })

  expect(got).toMatchObject({ path: '/repo/.worktrees/fix-totals', branch: 'agent/fix/totals' })
  expect(git(runs, 'worktree add')?.argv).toEqual(['git', 'worktree', 'add', '-b', 'agent/fix/totals', '/repo/.worktrees/fix-totals', 'HEAD'])
})

test('asking again for a name answers the same copy without making another', async ($, on) => {
  const { runs } = host(on, { existing: ['/repo/.worktrees/try-1'] })

  expect(await ask($)).toMatchObject({ path: '/repo/.worktrees/try-1', branch: 'agent/try-1' })
  expect(git(runs, 'worktree add')).toBeUndefined()
})

test('the folder option moves the worktrees', { options: { folder: 'copies' } }, async ($, on) => {
  host(on)

  expect(await ask($)).toMatchObject({ path: '/repo/copies/try-1' })
})

test("status lists what the copy holds", async ($, on) => {
  host(on, { dirty: ' M totals.js\n?? notes.txt\nD  old.js\n' })

  const got = await $.vcs.status({ path: '/repo/.worktrees/try-1', name: 'try-1', vcs: 'git', since: 'abc123' })

  expect(got).toEqual({
    changes: [
      { path: 'totals.js', state: 'modified' },
      { path: 'notes.txt', state: 'untracked' },
      { path: 'old.js', state: 'deleted' },
    ],
    unpublished: 0,
    revision: 'abc123',
  })
})

test('status counts the revisions made since the copy began', async ($, on) => {
  const { runs } = host(on, { since: true })

  const got = await $.vcs.status({ path: '/repo/.worktrees/try-1', name: 'try-1', vcs: 'git', since: 'abc123' })

  expect(got.unpublished).toBe(2)
  expect(git(runs, 'rev-list')?.argv).toEqual(['git', 'rev-list', '--count', 'HEAD', '--not', 'abc123', '--remotes'])
})

test('status of a folder outside the unit\'s own is passed down', async ($, on) => {
  host(on)

  expect(await $.vcs.status({ path: '/elsewhere/wt', name: 'x', vcs: 'git' })).toEqual({ unknown: 'engine' })
})

test('release removes the worktree and its branch', async ($, on) => {
  const { runs, exists } = host(on, { existing: ['/repo/.worktrees/try-1'] })

  const got = await $.vcs.release({ path: '/repo/.worktrees/try-1', name: 'try-1', vcs: 'git', isDiscard: false, reason: 'the subagent ended' })

  expect(got).toEqual({ isReleased: true })
  expect(git(runs, 'worktree remove')?.argv).toEqual(['git', 'worktree', 'remove', '/repo/.worktrees/try-1'])
  expect(git(runs, 'branch')?.argv).toEqual(['git', 'branch', '-d', 'agent/try-1'])
  expect(exists.has('/repo/.worktrees/try-1')).toBe(false)
})

test('release keeps a copy git will not remove, and discards by force when asked', async ($, on) => {
  const { runs } = host(on, { existing: ['/repo/.worktrees/try-1'], dirty: ' M a.js' })
  const input = { path: '/repo/.worktrees/try-1', name: 'try-1', vcs: 'git', reason: 'x' }

  expect(await $.vcs.release({ ...input, isDiscard: false })).toEqual({ kept: 'contains modified files' })
  expect(await $.vcs.release({ ...input, isDiscard: true })).toEqual({ isReleased: true })
  expect(git(runs, 'branch')?.argv).toEqual(['git', 'branch', '-D', 'agent/try-1'])
})

test('releasing a copy already gone is released', async ($, on) => {
  const { runs } = host(on)

  const got = await $.vcs.release({ path: '/repo/.worktrees/try-1', name: 'try-1', vcs: 'git', isDiscard: false, reason: 'x' })

  expect(got).toEqual({ isReleased: true })
  expect(git(runs, 'worktree prune')).toBeTruthy()
})

test("release of a folder outside the unit's own is passed down", async ($, on) => {
  host(on)

  expect(await $.vcs.release({ path: '/elsewhere/wt', name: 'x', vcs: 'git', isDiscard: false, reason: 'x' })).toEqual({ kept: 'engine' })
})
