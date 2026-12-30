#!/usr/bin/env bash
# After a pull request is merged, update its base branch and delete its branch.
# Whatever is still in use or not merged is kept, with the reason printed.
set -euo pipefail

die() {
  echo "error: $*" >&2
  exit 1
}

[ $# -eq 1 ] || die "usage: clean-up.sh <merged-branch>"
branch="$1"

cd "$(git rev-parse --show-toplevel)"
[ "$(git rev-parse --absolute-git-dir)" = "$(cd "$(git rev-parse --git-common-dir)" && pwd -P)" ] ||
  die "run this in the main checkout, not in a worktree"

pr="$(gh pr view "$branch" --json state,baseRefName,isCrossRepository \
  --jq '[.state, .baseRefName, .isCrossRepository] | @tsv')" || die "no pull request found for '$branch'"
IFS=$'\t' read -r state base from_fork <<<"$pr"
[ "$state" = MERGED ] || die "the pull request for '$branch' is $state, not MERGED"
[ "$branch" != "$base" ] || die "'$branch' is the base branch"

git fetch --quiet --prune origin
merged() { git merge-base --is-ancestor "$1" "refs/remotes/origin/$base"; }

# 1. Update the local base branch, leaving the merged branch if it is checked out here.
if [ "$(git branch --show-current)" = "$branch" ]; then
  if [ -z "$(git status --porcelain)" ]; then
    git switch --quiet "$base"
  else
    echo "kept: checkout of $branch (uncommitted changes)"
  fi
fi
if [ "$(git branch --show-current)" = "$base" ]; then
  update=(git merge --quiet --ff-only "refs/remotes/origin/$base")
else
  update=(git fetch --quiet origin "$base:$base")
fi
if "${update[@]}"; then
  echo "updated: $base"
else
  echo "kept: $base (cannot be fast-forwarded, see above)"
fi

# 2. Keep the branch everywhere while another open pull request needs it.
open="$({ gh pr list --base "$branch" --json number --jq '.[].number'
  gh pr list --head "$branch" --json number --jq '.[].number'; } | sort -u | paste -sd ' ' -)"
if [ -n "$open" ]; then
  echo "kept: $branch (used by open pull requests: $open)"
  exit 0
fi

# 3. Delete the local branch.
if ! git show-ref --verify --quiet "refs/heads/$branch"; then
  echo "absent: local $branch"
elif grep -Fxq "branch refs/heads/$branch" <<<"$(git worktree list --porcelain)"; then
  echo "kept: local $branch (checked out)"
elif ! merged "refs/heads/$branch"; then
  echo "kept: local $branch (has commits that are not in $base)"
else
  git branch --quiet -D "$branch"
  echo "deleted: local $branch"
fi

# 4. Delete the remote branch.
if [ "$from_fork" = true ]; then
  echo "kept: remote $branch (belongs to a fork)"
elif ! git show-ref --verify --quiet "refs/remotes/origin/$branch"; then
  echo "absent: remote $branch"
elif ! merged "refs/remotes/origin/$branch"; then
  echo "kept: remote $branch (has commits that are not in $base)"
else
  # The lease keeps the branch if somebody pushed to it since the fetch.
  git push --quiet --force-with-lease="$branch:$(git rev-parse "refs/remotes/origin/$branch")" origin ":refs/heads/$branch"
  echo "deleted: remote $branch"
fi
