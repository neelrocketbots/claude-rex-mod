import type { Register } from 'claude-code'

// The rule of subagent-panes' layout, from sizes in cells: a cell is about twice as tall
// as wide, so a pane is wide when width >= height * 2. A pane narrower than 45 columns
// wraps every command, and one shorter than 10 rows shows nothing.
// A host call a spawn waits on never holds it longer than this.
const LIMIT = { timeoutMs: 3000 }

const MIN = { cols: 45, rows: 10 }

type Pane = { id: string; width: number; height: number }

const fit = (pane: Pane) => {
  const canRight = pane.width / 2 >= MIN.cols
  const canBelow = pane.height / 2 >= MIN.rows
  const isWide = pane.width >= pane.height * 2
  const split = canRight && (isWide || !canBelow) ? 'right' : canBelow ? 'below' : undefined

  return split && { anchor: pane.id, split: split as 'right' | 'below', area: pane.width * pane.height }
}

const parse = (stdout: string): Pane[] =>
  stdout
    .split('\n')
    .map(row => row.trim().split(/\s+/))
    .filter(cols => cols.length === 3 && /^%\d+$/.test(cols[0]))
    .map(([id, width, height]) => ({ id, width: Number(width), height: Number(height) }))

// Answers the three host actions of subagent-panes when the session runs inside tmux,
// by `tmux` alone, so inside tmux inside Rex tmux is the one that answers. Outside tmux
// the action goes down to the next terminal unit.
export const register: Register = on => {
  on('panes.host', async ($, e, next) => {
    if (!(await $.env.get('TMUX'))) return next(e)
    try {
      if (e.do === 'place') {
        const session = await $.env.get('TMUX_PANE')
        if (!session) return { value: {} }
        const listed = await $.process.run(['tmux', 'list-panes', '-t', session, '-F', '#{pane_id} #{pane_width} #{pane_height}'], LIMIT)
        if (listed.exitCode !== 0) return { value: {} }
        const panes = parse(listed.stdout)
        // The first goes beside the session's pane, later ones beside the largest still open.
        const open = panes.filter(p => e.open.includes(p.id))
        const best = (open.length ? open : panes.filter(p => p.id === session))
          .map(fit)
          .filter((p): p is NonNullable<ReturnType<typeof fit>> => p !== undefined)
          .sort((a, b) => b.area - a.area)[0]

        return { value: best ? { place: { anchor: best.anchor, split: best.split } } : {} }
      }
      if (e.do === 'split') {
        const made = await $.process.run([
          'tmux', 'split-window', '-d', e.place.split === 'right' ? '-h' : '-v', '-t', e.place.anchor, '-P', '-F', '#{pane_id}', ...e.argv,
        ], LIMIT)
        const pane = made.stdout.trim()

        return { value: made.exitCode === 0 && pane ? { pane } : {} }
      }
      await $.process.run(['tmux', 'kill-pane', '-t', e.pane], LIMIT)

      return { value: {} }
    } catch {
      return { value: {} }
    }
  })
}
