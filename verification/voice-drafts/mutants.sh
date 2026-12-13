#!/bin/sh
# Runs the voice-drafts oracles (apps/web/src/verification) on each mutant in mutants/ and on the
# archive (cc8c698) and attempt 3's first round (aa3e8c1), and says which laws reject it. Every one must be rejected: a survivor is a
# gap in the oracles. Exits 0 only when each is rejected by the law its name starts with.
set -u
here=$(cd "$(dirname "$0")" && pwd)
status=0
judge() {
  name=$1
  want=$2
  rev=$3
  out=$(mktemp "${TMPDIR:-/tmp}/voice-mutant.XXXXXX")
  "$here/against.sh" "$rev" src/verification > "$out" 2>&1
  code=$?
  laws=$(grep -E '^ FAIL ' "$out" | sed -E 's/.*test\.tsx > (V[0-9]) [^>]*> .*/\1/' | sort -u | tr '\n' ' ')
  if [ "$code" -eq 0 ]; then
    echo "SURVIVED $name"
    status=1
  elif printf '%s' "$laws" | grep -q "$want"; then
    echo "KILLED $name by: $laws"
  else
    echo "WRONG $name: want $want, rejected by: ${laws:-none (exit $code)}"
    status=1
  fi
  grep -E '^(Counterexample|Difference):' "$out" | head -4 | sed 's/^/  /'
  rm -f "$out"
}
for p in "$here"/mutants/*.patch; do
  name=$(basename "$p" .patch)
  judge "$name" "${name%%-*}" "patch:$p"
done
judge archive-cc8c698 "V3" archive/01-voice-stream-attempt2
judge a3r1-aa3e8c1 "V4" aa3e8c1
exit $status
