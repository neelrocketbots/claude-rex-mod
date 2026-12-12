import type { Register } from 'claude-code'

// A word for `sh`: single-quoted, so nothing in it is read by the shell.
const shWord = (word: string) => "'" + word.replace(/'/g, "'\\''") + "'"

// A host call a spawn waits on never holds it longer than this.
const LIMIT = { timeoutMs: 3000 }

// A string for AppleScript: only the backslash and the double quote are special.
const asString = (text: string) => '"' + text.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'

// iTerm2 runs the command through the shell, so the argument vector becomes one string.
const command = (argv: string[]) => argv.map(shWord).join(' ')

// Finds the session whose unique id is `id` and runs `body` with it as `target`.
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
export const register: Register = on => {
  on('panes.host', async ($, e, next) => {
    // tmux inside iTerm2 is a tmux session: its unit answers, and this one steps aside.
    if ((await $.env.get('TMUX')) || (await $.env.get('TERM_PROGRAM')) !== 'iTerm.app') return next(e)
    const session = await $.env.get('ITERM_SESSION_ID')
    if (!session) return next(e)
    try {
      if (e.do === 'place') {
        const last = e.open[e.open.length - 1]

        return { value: { place: { anchor: last ?? guid(session), split: last ? 'right' : 'below' } } }
      }
      if (e.do === 'split') {
        const splitAt = async (anchor: string) => {
          const script = inSession(
            anchor,
            [
              '          tell target',
              '            set made to (split ' + (e.place.split === 'right' ? 'vertically' : 'horizontally') +
                ' with default profile command ' + asString(command(e.argv)) + ')',
              '          end tell',
              '          set name of made to ' + asString(e.label),
              '          return unique id of made',
            ].join('\n'),
          )
          const made = await $.process.run(['/usr/bin/osascript', '-e', script], LIMIT)

          return made.exitCode === 0 ? made.stdout.trim() : ''
        }
        // An anchor session the person closed answers nothing: once more on the session's own pane.
        const pane = (await splitAt(e.place.anchor)) || (e.place.anchor === guid(session) ? '' : await splitAt(guid(session)))

        return { value: pane ? { pane } : {} }
      }
      await $.process.run(['/usr/bin/osascript', '-e', inSession(e.pane, '          close target\n          return')], LIMIT)

      return { value: {} }
    } catch {
      return { value: {} }
    }
  })
}
