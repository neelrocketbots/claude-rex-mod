import type { EngineInterface, Register } from 'claude-code'

type Engine = EngineInterface
type State = 'modified' | 'added' | 'deleted' | 'untracked' | 'conflict'
// What this unit made for a name: only a copy recorded here is ever answered for or removed.
type Made = { path: string; branch: string; root: string; revision: string }

const git = async ($: Engine, cwd: string, args: string[]) => {
  const ran = await $.process.run(['git', ...args], { cwd })

  return { ok: ran.exitCode === 0, out: ran.stdout.trim(), raw: ran.stdout, err: ran.stderr.trim() }
}

// A folder name has no slash: `a/b` is `a-b` on disk and `a/b` in the branch.
const folderOf = (name: string) => name.replace(/\//g, '-')

// Records are keyed by the repository root and the name together (root, a tab, name): two
// repositories may use one name, and a name holds no tab.
const keyOf = (root: string, name: string) => 'copy:' + root + '\t' + name

const stateOf = (code: string): State =>
  code === '??' ? 'untracked'
  : /U|^AA$|^DD$/.test(code) ? 'conflict'
  : code.includes('D') ? 'deleted'
  : code.includes('A') ? 'added'
  : 'modified'

// Porcelain v1 with -z: "XY path" entries, a rename or copy followed by its origin.
const changesOf = (raw: string) => {
  const parts = raw.split('\0').filter(Boolean)
  const changes: { path: string; state: State }[] = []

  for (let i = 0; i < parts.length; i++) {
    const row = parts[i] ?? ''
    const code = row.slice(0, 2)
    const path = row.slice(3)
    if (code.includes('R') || code.includes('C')) {
      const from = parts[++i] ?? ''
      if (code.includes('R')) changes.push({ path: from, state: 'deleted' })
      changes.push({ path, state: 'added' })
    } else changes.push({ path, state: stateOf(code) })
  }

  return changes
}

// The record of a copy this unit made, only where the name and the exact path both match.
// The engine's status and release carry the name and the path, not the root: the records of
// that name are read and the one at that exact path is the copy.
async function recorded($: Engine, name: string | undefined, path: string) {
  if (!name) return undefined
  const keys = (await $.store.keys()).filter(k => k.startsWith('copy:') && k.endsWith('\t' + name))
  for (const key of keys) {
    const made = (await $.store.get(key)) as Made | undefined
    if (made && made.path === path) return { ...made, key }
  }

  return undefined
}

// Gives an agent that the engine isolates a Git worktree at <root>/<folder>/<name> on the
// branch agent/<name>. It never asks for isolation: a session's, one outside Git, and any
// failure go down to the engine's own worktree. Each copy it makes is recorded by name, and
// status and release answer only for those: a folder that merely looks like one is not its own.
export const register: Register = (on, options) => {
  const folder = String(options?.folder || '.worktrees').replace(/^\/+|\/+$/g, '')

  on('vcs.isolate', async ($, e, next) => {
    if (e.for !== 'agent') return next(e)

    const top = await git($, e.from, ['rev-parse', '--show-toplevel'])
    if (!top.ok || !top.out) return next(e)

    const path = top.out + '/' + folder + '/' + folderOf(e.name)
    const branch = 'agent/' + e.name
    const held = await recorded($, e.name, path)

    if (await $.fs.exists(path)) {
      // the same name twice is the same copy; a folder nobody here made is not ours to take
      if (!held) return next(e)

      return { path, vcs: 'git', branch: held.branch, revision: held.revision }
    }

    let start = 'HEAD'
    if (e.base === 'fresh') {
      const head = await git($, top.out, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])
      if (head.ok && head.out) start = head.out
    }

    const made = await git($, top.out, ['worktree', 'add', '-b', branch, path, start])
    if (!made.ok) return next(e)

    try {
      const at = await git($, path, ['rev-parse', 'HEAD'])
      if (!at.ok || !at.out) throw new Error('no revision')
      const record: Made = { path, branch, root: top.out, revision: at.out }
      await $.store.set(keyOf(top.out, e.name), record)

      return { path, vcs: 'git', branch, revision: at.out }
    } catch {
      // what was just made goes again before the engine makes its own
      await git($, top.out, ['worktree', 'remove', '--force', path]).catch(() => undefined)
      await git($, top.out, ['branch', '-D', branch]).catch(() => undefined)

      return next(e)
    }
  }).catch(($, e, next) => next(e))

  // What the copy holds, for the engine to decide whether the copy may go.
  on('vcs.status', { vcs: 'git' }, async ($, e, next) => {
    const held = await recorded($, e.name, e.path)
    if (!held) return next(e)

    const status = await git($, held.path, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
    const head = await git($, held.path, ['rev-parse', 'HEAD'])
    if (!status.ok || !head.ok) return { unknown: status.err || head.err || 'git status failed' }

    // revisions no remote holds, counted from where the copy began
    const lost = await git($, held.path, ['rev-list', '--count', 'HEAD', '--not', ...(e.since ? [e.since] : []), '--remotes'])
    if (!lost.ok) return { unknown: lost.err || 'git rev-list failed' }

    return { changes: changesOf(status.raw), unpublished: Number(lost.out) || 0, revision: head.out }
  }).catch(($, e, next) => next(e))

  // Takes the copy away; without `isDiscard` git itself refuses a copy that holds work.
  on('vcs.release', { vcs: 'git' }, async ($, e, next) => {
    const held = await recorded($, e.name, e.path)
    if (!held) return next(e)

    if (await $.fs.exists(held.path)) {
      const gone = await git($, held.root, ['worktree', 'remove', ...(e.isDiscard ? ['--force'] : []), held.path])
      if (!gone.ok) return { kept: gone.err || 'git worktree remove failed' }
    } else {
      await git($, held.root, ['worktree', 'prune'])
    }

    // a branch that still holds commits outlives a release without `isDiscard`, so the work stays reachable
    const dropped = await git($, held.root, ['branch', e.isDiscard ? '-D' : '-d', held.branch])
    await $.store.delete(held.key)

    return dropped.ok
      ? { isReleased: true }
      : { isReleased: true, note: 'branch ' + held.branch + ' kept: ' + (e.isDiscard ? dropped.err || 'not deleted' : 'not merged') }
  }).catch(($, e, next) => next(e))
}
