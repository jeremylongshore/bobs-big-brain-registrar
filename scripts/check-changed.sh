#!/usr/bin/env bash
# check-changed: run the tests this change touches; run everything when unsure.
#
# Usage: scripts/check-changed.sh [--print] [--files <path>...]
#   --print   show the selection and the reason, run nothing
#   --files   select for these paths instead of the git diff (implies --print)
#
# Rules, applied to every changed path in this order:
#   1. A path matching IGNORE cannot change a test result and is skipped.
#   2. A path matching FULL, a path outside every workspace package, or any
#      failure to work out the selection means the full suite, with the reason.
#   3. Otherwise the changed packages plus every package that depends on them
#      (pnpm's workspace graph) are tested. Packages import each other through
#      dist/, so the workspace is built first.
#
# A pass is recorded against the exact working tree, so a repeat is instant.
# This narrows a local run only. CI still runs every test on every pull request.
set -euo pipefail

# A git hook exports GIT_DIR, GIT_INDEX_FILE and other variables that bind every
# child git command to this repository. Tests that create their own repositories
# would then commit to and reconfigure this one. Drop them before anything runs.
# Absolute path of this file, taken before any directory change.
SELF="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"

# shellcheck disable=SC2046
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_PREFIX \
  GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES \
  $(git rev-parse --local-env-vars 2>/dev/null || true)

BASE_REF="${CHECK_CHANGED_BASE:-origin/main}"

# Paths that cannot change a test result.
IGNORE='^(000-docs/|docs/|\.beads/|[^/]+\.md$|LICENSE$|NOTICE$|\.gitignore$)'
# Paths whose change can affect any test.
FULL='^(package\.json$|pnpm-lock\.yaml$|pnpm-workspace\.yaml$|\.npmrc$|tsconfig[^/]*\.json$|vitest[^/]*\.ts$|eslint\.config\.[a-z]+$|stryker[^/]*$|\.dependency-cruiser\.cjs$|\.harness-hash|\.policy-hash$|\.github/|\.husky/|scripts/|tests/)'
# A workspace package directory.
PACKAGE_DIR='^((apps|packages)/[^/]+)/'

BUILD_CMD=(pnpm -s build)
FULL_CMD=(pnpm -s test)
NARROW_CMD=(pnpm exec vitest run --passWithNoTests)

say() { printf 'check-changed: %s\n' "$*"; }

cd "$(git rev-parse --show-toplevel)"

mode=run
explicit=0
files=()
while (($#)); do
  case "$1" in
    --print) mode=print ;;
    --files)
      shift
      mode=print
      explicit=1
      files=("$@")
      break
      ;;
    -h | --help)
      sed -n '2,17p' "$SELF" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "check-changed: unknown argument: $1" >&2
      exit 2
      ;;
  esac
  shift
done

full_reason=''
base=''
if ((explicit == 0)); then
  # Each git command is checked: a failed listing must never read as "no change".
  # --no-renames lists both ends of a move, so moving a file into an ignored
  # directory still shows the path it left.
  if ! base="$(git merge-base "$BASE_REF" HEAD 2>/dev/null)"; then
    full_reason="cannot find a merge base with $BASE_REF"
  elif ! tracked="$(git diff --name-only --no-renames "$base" 2>/dev/null)" ||
    ! untracked="$(git ls-files --others --exclude-standard 2>/dev/null)"; then
    full_reason="git could not list the changed files"
  else
    mapfile -t files < <(printf '%s\n%s\n' "$tracked" "$untracked" | sed '/^$/d' | sort -u)
  fi
fi

declare -A changed_pkgs=()
considered=0
for f in "${files[@]}"; do
  [[ -n "$f" ]] || continue
  considered=$((considered + 1))
  if [[ "$f" =~ $IGNORE ]]; then
    continue
  fi
  if [[ "$f" =~ $FULL ]]; then
    full_reason="${full_reason:-$f can affect any test}"
    continue
  fi
  if [[ "$f" =~ $PACKAGE_DIR ]]; then
    changed_pkgs["${BASH_REMATCH[1]}"]=1
    continue
  fi
  full_reason="${full_reason:-$f is outside every workspace package}"
