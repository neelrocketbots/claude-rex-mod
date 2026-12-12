import type { EngineInterface, Register } from 'claude-code'

type Engine = EngineInterface

const git = async ($: Engine, cwd: string, args: string[]) => {
  const ran = await $.process.run(['git', ...args], { cwd })

  return { ok: ran.exitCode === 0, out: ran.stdout.trim(), raw: ran.stdout, err: ran.stderr.trim() }
}

// A folder name has no slash: `a/b` is `a-b` on disk and `a/b` in the branch.
const folderOf = (name: string) => name.replace(/\//g, '-')

const stateOf = (code: string): 'modified' | 'added' | 'deleted' | 'untracked' | 'conflict' =>
  code === '??' ? 'untracked'
  : /U|^AA$|^DD$/.test(code) ? 'conflict'
  : code.includes('D') ? 'deleted'
  : code.includes('A') ? 'added'
  : 'modified'

// Gives an agent that the engine isolates a Git worktree at <root>/<folder>/<name> on the
// branch agent/<name>. It never asks for isolation: a session's, one outside Git, and any
// failure go down to the engine's own worktree.
export const register: Register = (on, options) => {
  const folder = String(options?.folder || '.worktrees').replace(/^\/+|\/+$/g, '')
  const inside = (path: string) => path.includes('/' + folder + '/')

  on('vcs.isolate', async ($, e, next) => {
    if (e.for !== 'agent') return next(e)

    const top = await git($, e.from, ['rev-parse', '--show-toplevel'])
    if (!top.ok || !top.out) return next(e)

    const path = top.out + '/' + folder + '/' + folderOf(e.name)
    const branch = 'agent/' + e.name

    if (!(await $.fs.exists(path))) {
      let start = 'HEAD'
      if (e.base === 'fresh') {
        const head = await git($, top.out, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])
        if (head.ok && head.out) start = head.out
      }

      const made = await git($, top.out, ['worktree', 'add', '-b', branch, path, start])
      if (!made.ok) return next(e)
    }

    const at = await git($, path, ['rev-parse', 'HEAD'])

    return { path, vcs: 'git', branch, ...(at.ok && at.out ? { revision: at.out } : {}) }
  }).catch(($, e, next) => next(e))

  // What the copy holds, for the engine to decide whether the copy may go.
  on('vcs.status', { vcs: 'git' }, async ($, e, next) => {
    if (!inside(e.path)) return next(e)

    const status = await git($, e.path, ['status', '--porcelain=v1', '--untracked-files=all'])
    const head = await git($, e.path, ['rev-parse', 'HEAD'])
    if (!status.ok || !head.ok) return { unknown: status.err || head.err || 'git status failed' }

    // revisions no remote holds, counted from where the copy began
    const lost = await git($, e.path, ['rev-list', '--count', 'HEAD', '--not', ...(e.since ? [e.since] : []), '--remotes'])
    if (!lost.ok) return { unknown: lost.err || 'git rev-list failed' }

    const changes = status.raw.split('\n').filter(Boolean).map(row => ({
      path: row.slice(3).replace(/^.* -> /, ''),
      state: stateOf(row.slice(0, 2)),
    }))

    return { changes, unpublished: Number(lost.out) || 0, revision: head.out }
  }).catch(($, e, next) => next(e))

  // Takes the copy away; without `isDiscard` git itself refuses a copy that holds work.
  on('vcs.release', { vcs: 'git' }, async ($, e, next) => {
    if (!inside(e.path)) return next(e)

    const root = e.path.slice(0, e.path.indexOf('/' + folder + '/'))
    if (await $.fs.exists(e.path)) {
      const gone = await git($, root, ['worktree', 'remove', ...(e.isDiscard ? ['--force'] : []), e.path])
      if (!gone.ok) return { kept: gone.err || 'git worktree remove failed' }
    } else {
      await git($, root, ['worktree', 'prune'])
    }

    // a branch that still holds commits outlives a release without `isDiscard`, so the work stays reachable
    await git($, root, ['branch', e.isDiscard ? '-D' : '-d', 'agent/' + e.name])

    return { isReleased: true }
  }).catch(($, e, next) => next(e))
}
