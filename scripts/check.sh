#!/usr/bin/env bash
# Validate and test every unit under units/. Exits 1 if any unit fails.
cd "$(dirname "$0")/.." || exit 1
total=0
failed=0
for dir in units/*/; do
  dir=${dir%/}
  total=$((total + 1))
  bad=""
  vout=$(claude plugin validate "$dir" 2>&1); vcode=$?
  tout=$(claude plugin test "$dir" 2>&1); tcode=$?
  if [ $vcode -ne 0 ] || printf '%s\n' "$vout" | grep -Eq 'error TS'; then bad="validate"; fi
  if [ $tcode -ne 0 ] || printf '%s\n' "$tout" | grep -Eq '^\(fail\)|^ *[1-9][0-9]* fail'; then bad="${bad:+$bad, }test"; fi
  if [ -n "$bad" ]; then
    failed=$((failed + 1))
    echo "FAIL $dir ($bad)"
    [[ "$bad" == *validate* ]] && printf '%s\n' "$vout"
    [[ "$bad" == *test* ]] && printf '%s\n' "$tout"
  else
    echo "ok   $dir"
  fi
done
echo "$total units, $failed failed"
[ "$failed" -eq 0 ]
