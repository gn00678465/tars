#!/bin/sh
# Runs TLC on the voice-drafts models: VoiceDrafts.tla (drafts and voice sessions) and Turns.tla
# (each conversation's turn wait). Each design must pass every rule, and cc8c698, aa3e8c1, each
# fault of 2b98f6a and c937fa5, and each broken variant must fail the rule named in its cfg
# (variants/turns-*.cfg are Turns.tla's). Exit 0 only when all of that holds. TLC runs on at most
# four workers in an 8 GB heap, so the machine stays usable.
#   TLA_JAVA       a java binary, 11 or later
#   TLA2TOOLS_JAR  tla2tools.jar of tlaplus v1.7.4
#   $1             "design" to run only the designs (a quick recheck after a change), "turns" to
#                  run only Turns.tla's design and variants
set -u
: "${TLA_JAVA:?set TLA_JAVA to a java binary (Java 11 or later)}"
: "${TLA2TOOLS_JAR:?set TLA2TOOLS_JAR to tla2tools.jar of tlaplus v1.7.4}"
[ -x "$TLA_JAVA" ] || { echo "TLA_JAVA=$TLA_JAVA is not an executable" >&2; exit 2; }
[ -f "$TLA2TOOLS_JAR" ] || { echo "TLA2TOOLS_JAR=$TLA2TOOLS_JAR does not exist" >&2; exit 2; }

here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d "${TMPDIR:-/tmp}/voice-drafts.XXXXXX") || exit 2
trap 'rm -rf "$work"' EXIT
cp "$here/VoiceDrafts.tla" "$here/Turns.tla" "$work/"

# A broken variant runs on one worker, so its counterexample is a shortest one.
tlc() {
  cp "$1" "$work/run.cfg"
  (cd "$work" && "$TLA_JAVA" -Xmx8g -XX:+UseParallelGC -cp "$TLA2TOOLS_JAR" tlc2.TLC \
    -workers "$2" -metadir "$work/states" -cleanup -config run.cfg "$3" 2>&1)
}

failed=0
modules="Turns VoiceDrafts"
[ "${1:-}" = turns ] && modules=Turns
for module in $modules; do
  echo "== $module design: every rule must hold"
  out=$(tlc "$here/$module.cfg" 4 "$module.tla")
  echo "$out" | grep -E "states generated|No error|Invariant .* is violated|Error:" | sed 's/^/  /'
  if echo "$out" | grep -q "Model checking completed. No error has been found."; then
    echo "PASS $module design"
  else
    echo "$out"
    echo "FAIL $module design"
    failed=1
  fi
done
[ "${1:-}" = design ] && exit $failed

for cfg in "$here"/variants/*.cfg; do
  name=$(basename "$cfg" .cfg)
  rule=$(sed -n '/^INVARIANTS/{n;p;}' "$cfg" | tr -d ' ')
  case $name in turns-*) module=Turns.tla ;; *) module=VoiceDrafts.tla ;; esac
  [ "${1:-}" = turns ] && [ "$module" != Turns.tla ] && continue
  out=$(tlc "$cfg" 1 "$module")
  if echo "$out" | grep -q "Invariant $rule is violated"; then
    echo "PASS $name breaks $rule"
    echo "$out" | sed -n '/is violated/,/states generated/p' | grep -E "^State [0-9]+: <|is violated" | sed 's/^/  /'
  else
    echo "$out" | tail -20
    echo "FAIL $name: $rule was not violated"
    failed=1
  fi
done
exit $failed
