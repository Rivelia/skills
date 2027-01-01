#!/usr/bin/env bash
# Usage, from the repository: watch-mr.sh <iid> <pushed sha> <target branch>
# Polls an MR for an hour and prints what it became once that calls for an action.
for _ in $(seq 1 120); do
  s=$(glab mr view "$1" -F json | jq -r --arg sha "$2" --arg target "$3" 'if .state == "opened" and (.sha != $sha or .target_branch != $target) then "moved" else "\(.state) \(.head_pipeline.status) \(.detailed_merge_status)" end')
  case "$s" in moved|merged*|closed*|*failed*|*canceled*|*need_rebase*|*conflict*) echo "$s"; exit 0;; esac
  sleep 30
done
echo "timeout: $s"
