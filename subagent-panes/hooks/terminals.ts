import { choosePlace, type PanesPlace } from './layout'

// What the terminals need from the engine: a process run with the 3000 ms limit every
// terminal call carries.
export type Sys = {
  run: (argv: string[], stdin?: string) => Promise<{ exitCode: number; stdout: string }>
}

// A terminal answers where the next pane goes, opens it, and closes it. Every method
// swallows its failures: no place, no pane, or nothing.
export type Terminal = {
  place: (open: string[]) => Promise<PanesPlace | undefined>
  split: (place: PanesPlace, label: string, argv: string[]) => Promise<string | undefined>
  close: (pane: string) => Promise<void>
}

// A cell is about twice as tall as wide, so a pane is wide when width >= height * 2. A
// pane narrower than 45 columns wraps every command, and one shorter than 10 rows shows nothing.
const MIN = { cols: 45, rows: 10 }

type Cells = { id: string; width: number; height: number }

const fit = (pane: Cells) => {
  const canRight = pane.width / 2 >= MIN.cols
  const canBelow = pane.height / 2 >= MIN.rows
  const isWide = pane.width >= pane.height * 2
  const split = canRight && (isWide || !canBelow) ? 'right' : canBelow ? 'below' : undefined

  return split && { anchor: pane.id, split: split as 'right' | 'below', area: pane.width * pane.height }
}

const parse = (stdout: string): Cells[] =>
  stdout
    .split('\n')
    .map(row => row.trim().split(/\s+/))
    .filter(cols => cols.length === 3 && /^%\d+$/.test(String(cols[0])))
    .map(cols => ({ id: String(cols[0]), width: Number(cols[1]), height: Number(cols[2]) }))

const tmux = (sys: Sys, session: string): Terminal => ({
  place: async open => {
    try {
      const listed = await sys.run(['tmux', 'list-panes', '-t', session, '-F', '#{pane_id} #{pane_width} #{pane_height}'])
      if (listed.exitCode !== 0) return undefined
      const panes = parse(listed.stdout)
      // The first goes beside the session's pane, later ones beside the largest still open.
      const here = panes.filter(p => open.includes(p.id))
      const best = (here.length ? here : panes.filter(p => p.id === session))
        .map(fit)
        .filter((p): p is NonNullable<ReturnType<typeof fit>> => p !== undefined)
        .sort((a, b) => b.area - a.area)[0]

      return best && { anchor: best.anchor, split: best.split }
    } catch {
      return undefined
    }
  },
  split: async (place, _label, argv) => {
    try {
      const made = await sys.run([
        'tmux', 'split-window', '-d', place.split === 'right' ? '-h' : '-v', '-t', place.anchor, '-P', '-F', '#{pane_id}', ...argv,
      ])
      const pane = made.stdout.trim()

      return made.exitCode === 0 && pane ? pane : undefined
    } catch {
      return undefined
    }
  },
  close: async pane => {
    await sys.run(['tmux', 'kill-pane', '-t', pane]).catch(() => undefined)
  },
})

// A word for sh: single-quoted, so nothing in it is read by the shell.
const shWord = (word: string) => "'" + word.replace(/'/g, "'\\''") + "'"

// A string for AppleScript: only the backslash and the double quote are special.
const asString = (text: string) => '"' + text.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'

// Finds the session whose unique id is id and runs body with it as target.
const inSession = (id: string, body: string) =>
  [
    'tell application "iTerm2"',
    '  repeat with w in windows',
    '    repeat with t in tabs of w',
    '      repeat with target in sessions of t',
    '        if unique id of target is ' + asString(id) + ' then',
    body,
    '        end if',
    '      end repeat',
    '    end repeat',
    '  end repeat',
    'end tell',
  ].join('\n')

// The session id is what follows the colon in ITERM_SESSION_ID (w0t0p0:GUID).
const guid = (session: string) => session.slice(session.indexOf(':') + 1)

// iTerm2 reports no cell sizes this way, so the answer is by count alone: the first pane
// goes below the session, each later one beside the last pane opened.
const iterm = (sys: Sys, session: string): Terminal => ({
  place: async open => {
    const last = open[open.length - 1]

    return { anchor: last ?? guid(session), split: last ? 'right' : 'below' }
  },
  split: async (place, label, argv) => {
    const splitAt = async (anchor: string) => {
      const script = inSession(
        anchor,
        [
          '          tell target',
          '            set made to (split ' + (place.split === 'right' ? 'vertically' : 'horizontally') +
            ' with default profile command ' + asString(argv.map(shWord).join(' ')) + ')',
          '          end tell',
          '          set name of made to ' + asString(label),
          '          return unique id of made',
        ].join('\n'),
      )
      const made = await sys.run(['/usr/bin/osascript', '-e', script])

      return made.exitCode === 0 ? made.stdout.trim() : ''
    }
    try {
      // An anchor session the person closed answers nothing: once more on the session's own pane.
      const pane = (await splitAt(place.anchor)) || (place.anchor === guid(session) ? '' : await splitAt(guid(session)))

      return pane || undefined
    } catch {
      return undefined
    }
  },
  close: async pane => {
    await sys.run(['/usr/bin/osascript', '-e', inSession(pane, '          close target\n          return')]).catch(() => undefined)
  },
})

// Each Rex command answers null when it fails or prints nothing.
const rex = (sys: Sys, session: string): Terminal => {
  const call = async (...argv: string[]): Promise<any> => {
    try {
      return JSON.parse((await sys.run(['rex', ...argv])).stdout || 'null')
    } catch {
      return null
    }
  }

  return {
    place: async open => {
      const size = await call('block', 'call', '-b', session, 'size')
      const listed = await call('block', 'ls', '--json')
      const windowId = (listed?.blocks ?? []).find((b: any) => b.block_id === session)?.window_id
      if (!windowId) return undefined

      return choosePlace(await call('window', 'inspect', windowId, '--json'), size, session, open)
    },
    split: async (place, label, argv) => {
      const made = await call(
        'split', '-b', place.anchor, '--split=' + place.split, '--label', label, '--focus=false', '--json', '--', ...argv,
      )

      return (made?.block_ids ?? [])[0] || undefined
    },
    close: async pane => {
      await call('block', 'close', pane)
    },
  }
}

export type TerminalEnv = { TMUX_PANE?: string; ITERM_SESSION_ID?: string; TERM_PROGRAM?: string; REX_BLOCK?: string }

// The terminal the session runs in, innermost first: tmux, then iTerm2, then Rex.
// Outside all three: nothing.
export const detect = (env: TerminalEnv, sys: Sys): Terminal | undefined => {
  if (env.TMUX_PANE) return tmux(sys, env.TMUX_PANE)
  if (env.ITERM_SESSION_ID && env.TERM_PROGRAM === 'iTerm.app') return iterm(sys, env.ITERM_SESSION_ID)
  if (env.REX_BLOCK) return rex(sys, env.REX_BLOCK)

  return undefined
}
