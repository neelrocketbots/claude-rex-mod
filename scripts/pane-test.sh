#!/usr/bin/env bash
# Runs the viewer (bin/pane.pl) under a pty 45 columns wide and feeds it a group line that
# grows past the width, then a typed message whose (queued) line turns into (read) further up.
# A footer (branch and directory) arrives once and then changes. The viewer may clear the screen
# at its start and once more when the footer takes its row: a clear for each update is the flicker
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
printf 'Inspect coupon.js\nhaiku-5-5\n\n\xe2\x94\x83 Count the lines.\n\n\002where .worktrees/coupon-fix-with-a-long-name-that-loses-its-start  \xe2\x8e\x87 main\n' >> "$log"
for text in 'Ran 1 shell command' 'Ran 2 shell commands, read 2 files, searched for 1 pattern' \
  'Ran 2 shell commands, read 3 files, searched for 1 pattern' 'Ran 2 shell commands, read 4 files, searched for 2 patterns' 'Ran 3 shell commands'; do
  printf '\001g1   %s\n' "$text" >> "$log"; sleep 0.3
done
printf '\n> stop after this file\n\001m1   (queued)\n\n\xe2\x8f\xba Still working.\n' >> "$log"; sleep 0.3
printf '\002where .worktrees/coupon  \xe2\x8e\x87 main \xc2\xb12\n\001m1   (read)\nEND\n' >> "$log"; sleep 0.4
pkill -TERM -P $pid 2>/dev/null; sleep 0.3; kill $pid 2>/dev/null; wait 2>/dev/null
clears=$(perl -0777 -ne 'my $n = () = /\e\[2J/g; print $n' "$tmp/out")
grep -q 'read 4 files' "$tmp/out" && grep -q END "$tmp/out" && grep -q '(queued)' "$tmp/out" && grep -q '(read)' "$tmp/out" && grep -q '\.worktrees/coupon.*main.*33m[^a-z]*2' "$tmp/out" && grep -q 'loses-its-start' "$tmp/out" && ! grep -q 'coupon-fix-with' "$tmp/out" || { echo "pane: FAILED (the viewer did not show the log)"; exit 1; }
[ "$clears" = 2 ] || { echo "pane: FAILED ($clears screen clears, expected 2)"; exit 1; }
# Every update is written whole, as one synchronized update, so no row is seen half drawn.
loose=$(perl -0777 -ne 's/\e\[\?2026h.*?\e\[\?2026l//gs; s/\e\[r\e\[\d+;1H\e\[2K\z//; s/\^D\x08\x08//g; print length($_)' "$tmp/out")
[ "$loose" = 0 ] || { echo "pane: FAILED ($loose bytes drawn outside a synchronized update)"; exit 1; }
# Ctrl+V: the clipboard's image (a stand-in command's here) is saved beside the inbox, marked in the line and sent with it;
# one whose mark was deleted again is dropped. An image file's path in the line is marked and copied the same way.
printf 'Shots\nhaiku-5-5\n\n> [Image #7] see\n' > "$tmp/log2"
perl -MMIME::Base64 -e 'print decode_base64("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==")' > "$tmp/a.img7.png"
printf 'printf PNG > "$1"\n' > "$tmp/clip.sh"; mkdir "$tmp/my shots"; printf JPG > "$tmp/my shots/pic.JPG"
cmd="stty cols 45 rows 14; SUBAGENT_PANES_IMAGES=on SUBAGENT_PANES_PASTE='sh $tmp/clip.sh' exec perl subagent-panes/bin/pane.pl $tmp/log2 $tmp/a.in tester"
feed() { sleep 0.8; printf '\026'; sleep 0.3; printf '\177\026'; sleep 0.3; printf 'look %s/my\\ shots/pic.JPG /no/such.png\r' "$tmp"; sleep 0.8; }
if script -q -F /dev/null true >/dev/null 2>&1; then feed | script -q -F "$tmp/out2" sh -c "$cmd" >/dev/null 2>&1 &
else feed | script -q -f -c "$cmd" "$tmp/out2" >/dev/null 2>&1 & fi
pid=$!
sleep 2.6
pkill -TERM -P $pid 2>/dev/null; sleep 0.3; kill $pid 2>/dev/null; wait 2>/dev/null
want=$(printf '[Image #2] look [Image #3] /no/such.png\037%s/a.img2.png\037%s/a.img3.jpg' "$tmp" "$tmp")
[ "$(cat "$tmp/a.in" 2>/dev/null)" = "$want" ] && [ -s "$tmp/a.img2.png" ] && [ ! -e "$tmp/a.img1.png" ] && [ "$(cat "$tmp/a.img3.jpg" 2>/dev/null)" = JPG ] && [ -s "$tmp/my shots/pic.JPG" ] || { echo "pane: FAILED (a pasted image was not sent with its line)"; exit 1; }
# A sent line that names an image has its thumbnail under it, in the kitty graphics protocol: sent under the image's
# number, and shown by rows of the placeholder character in that number's colour.
grep -q '_Ga=T,U=1,i=7,c=6,r=3,f=100,q=2,m=0;iVBOR' "$tmp/out2" && [ "$(perl -0777 -ne 'my $n = () = /\e\[38;5;7m\xf4\x8e\xbb\xae/g; print $n' "$tmp/out2")" -ge 3 ] || { echo "pane: FAILED (no thumbnail under a line that names an image)"; exit 1; }
echo "pane: ok"
