#!/bin/sh
# Runs web tests against another version of the voice-drafts code: a copy of apps/web whose
# App.tsx, state.ts, Composer.tsx, useVoice.ts and (where REV has it) voice/drafts.ts come from REV (a commit,
# or "patch:FILE" for a diff applied to the current files). Nothing in the checkout changes. Exits with the tests' code.
#   against.sh REV TEST_FILE...
#   against.sh archive/01-voice-stream-attempt2 src/App.reload.test.tsx
set -u
[ $# -ge 2 ] || { echo "usage: against.sh REV|patch:FILE TEST_FILE..." >&2; exit 2; }
rev=$1
shift
root=$(git -C "$(dirname "$0")" rev-parse --show-toplevel) || exit 2
web="$root/apps/web"
work=$(mktemp -d "${TMPDIR:-/tmp}/voice-against.XXXXXX") || exit 2
trap 'rm -rf "$work"' EXIT
cp -R "$web/src" "$web/package.json" "$work/"
ln -s "$web/node_modules" "$work/node_modules"
cat > "$work/vite.config.ts" <<'EOF'
export default {
  resolve: { alias: { "@": `${process.cwd()}/src` } },
  test: { setupFiles: ["src/test-setup.ts"], sequence: { hooks: "list" } },
};
EOF
case $rev in
  patch:*)
    (cd "$work" && patch -p3 --quiet < "${rev#patch:}") || { echo "the patch does not apply" >&2; exit 2; }
    ;;
  *)
    for f in App.tsx state.ts components/Composer.tsx voice/useVoice.ts; do
      git -C "$root" show "$rev:apps/web/src/$f" > "$work/src/$f" || exit 2
    done
    if git -C "$root" cat-file -e "$rev:apps/web/src/voice/drafts.ts" 2>/dev/null; then
      git -C "$root" show "$rev:apps/web/src/voice/drafts.ts" > "$work/src/voice/drafts.ts" || exit 2
    fi
    ;;
esac
cd "$work" && HOME="$work" ./node_modules/.bin/vp test run --maxWorkers=4 "$@"
