#!/usr/bin/env bash
# Runs the viewer (bin/pane.pl) under a pty 45 columns wide and feeds it a group line that
# grows past the width, then a typed message whose (queued) line turns into (read) further up.
# The viewer may clear the screen once, at its start: a clear for each update is the flicker
# this guards against. Exits 1 on a failure.
cd "$(dirname "$0")/.." || exit 1
command -v perl >/dev/null 2>&1 && command -v script >/dev/null 2>&1 || { echo "pane: skipped (needs perl and script)"; exit 0; }
tmp=$(mktemp -d "${TMPDIR:-.}/pane-test.XXXXXX") || exit 1
trap 'rm -rf "$tmp"' EXIT
log=$tmp/log; : > "$log"
cmd="stty cols 45 rows 14; exec perl subagent-panes/bin/pane.pl $log $tmp/inbox tester"
if script -q -F /dev/null true >/dev/null 2>&1; then script -q -F "$tmp/out" sh -c "$cmd" </dev/null >/dev/null 2>&1 &
else script -q -f -c "$cmd" "$tmp/out" </dev/null >/dev/null 2>&1 & fi
pid=$!
sleep 0.5
printf 'Inspect coupon.js\nhaiku-5-5\n\n\xe2\x94\x83 Count the lines.\n\n' >> "$log"
for text in 'Ran 1 shell command' 'Ran 2 shell commands, read 2 files, searched for 1 pattern' \
  'Ran 2 shell commands, read 3 files, searched for 1 pattern' 'Ran 2 shell commands, read 4 files, searched for 2 patterns' 'Ran 3 shell commands'; do
  printf '\001g1   %s\n' "$text" >> "$log"; sleep 0.3
done
printf '\n> stop after this file\n\001m1   (queued)\n\n\xe2\x8f\xba Still working.\n' >> "$log"; sleep 0.3
printf '\001m1   (read)\nEND\n' >> "$log"; sleep 0.4
pkill -TERM -P $pid 2>/dev/null; sleep 0.3; kill $pid 2>/dev/null; wait 2>/dev/null
clears=$(perl -0777 -ne 'my $n = () = /\e\[2J/g; print $n' "$tmp/out")
grep -q 'read 4 files' "$tmp/out" && grep -q END "$tmp/out" && grep -q '(queued)' "$tmp/out" && grep -q '(read)' "$tmp/out" || { echo "pane: FAILED (the viewer did not show the log)"; exit 1; }
[ "$clears" = 1 ] || { echo "pane: FAILED ($clears screen clears, expected 1)"; exit 1; }
# Every update is written whole, as one synchronized update, so no row is seen half drawn.
loose=$(perl -0777 -ne 's/\e\[\?2026h.*?\e\[\?2026l//gs; s/\e\[r\e\[\d+;1H\e\[2K\z//; s/\^D\x08\x08//g; print length($_)' "$tmp/out")
[ "$loose" = 0 ] || { echo "pane: FAILED ($loose bytes drawn outside a synchronized update)"; exit 1; }
echo "pane: ok"
