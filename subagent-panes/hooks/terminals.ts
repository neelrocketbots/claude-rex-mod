import { choosePlace, plan, type Cells, type PanesFull, type PanesOpen, type PanesPlace, type PanesPlan } from './layout'

// What the terminals need from the engine: a process run with the 3000 ms limit every
// terminal call carries.
export type Sys = {
  run: (argv: string[], stdin?: string) => Promise<{ exitCode: number; stdout: string }>
  // Told what went wrong in a terminal call, in a few words, so a pane that does not open can say why.
  note?: (line: string) => void
}

// A terminal answers where the next pane goes (the slot of a finished pane, the share of
// the session's pane for the first, else half the largest open pane), opens it, and
// closes it. Every method swallows its failures: no place, no pane, or nothing.
export type Terminal = {
  place: (req: PanesOpen) => Promise<PanesPlan | PanesFull | undefined>
  split: (place: PanesPlace, label: string, argv: string[]) => Promise<string | undefined>
  close: (pane: string) => Promise<void>
}

type Pane = { id: string; width: number; height: number }

const parse = (stdout: string): Pane[] =>
  stdout
    .split('\n')
    .map(row => row.trim().split(/\s+/))
    .filter(cols => cols.length === 3 && /^%\d+$/.test(String(cols[0])))
    .map(cols => ({ id: String(cols[0]), width: Number(cols[1]), height: Number(cols[2]) }))

const tmux = (sys: Sys, session: string): Terminal => ({
  place: async req => {
    try {
      const listed = await sys.run(['tmux', 'list-panes', '-t', session, '-F', '#{pane_id} #{pane_width} #{pane_height}'])
      if (listed.exitCode !== 0) return undefined
      const panes = new Map<string, Cells>()
      for (const p of parse(listed.stdout)) panes.set(p.id, { c: p.width, r: p.height })

      // A cell is about twice as tall as wide.
      return plan(panes, 2, session, req)
    } catch {
      return undefined
    }
  },
  split: async (place, _label, argv) => {
    try {
      const made = await sys.run([
        'tmux', 'split-window', '-d', place.split === 'right' ? '-h' : '-v', '-t', place.anchor,
        ...(place.share ? ['-l', place.share + '%'] : []), '-P', '-F', '#{pane_id}', ...argv,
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

// iTerm2 reports no cell sizes this way, so the answer is by count alone: a finished pane's
// slot first, else the first pane goes below the session and each later one beside the last
// pane opened. It cannot size a pane.
const iterm = (sys: Sys, session: string): Terminal => ({
  place: async req => {
    if (req.slots[0]) return { place: { anchor: req.slots[0], split: 'right' }, reuse: req.slots[0] }
    const last = req.open[req.open.length - 1]

    return { place: { anchor: last ?? guid(session), split: last ? 'right' : 'below' } }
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
      // An anchor session the person closed answers nothing: the opening is planned again, and
      // never falls back to the session's pane while an agent pane is open.
      return (await splitAt(place.anchor)) || undefined
    } catch {
      return undefined
    }
  },
  close: async pane => {
    await sys.run(['/usr/bin/osascript', '-e', inSession(pane, '          close target\n          return')]).catch(() => undefined)
  },
})

// The session pane's size when Rex will not say it: the opening goes on rather than give up.
const ASSUMED_SIZE = { columns: 160, rows: 48, cell_width_px: 7, cell_height_px: 14 }

// Each Rex command answers null when it fails or prints nothing; a failure is noted.
const rex = (sys: Sys, session: string): Terminal => {
  const call = async (...argv: string[]): Promise<any> => {
    const what = 'rex ' + argv.slice(0, 2).join(' ')
    try {
      const out = await sys.run(['rex', ...argv])
      if (out.exitCode !== 0) sys.note?.(what + ' exited ' + out.exitCode)

      return JSON.parse(out.stdout || 'null')
    } catch (error) {
      sys.note?.(what + ': ' + String((error as Error)?.message ?? error))

      return null
    }
  }

  return {
    place: async req => {
      // Asked twice: a refusal or a hiccup must not cost the pane.
      let size = (await call('block', 'call', '-b', session, 'size')) ?? (await call('block', 'call', '-b', session, 'size'))
      if (!size?.columns || !size.rows) {
        sys.note?.('size assumed ' + ASSUMED_SIZE.columns + 'x' + ASSUMED_SIZE.rows)
        size = ASSUMED_SIZE
      }
      const listed = await call('block', 'ls', '--json')
      const windowId = (listed?.blocks ?? []).find((b: any) => b.block_id === session)?.window_id
      if (!windowId) return undefined

      const place = choosePlace(await call('window', 'inspect', windowId, '--json'), size, session, req)
      // No place: say how big the session pane was, and whether any Rex window draws it.
      if (!place || place === 'full') sys.note?.('session pane ' + size.columns + 'x' + size.rows + (size.owner === null ? ', not drawn by any Rex window' : ''))

      return place
    },
    split: async (place, label, argv) => {
      const made = await call(
        'split', '-b', place.anchor, '--split=' + place.split, '--label', label, '--focus=false', '--json', '--', ...argv,
      )

      const pane: string | undefined = (made?.block_ids ?? [])[0] || undefined
      // rex split ignores --ratio: the move sizes the new pane. If it fails the pane stays at half.
      if (pane && place.share) {
        await sys
          .run(['rex', 'block', 'move', pane, place.split, session, '--ratio', String(place.share)])
          .catch(() => undefined)
      }

      return pane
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
