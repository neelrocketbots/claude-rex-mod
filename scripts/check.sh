#!/usr/bin/env bash
# Validate and test the subagent-panes mod. Exits 1 on a failure.
cd "$(dirname "$0")/.." || exit 1
dir=subagent-panes
bad=""
vout=$(claude plugin validate "$dir" 2>&1); vcode=$?
tout=$(claude plugin test "$dir" 2>&1); tcode=$?
if [ $vcode -ne 0 ] || printf '%s\n' "$vout" | grep -Eq 'error TS'; then bad="validate"; fi
if [ $tcode -ne 0 ] || printf '%s\n' "$tout" | grep -Eq '^\(fail\)|^ *[1-9][0-9]* fail'; then bad="${bad:+$bad, }test"; fi
if [ -n "$bad" ]; then
  [[ "$bad" == *validate* ]] && printf '%s\n' "$vout"
  [[ "$bad" == *test* ]] && printf '%s\n' "$tout"
  echo "subagent-panes: FAILED"
  exit 1
fi
echo "subagent-panes: ok"
