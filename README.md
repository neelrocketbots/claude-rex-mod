# subagent-panes

A Claude Code mod that opens a terminal pane for each subagent. The pane follows the subagent's log: a header with its description and model, each tool call as it happens, then its status and report.

![A terminal pane following a subagent](docs/images/panes.png)

## Install

```
claude plugin marketplace add neelrocketbots/claude-subagent-mods
claude plugin install subagent-panes@claude-subagent-mods
```

## Terminals

The mod looks for the innermost terminal first: tmux (`TMUX_PANE`), then iTerm2, then Rex (`REX_BLOCK`). In none of them it does nothing.

- tmux and iTerm2 split beside the session's pane, then beside the last pane they opened.
- Rex splits the session's pane first, then the largest agent pane, along its longer side as drawn. A pane never gets smaller than 45 columns by 10 rows: if it would, no pane opens.

Every call to a terminal is cut off after 3 seconds, so a stuck terminal cannot hold a spawn.

## Typing into a pane

The pane is a small viewer: the log scrolls above, and an input line stays at the bottom. The log shows each tool call, what the subagent says (its replies, trimmed to a dozen lines), and the status. A line you enter is sent to the subagent as a message and shows as `you: ...`, followed by `(not delivered)` if it did not arrive, for instance because the subagent had finished. Once the subagent reports, the input locks.

The viewer needs `perl` (any macOS or Linux has it). Without perl the pane only follows the log and cannot be typed into.

## When panes close

A pane closes 20 seconds after its subagent reports `completed` or `stopped`, and all remaining panes close when the session ends. A pane whose subagent `failed` is never closed by the mod: it stays for you to read and close. Logs live in `~/.cache/claude-subagent-panes/<session id>/` and are removed when the session ends (a failed pane's too).

## Off switches

Either one turns the mod off:

- the `panes` option, `on` (default) or `off`
- the environment variable `SUBAGENT_PANES=off`

## Not tested

- iTerm2 has only run against a fake, never a real iTerm2.
- tmux below 3.0 has not been tried.

## Development

```
bash scripts/check.sh
```

This validates and tests the mod. CI runs it on macOS.

## Licence

Apache-2.0. See `LICENSE`.
