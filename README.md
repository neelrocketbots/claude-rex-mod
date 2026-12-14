# subagent-panes

[![Release](https://img.shields.io/github/v/release/neelrocketbots/claude-subagent-panes)](https://github.com/neelrocketbots/claude-subagent-panes/releases/latest)
[![License](https://img.shields.io/github/license/neelrocketbots/claude-subagent-panes)](LICENSE)

A Claude Code mod that opens a terminal pane for each subagent, laid out like Claude Code's own view of one.

![A terminal pane following a subagent](docs/images/panes.png)

## Install

```
claude plugin marketplace add neelrocketbots/claude-subagent-panes
claude plugin install subagent-panes@claude-subagent-panes
```

## Terminals

The mod looks for the innermost terminal first: tmux (`TMUX_PANE`), then iTerm2, then Rex (`REX_BLOCK`). In none of them it does nothing. Panes keep to one stable area:

- A new pane takes the place of a pane that had finished before its subagent was spawned (the oldest first): it splits that pane, which then closes at once. A failed pane is never reused.
- With no agent pane open, the first takes 40% of the session's pane (Rex and tmux; iTerm2 cannot size panes): to the right if the pane is wide as drawn, else below. A pane never gets smaller than 45 columns by 10 rows, or it does not open.
- Otherwise it splits the largest open agent pane in half, along its longer side. The session's pane is not split again while an agent pane is open, and focus never moves.

When the window has no room for another readable pane, a new subagent's pane takes the place of the oldest finished one, or waits for one to finish. A spawn never waits for its pane: panes open one at a time, in spawn order, and a subagent that finishes first gets its pane anyway, showing the whole log. Every terminal call is cut off after 3 seconds, and opening one pane after 5. A pane that cannot open leaves no log behind.

## What a pane shows

The same view Claude Code gives of a subagent: the task at the top, the subagent's replies, and between them one dim line summing up its tool calls, which grows as calls are made. Lines you typed and the status follow. While the subagent runs, a row above the input line shows how long it has run and its tokens, and turns into `Done in ...` when it finishes.

```
Inspect coupon.js
haiku-5-5

┃ Count the lines in coupon.js and tell me.

⏺ I'm counting the lines in coupon.js first.

  Ran 1 shell command

> stop after this file

✓ completed

coupon.js has 16 lines.
```

The task is cut to 8 lines. With the `detail` option set to `full`, each tool call is listed with the start of its result instead of the summary line.

## Typing into a pane

An input line stays at the bottom of the pane, addressed as `Message @<name>…` with the subagent's name, else its agent type (`message this subagent` if it has neither). What you enter is sent to the subagent as a message and shows as `> ...`, with `(not delivered)` under it if it did not arrive. Once the subagent reports, the input locks. Typing needs `perl`; without it the pane only follows the log.

## When panes close

A pane closes 20 seconds after its subagent reports `completed` or `stopped` (or 20 seconds after it opens, if it opened later), and all remaining panes close when the session ends. A teammate (an agent started with a name in an agent team) sends no report between turns: its pane shows `✓ idle` when a turn ends and closes 20 seconds later, and a message that wakes it opens a fresh pane headed by that message. A forked skill's subagent (such as the reviewer `/code-review` starts) has no spawn of its own: its pane opens at its first tool call, headed by the skill's name and prompt. A pane whose subagent `failed` is never closed by the mod: it stays for you to read and close. Logs live in `~/.cache/claude-subagent-panes/<session id>/` and are removed when the session ends (a failed pane's too).

## Off switches and limits

The `detail` option is `summary` (the default) or `full`. Either turns the mod off: the `panes` option (`on` by default, or `off`), and the environment variable `SUBAGENT_PANES=off`. Changing the option reloads the mod; panes open at that moment are left for you to close. Run for real in Rex only: tmux and iTerm2 have run against fakes, and tmux below 3.0 has not been tried.

When a pane does not open, or opens only on a guess, the mod says why in `~/.cache/claude-subagent-panes/<session id>/why.txt`: one line per opening, with the terminal calls that failed and their errors. In Rex, if the session pane's size cannot be read (asked twice), the pane opens as if the pane were 160×48 rather than not at all.

## Development and licence

`bash scripts/check.sh` validates and tests the mod (CI runs it on macOS). Apache-2.0, see `LICENSE`.
