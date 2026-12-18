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

Works in tmux, iTerm2 and Rex; nested, the innermost wins. Anywhere else the mod does nothing.

Only Rex has been run for real. tmux and iTerm2 have run against fakes, and tmux below 3.0 has not been tried.

## Layout

- The first pane takes 40% of the session's pane: to the right if that pane is wide, else below. iTerm2 cannot size panes.
- Later panes split the largest agent pane in half, along its longer side.
- A new pane takes the place of a finished one when there is one. A failed pane is never reused.
- No pane is smaller than 45 columns by 10 rows. When the window is full, a new pane waits for one to finish.
- Focus never moves, and a subagent never waits for its pane.

## What a pane shows

The same view Claude Code gives of a subagent: the task, its replies, and between them one dim line summing up its tool calls. A row above the input line shows run time and tokens, and turns into `Done in ...` at the end. A row under it shows where the subagent works, as a statusline would: the directory (a worktree's is written from the session's), the git branch, how many files changed and the commits ahead of and behind its upstream, in colour. It is checked every 5 seconds.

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

Set `detail` to `full` to list each tool call with the start of its result.

## Typing into a pane

The input line at the bottom sends what you type to the subagent as a message. It shows as `> ...` with `(queued)` under it, which turns into `(read)` when the subagent takes the message in, between two of its steps. `(not delivered)` means it did not arrive, and `(not read: the subagent finished first)` that it arrived too late. The input locks once the subagent reports.

Ctrl+V pastes the image on the clipboard: it shows as `[Image #1]` in the line and is sent with it. So does an image file's path, which is what some terminals paste for a copied image and what dropping a file types. In Rex, kitty and Ghostty (not under tmux) a thumbnail of each image is drawn under the sent line. A message is plain text, so the image goes as a file in the session's cache folder, which the subagent opens with its Read tool (it may ask for permission to read it). It needs macOS, or `wl-paste` or `xclip` elsewhere.

Typing needs `perl`; without it the pane only follows the log.

## When panes close

| Subagent | Pane |
| --- | --- |
| `completed` or `stopped` | Closes 20 seconds later |
| `failed` | Stays until you close it |
| Teammate ends a turn | Shows `✓ idle`, closes 20 seconds later; a message that wakes it opens a fresh pane |
| Session ends | The remaining panes close |

A forked skill's subagent (such as the reviewer `/code-review` starts) gets its pane at its first tool call, headed by the skill's name and prompt.

## Options

| Option | Values |
| --- | --- |
| `panes` | `on` (default), `off` |
| `detail` | `summary` (default), `full` |

`SUBAGENT_PANES=off` in the environment also turns the mod off. Changing an option reloads the mod; panes already open are left for you to close.

## Troubleshooting

When a pane does not open, the reason is in `~/.cache/claude-subagent-panes/<session id>/why.txt`: one line per opening, with the terminal calls that failed. Logs live in the same folder and are removed when the session ends.

## Development

`bash scripts/check.sh` validates and tests the mod and its viewer (CI runs it on macOS).

## Licence

Apache-2.0, see `LICENSE`.
