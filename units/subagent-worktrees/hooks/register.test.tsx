import { expect, test } from 'claude-code/testing'

type Run = { argv: string[]; cwd?: string }
type Mode = {
  outside?: boolean
  top?: string
  origin?: string
  addFails?: boolean
  headFails?: boolean
  existing?: string[]
  status?: string
  statusFails?: boolean
  revListFails?: boolean
  branchFails?: boolean
  since?: boolean
}

// A fake git: records each run, answers the few commands the unit makes, and knows
// which folders exist. `mode` breaks it in the ways a test needs.
const host = (on: any, mode: Mode = {}) => {
  const runs: Run[] = []
  const exists = new Set(mode.existing ?? [])
  const top = () => mode.top ?? '/repo'
  on('process.run', (_: unknown, e: any) => {
    const argv: string[] = [...e.argv]
    runs.push({ argv, cwd: e.init?.cwd ?? e.cwd })
    const ok = (stdout = '') => ({ value: { exitCode: 0, stdout, stderr: '' } })
    const no = (stderr: string) => ({ value: { exitCode: 128, stderr, stdout: '' } })
    const sub = argv.slice(1).join(' ')
    if (sub === 'rev-parse --show-toplevel') return mode.outside ? no('not a git repository') : ok(top() + '\n')
    if (sub === 'symbolic-ref --short refs/remotes/origin/HEAD') return mode.origin ? ok(mode.origin + '\n') : no('no origin')
    if (argv[1] === 'worktree' && argv[2] === 'add') {
      if (mode.addFails) return no('fatal: already exists')
      exists.add(String(argv[5]))
      return ok()
    }
    if (argv[1] === 'worktree' && argv[2] === 'remove') {
      exists.delete(String(argv.at(-1)))
      return ok()
    }
    if (argv[1] === 'branch') return mode.branchFails ? no('not fully merged') : ok()
    if (sub === 'rev-parse HEAD') return mode.headFails ? no('bad HEAD') : ok('abc123\n')
    if (argv[1] === 'status') return mode.statusFails ? no('status broke') : ok(mode.status ?? '')
    if (argv[1] === 'rev-list') return mode.revListFails ? no('rev-list broke') : ok(mode.since ? '2\n' : '0\n')
    return ok()
  })
  const store = new Map<string, unknown>()
  on('store.get', (_: unknown, e: any) => ({ value: store.get(e.key) }))
  on('store.set', (_: unknown, e: any) => {
    store.set(e.key, e.value)

    return { value: { isSet: true, version: 1 } }
  })
  on('store.keys', () => ({ value: [...store.keys()] }))
  on('store.delete', (_: unknown, e: any) => ({ value: { isDeleted: store.delete(e.key), version: 1 } }))
  on('fs.exists', (_: unknown, e: any) => ({ value: exists.has(e.path) }))
  on('vcs.isolate', () => ({ deny: 'engine' }))
  on('vcs.status', () => ({ unknown: 'engine' }))
  on('vcs.release', () => ({ kept: 'engine' }))

  return { runs, exists }
}

const ask = ($: any, over: Record<string, unknown> = {}) =>
  $.vcs.isolate({ name: 'try-1', from: '/repo/src', for: 'agent', agentId: 'a1', base: 'head', ...over })
const statusOf = ($: any, over: Record<string, unknown> = {}) =>
  $.vcs.status({ path: '/repo/.worktrees/try-1', name: 'try-1', vcs: 'git', since: 'abc123', ...over })
const release = ($: any, over: Record<string, unknown> = {}) =>
  $.vcs.release({ path: '/repo/.worktrees/try-1', name: 'try-1', vcs: 'git', isDiscard: false, reason: 'the subagent ended', ...over })
const git = (runs: Run[], sub: string) => runs.find(r => r.argv[0] === 'git' && r.argv.slice(1).join(' ').startsWith(sub))
const mine = (runs: Run[]) => runs.filter(r => ['worktree', 'branch'].includes(r.argv[1] ?? '') && r.argv[2] !== 'add').length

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