done

selected=()
if [[ -z "$full_reason" ]] && ((${#changed_pkgs[@]} > 0)); then
  filters=()
  for p in "${!changed_pkgs[@]}"; do
    if [[ -f "$p/package.json" ]]; then
      filters+=(--filter "...{./$p}")
    else
      full_reason="${full_reason:-$p has no package.json (a package was added or removed)}"
    fi
  done
  if [[ -z "$full_reason" ]]; then
    if listed="$(pnpm ls -r --depth -1 --json "${filters[@]}" 2>/dev/null | node -e '
      let s = "";
      process.stdin.on("data", (d) => (s += d)).on("end", () => {
        const path = require("node:path");
        const dirs = JSON.parse(s)
          .map((pkg) => path.relative(process.cwd(), pkg.path))
          .filter(Boolean)
          .sort();
        process.stdout.write(dirs.join("\n"));
      });')" && [[ -n "$listed" ]]; then
      mapfile -t selected <<<"$listed"
    else
      full_reason="pnpm could not resolve the workspace graph"
    fi
  fi
fi

if [[ -n "$full_reason" ]]; then
  verdict=full
  detail="$full_reason"
  cmd=("${FULL_CMD[@]}")
elif ((${#selected[@]} > 0)); then
  verdict=narrowed
  detail="${selected[*]}"
  cmd=("${NARROW_CMD[@]}")
  for d in "${selected[@]}"; do cmd+=("$d/"); done
else
  verdict=none
  detail="$considered changed path(s), none can change a test result"
  cmd=()
fi

say "verdict: $verdict"
case "$verdict" in
  full) say "reason: $detail" ;;
  narrowed) say "packages (changed + dependents): $detail" ;;
  none) say "reason: $detail" ;;
esac
if ((${#cmd[@]} > 0)); then
  say "build: ${BUILD_CMD[*]}"
  say "tests: ${cmd[*]}"
fi

[[ "$mode" == print ]] && exit 0

git_common="$(git rev-parse --git-common-dir)"
state_dir="$git_common/check-changed"
log_file="$git_common/check-changed.log"
branch="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo detached)"

record() { # verdict exit detail
  printf '%s\t%s\t%s\t%s\t%s\n' "$(date -u +%FT%TZ)" "$branch" "$1" "$2" "$3" >>"$log_file" 2>/dev/null || true
}

if [[ "$verdict" == none ]]; then
  record none 0 "$detail"
  exit 0
fi

# Key the pass on the exact working tree (tracked, staged and untracked files),
# the base it was selected against and this script.
key=''
tmp_index="$(mktemp)"
if cp "$(git rev-parse --git-path index)" "$tmp_index" 2>/dev/null &&
  GIT_INDEX_FILE="$tmp_index" git add -A . >/dev/null 2>&1 &&
  tree="$(GIT_INDEX_FILE="$tmp_index" git write-tree 2>/dev/null)"; then
  key="$(printf '%s %s %s' "$tree" "$base" "$(git hash-object "$SELF")" | git hash-object --stdin)"
fi
rm -f "$tmp_index"

if [[ -n "$key" && -f "$state_dir/$key" ]]; then
  say "this exact tree already passed ($(cat "$state_dir/$key")); nothing to run"
  record cached 0 "$verdict: $detail"
  exit 0
fi

rc=0
if "${BUILD_CMD[@]}"; then
  "${cmd[@]}" || rc=$?
else
  rc=$?
fi
record "$verdict" "$rc" "$detail"
if ((rc != 0)); then
  say "FAILED (exit $rc)"
  exit "$rc"
fi
if [[ -n "$key" ]]; then
  mkdir -p "$state_dir"
  date -u +%FT%TZ >"$state_dir/$key"
fi
say "passed"
