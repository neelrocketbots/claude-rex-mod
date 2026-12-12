# claude-subagent-mods

Ten small mods for Claude Code. They show what your subagents are doing and let you control them: a live list, a terminal pane for each one, model defaults, cost, alerts and Git worktrees. Each mod is a unit. You install the ones you want, and each works alone unless the table says it needs another.

![A terminal pane following a subagent](docs/images/panes.png)

## Install

In Claude Code:

```
/plugin install <unit> --marketplace neelrocketbots/claude-subagent-mods
```

From a shell:

```
claude plugin install <unit> --marketplace neelrocketbots/claude-subagent-mods
```

The installer then asks two things:

1. Answer `y` to add the marketplace.
2. Pick a scope for the install.

## Units

| Unit | What it does | Needs | Options |
| --- | --- | --- | --- |
| subagent-list | A pane that lists this session's subagents live | | |
| subagent-panes | Opens a terminal pane per subagent and offers pane control to other units | Rex, tmux or iTerm2 | |
| panes-tmux | Puts the panes in tmux splits | subagent-panes | |
| panes-iterm | Puts the panes in iTerm2 splits | subagent-panes | |
| pane-keep | Keeps the pane of a failed subagent open | subagent-panes | `keep` |
| pane-talk | Sends a line typed in a pane to that subagent | subagent-panes | |
| model-tiers | Gives subagents that name no model a default tier | | `default`, `byType` |
| subagent-cost | Shows what the subagents have cost | | `budget` |
| subagent-alerts | Tells you when a subagent finishes or fails | | `toast`, `notify`, `sound` |
| subagent-worktrees | Puts an isolated subagent's worktree under `.worktrees` | Git | `folder` |

## subagent-list

Run `/subagents` to open the pane. It shows state, model, time, tokens and the latest tool calls of each subagent. The status line says how many are running.

## subagent-panes

Opens one pane per subagent. The pane follows the subagent's tool calls and its report. Each log is written to `~/.cache/claude-subagent-panes/<session id>/<agent id>.log`.

The terminal is found from the environment: Rex by `REX_BLOCK`, tmux by `TMUX`, iTerm2 by `TERM_PROGRAM=iTerm.app`. Outside a terminal it runs nothing on the host. Set `SUBAGENT_PANES=off` to turn all panes off.

Panes are watch-only unless pane-talk is installed. Rex panes work with subagent-panes alone. tmux and iTerm2 need panes-tmux or panes-iterm as well.

panes-iterm has not been run against a real iTerm2 yet. It is tested against a fake host only.

## pane-keep

Option `keep`: `failed` (the default) keeps the pane of a failed subagent (a stopped one closes like a completed one), `all` keeps every pane, `none` keeps none.

Run `/subagent-log` to list the kept panes and their logs. Run `/subagent-log clear` to close them and remove the logs. A pane is closed only by the terminal that made it (the same Rex server, tmux server or iTerm2 session); for any other, the logs are removed and the answer says `<title>: pane left open, close it by hand`.

## pane-talk

Type a line in a subagent pane and it reaches that subagent as a message. If the line cannot be delivered, the pane says so.

## model-tiers

- `default`: `haiku`, `sonnet`, `opus` or `inherit`. The default is `sonnet`.
- `byType`: a JSON object of agent type to tier, for example `{"Explore":"haiku"}`.

A spawn that names a model, and a fork, are left alone.

A spawn that names no model also covers agent types whose own definition sets a model: the default replaces it. To keep the model of such a type, list the type as `"inherit"` in `byType`, for example `{"my-reviewer":"inherit"}`.

## subagent-cost

Shows the cost of this session's subagents in the status line. Run `/subagent-cost` for a table.

Option `budget`: a number of US dollars. When the subagents cost more, you get one warning per session. `0` (the default) means no warning.

## subagent-alerts

- `toast`: show a toast when a subagent reports. On by default.
- `notify`: `failed` (the default), `all` or `off`. `failed` raises a notification for each failure and "All subagents finished" when a batch ends. `all` raises one for every report (the last of a batch as "All subagents finished"). `off` raises no notification and no sound at all.
- `sound`: `off` (the default), `Glass`, `Ping` or `Basso`. It plays only together with a notification.

Sound is macOS-only. It plays a system sound with `afplay`.

## subagent-worktrees

Puts the Git worktree of an isolated subagent under the repository's `.worktrees` folder, on an `agent/<name>` branch. It only answers for and removes copies it made itself.

Option `folder`: the folder under the repository root. The default is `.worktrees`.

Add the folder (`.worktrees/` by default) to your repository's ignore file, so Git does not list the worktrees as untracked.

## Requirements

- Claude Code with mods.
- Rex, tmux or iTerm2 for panes.
- macOS for sound.

## Development

```
bash scripts/check.sh
```

This validates and tests every unit under `units/` with `claude plugin validate` and `claude plugin test`. It exits 1 if any unit fails. CI runs it on macOS.

## Licence

Apache-2.0. See `LICENSE`.