test('a failure after the worktree was made removes it before passing down', async ($, on) => {
  const { runs, exists } = host(on, { headFails: true })

  expect(await ask($)).toEqual({ deny: 'engine' })
  expect(git(runs, 'worktree remove')?.argv).toEqual(['git', 'worktree', 'remove', '--force', '/repo/.worktrees/try-1'])
  expect(git(runs, 'branch')?.argv).toEqual(['git', 'branch', '-D', 'agent/try-1'])
  expect(exists.has('/repo/.worktrees/try-1')).toBe(false)
})

test('a name with a slash is used as given in the branch and with - in the folder', async ($, on) => {
  const { runs } = host(on)

  const got = await ask($, { name: 'fix/totals' })

  expect(got).toMatchObject({ path: '/repo/.worktrees/fix-totals', branch: 'agent/fix/totals' })
  expect(git(runs, 'worktree add')?.argv).toEqual(['git', 'worktree', 'add', '-b', 'agent/fix/totals', '/repo/.worktrees/fix-totals', 'HEAD'])
})

test('asking again for a recorded name answers the same copy, with its first revision', async ($, on) => {
  const { runs } = host(on)

  const first = await ask($)
  runs.length = 0
  const again = await ask($)

  expect(again).toEqual(first)
  expect(git(runs, 'worktree add')).toBeUndefined()
  expect(git(runs, 'rev-parse HEAD')).toBeUndefined()
})

test('an existing folder this unit did not make is not adopted', async ($, on) => {
  const { runs } = host(on, { existing: ['/repo/.worktrees/try-1'] })

  expect(await ask($)).toEqual({ deny: 'engine' })
  expect(git(runs, 'worktree add')).toBeUndefined()
})

test('two names that map to one folder: the second is passed down', async ($, on) => {
  const { runs } = host(on)

  expect(await ask($, { name: 'a/b' })).toMatchObject({ path: '/repo/.worktrees/a-b', branch: 'agent/a/b' })
  runs.length = 0

  expect(await ask($, { name: 'a-b' })).toEqual({ deny: 'engine' })
  expect(git(runs, 'worktree add')).toBeUndefined()
})

test('the folder option moves the worktrees', { options: { folder: 'copies' } }, async ($, on) => {
  host(on)

  expect(await ask($)).toMatchObject({ path: '/repo/copies/try-1' })
})

test('status lists what the copy holds, a rename as deleted plus added', async ($, on) => {
  const { runs } = host(on, { status: ' M totals.js\0?? notes.txt\0D  old.js\0R  new.js\0was.js\0' })
  await ask($)

  const got = await statusOf($)

  expect(got).toEqual({
    changes: [
      { path: 'totals.js', state: 'modified' },
      { path: 'notes.txt', state: 'untracked' },
      { path: 'old.js', state: 'deleted' },
      { path: 'was.js', state: 'deleted' },
      { path: 'new.js', state: 'added' },
    ],
    unpublished: 0,
    revision: 'abc123',
  })
  expect(git(runs, 'status')?.argv).toEqual(['git', 'status', '--porcelain=v1', '-z', '--untracked-files=all'])
})

test('status counts the revisions made since the copy began', async ($, on) => {
  const { runs } = host(on, { since: true })
  await ask($)

  const got = await statusOf($)

  expect(got.unpublished).toBe(2)
  expect(git(runs, 'rev-list')?.argv).toEqual(['git', 'rev-list', '--count', 'HEAD', '--not', 'abc123', '--remotes'])
})

test('status answers unknown when git cannot say', async ($, on) => {
  host(on, { statusFails: true })
  await ask($)

  expect(await statusOf($)).toEqual({ unknown: 'status broke' })
})

test('status answers unknown when the revisions cannot be counted', async ($, on) => {
  host(on, { revListFails: true })
  await ask($)

  expect(await statusOf($)).toEqual({ unknown: 'rev-list broke' })
})

