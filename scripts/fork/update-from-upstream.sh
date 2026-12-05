#!/usr/bin/env bash
# fork: merge upstream into this fork and redo everything generated.
#   scripts/fork/update-from-upstream.sh [ref]       fetch and merge (default upstream/main)
#   scripts/fork/update-from-upstream.sh --continue  after resolving real conflicts by hand
# Generated files (i18n catalogs, route tree) are taken from upstream and rebuilt, so only
# real code conflicts stop the run. Nothing is pushed.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
[ -f "$HOME/.config/vite-plus/env" ] && . "$HOME/.config/vite-plus/env"

REF=upstream/main
CONTINUE=0
case "${1:-}" in
  --continue) CONTINUE=1 ;;
  "") ;;
  *) REF=$1 ;;
esac

step() { printf '\n== %s\n' "$*"; }

if [ "$CONTINUE" = 0 ]; then
  if ! git diff --quiet || ! git diff --cached --quiet; then
    echo "Working tree is not clean; commit or stash first." >&2
    exit 1
  fi
  git remote get-url upstream >/dev/null 2>&1 ||
    git remote add upstream https://github.com/pingdotgg/t3code.git
  step "fetch upstream"
  git fetch upstream
  step "merge $REF ($(git rev-list --count HEAD.."$REF") new upstream commits)"
  git merge --no-ff --no-commit "$REF" || true
else
  git rev-parse -q --verify MERGE_HEAD >/dev/null || { echo "No merge in progress." >&2; exit 1; }
  REF=$(git rev-parse MERGE_HEAD)
fi

# Generated files: take upstream's, they are rebuilt below.
BUDGET=apps/server/src/provider/agentContextBudget.json
for file in $(git diff --name-only --diff-filter=U); do
  case "$file" in
    apps/*/src/i18n/translations/*.json | apps/web/src/routeTree.gen.ts)
      git checkout --theirs -- "$file" && git add -- "$file" ;;
    "$BUDGET")
      # Upstream's numbers plus what the fork's MCP tools add on top of them.
      node -e '
        const [base, ours, theirs] = process.argv.slice(1).map((text) => JSON.parse(text));
        const merged = Object.fromEntries(
          Object.entries(theirs).map(([key, value]) => [key, value + (ours[key] ?? 0) - (base[key] ?? 0)]),
        );
        process.stdout.write(`${JSON.stringify(merged, null, 2)}\n`);
      ' "$(git show ":1:$file")" "$(git show ":2:$file")" "$(git show ":3:$file")" > "$file.merged"
      mv "$file.merged" "$file" && git add -- "$file" ;;
  esac
done

conflicts=$(git diff --name-only --diff-filter=U)
if [ -n "$conflicts" ]; then
  echo
  echo "Real conflicts to resolve by hand (fork code is marked '// fork:'):"
  echo "$conflicts" | sed 's/^/  /'
  echo
  echo "Resolve them, 'git add' the files, then run: $0 --continue"
  exit 1
fi

step "install"
vp install
step "route tree"
node scripts/fork/generate-routes.ts
step "i18n catalogs"
(cd apps/web && vp run i18n:generate)
node scripts/fork/i18n-merge.ts "$REF"
vp run i18n:check

step "commit the merge"
git add -A
git commit --no-edit -q
git log --oneline -1

# After the commit the merge base is upstream itself, so this checks the fork's own changes.
step "checks: everything the fork changes against upstream"
if ! vp run check:changed "$REF"; then
  echo >&2
  echo "Checks failed. The merge is committed: fix and commit on top," >&2
  echo "or undo it with: git reset --hard ORIG_HEAD" >&2
  exit 1
fi
echo
echo "Merged and checked. Not pushed: git push origin $(git branch --show-current)"