test("a person's own worktree under the folder is passed down by status and release, and no git runs", async ($, on) => {
  const { runs } = host(on)

  expect(await statusOf($, { path: '/repo/.worktrees/mine', name: 'mine' })).toEqual({ unknown: 'engine' })
  expect(await release($, { path: '/repo/.worktrees/mine', name: 'mine', isDiscard: true })).toEqual({ kept: 'engine' })
  expect(runs).toEqual([])
})

test("an engine copy below such a root is passed down", async ($, on) => {
  const { runs } = host(on)
  await ask($)
  runs.length = 0

  const path = '/repo/.worktrees/engine-copy'
  expect(await statusOf($, { path, name: 'engine-copy' })).toEqual({ unknown: 'engine' })
  expect(await release($, { path, name: 'engine-copy', isDiscard: true })).toEqual({ kept: 'engine' })
  // a recorded name at another path is not the copy either
  expect(await release($, { path: '/repo/.worktrees/other', isDiscard: true })).toEqual({ kept: 'engine' })
  expect(runs).toEqual([])
})

test('release removes the worktree and its branch, and forgets the record', async ($, on) => {
  const { runs, exists } = host(on)
  await ask($)

  expect(await release($)).toEqual({ isReleased: true })
  expect(git(runs, 'worktree remove')?.argv).toEqual(['git', 'worktree', 'remove', '/repo/.worktrees/try-1'])
  expect(git(runs, 'branch')?.argv).toEqual(['git', 'branch', '-d', 'agent/try-1'])
  expect(exists.has('/repo/.worktrees/try-1')).toBe(false)
  expect(await release($)).toEqual({ kept: 'engine' })
})

test('a nested repository: release uses the recorded root and branch', async ($, on) => {
  const { runs } = host(on, { top: '/repo/.worktrees/outer/lib' })

  await ask($, { from: '/repo/.worktrees/outer/lib/src' })
  const path = '/repo/.worktrees/outer/lib/.worktrees/try-1'
  expect(await release($, { path, isDiscard: true })).toEqual({ isReleased: true })

  expect(git(runs, 'worktree remove')).toMatchObject({ cwd: '/repo/.worktrees/outer/lib', argv: ['git', 'worktree', 'remove', '--force', path] })
  expect(git(runs, 'branch')).toMatchObject({ cwd: '/repo/.worktrees/outer/lib', argv: ['git', 'branch', '-D', 'agent/try-1'] })
})

test('release by force when asked, and says when the branch stays', async ($, on) => {
  const { runs } = host(on, { branchFails: true })
  await ask($)

  const got = await release($)

  expect(got).toEqual({ isReleased: true, note: 'branch agent/try-1 kept: not merged' })
  await ask($)
  expect(await release($, { isDiscard: true })).toMatchObject({ isReleased: true })
  expect(git(runs, 'worktree remove --force')).toBeTruthy()
})

test('releasing a copy already gone is released', async ($, on) => {
  const { runs, exists } = host(on)
  await ask($)
  exists.clear()

  expect(await release($)).toEqual({ isReleased: true })
  expect(git(runs, 'worktree prune')).toBeTruthy()
  expect(mine(runs)).toBeGreaterThan(0)
})

test('two repositories using one name keep separate records', async ($, on) => {
  const mode: Mode = { top: '/one' }
  const { runs } = host(on, mode)

  await ask($, { from: '/one/src' })
  mode.top = '/two'
  await ask($, { from: '/two/src' })

  // each copy is still answered for, and releasing one leaves the other recorded
  expect(await release($, { path: '/one/.worktrees/try-1' })).toEqual({ isReleased: true })
  expect(git(runs, 'worktree remove')).toMatchObject({ cwd: '/one' })
  expect(await release($, { path: '/two/.worktrees/try-1' })).toEqual({ isReleased: true })
  expect(runs.filter(r => r.argv[1] === 'worktree' && r.argv[2] === 'remove').map(r => r.cwd)).toEqual(['/one', '/two'])
})
