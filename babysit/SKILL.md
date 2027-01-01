---
name: babysit
description: Takes GitLab MRs to merged. For each MR it runs merge-ready-workflow branch, pushes, marks it ready, approves it, sets a squash auto-merge with a Changelog trailer, and watches it until merged, fixing failures on the way. With no argument it babysits the current branch's MR.
argument-hint: "[<MR> ...]"
disable-model-invocation: true
---

# Babysit

You are done when every MR is merged, by a squash commit carrying its `Changelog:` trailer and with its source branch deleted, or **held** on a question you asked the user. A held MR leaves the others running.

## 1. Resolve the MRs

An argument is an MR: `!988`, `988` or its URL. Without one, take the MR of the current branch: `glab mr list --source-branch "$(git branch --show-current)"`. If there is none, or it is closed or merged, or its source or target project is not `origin`'s, say so and drop it.

## 2. Give each MR a worktree

Fetch first. The MR whose source branch the session has checked out runs in place, fast-forwarded to `origin/<source_branch>`, where another session may have pushed. When it holds uncommitted changes or unpushed commits, first ask the user whether they belong in the MR, since they would be merged with it. If so, commit them now, by step 2 of the merge-ready skill; if not, that MR gets a worktree too. Any other gets a worktree at `origin/<source_branch>`, on a local branch tracking it, set up with the project's command (AGENTS.md names it); push from it with `git push origin HEAD:<source_branch>`, since another session's worktree may hold the branch, plus `--force-with-lease=<source_branch>:<sha>` after a rebase, `<sha>` being the commit of `origin/<source_branch>` you started from or last pushed, never one a later fetch brought. Some harnesses block a session started in a worktree from writing to another: tell the user to start those MRs from a session without one.

When `detailed_merge_status` is `need_rebase` or `conflict`, first rebase onto the target branch, asking the user about a conflict that needs a judgement call. Then compare the MR's own changes before and after:

```bash
own() { git -c core.quotePath=false diff --default-prefix -U0 --binary --no-renames $1 $2 | awk '/^diff --git / { f = substr($0, length($0) / 2 + 9) } !/^index / { sub(/^@@[^@]*@@/, "@@"); print f "\t" $0 }'; }
diff <(own <old base> <old HEAD>) <(own <base> HEAD) | cut -sf1 | cut -c3- | sort -u
```

It lists the files whose changes the rebase altered. Without a conflict too, git drops what was edited in a merge commit, and skips a commit the target once held. Restore what should not have gone.

## 3. Run merge-ready on each

Load the `merge-ready-workflow` skill once, for scope `branch`, then launch one Workflow per MR, all at once, each with its own worktree as `root`, its `loopStart`, and as `base` the merge base of HEAD and `origin/<target_branch>`, freshly fetched: a stacked MR does not target the default branch. Handle each result as it comes, by the skill's report rules.

**Hold** the MR and ask the user when:

- `stopReason` is not `converged`, or `possiblyDirty` or `failedStages` is non-empty;
- a `not_fixed` or `reverted` finding needs a design choice;
- a medium or higher `agent_failed` finding was fixed by no later round;
- a `MUST KILL` refactor is left for the user, or an encoding is unenforced;
- the debt review lists a decision.

When the user accepts a `redesign-suggested` proposal: drop the loop commits it `replaces`, implement it on the author's version, measure what it says to revalidate, squash the branch, and rerun merge-ready with scope `branch` rather than from the last HEAD, since the rest was reviewed against code the redesign removed.

Apply a `not_fixed` or `reverted` finding that comes with a concrete plan yourself, and run its checks. Frontend changes get the project's browser verification before the push (see AGENTS.md).

## 4. Push

Push only a HEAD that a merge-ready run, or the rebase review below, ended on. Any later commit first goes through a new run whose scope is that HEAD, so it covers only what is unseen: a finding's plan, a change from the user's answer, your own fix to the run's output, a pipeline fix. Read its result as in step 3; checks and browser verification do not replace it. After a rebase, the files step 2 lists get a narrower review instead: follow [adversarial-review-workflow](../adversarial-review-workflow/SKILL.md) with scope `branch`, the `base` of step 3 and a single dimension holding only those files. Add to its `context`, which every agent reads: compare `git diff <old base> <old HEAD>` with `git diff <base> HEAD`, and count a change of the MR that the rebase dropped as a defect this branch introduces, though its diff no longer shows it. Treat its findings as in step 3, and hold on any `possiblyDirty`, `finderFailures` or `agent_failed`. Only two things need no run: a rebase for which step 2 lists none, and a lint, formatting or syntax fix that leaves behaviour unchanged.

Push with the hooks, never `--no-verify`. A pre-push hook running the whole suite can time out while other workflows load the machine: rerun each failing file alone. When it passes and the diff does not touch it, push again, waiting for the load to drop if need be. When it fails alone too, fix it in the MR's worktree.

## 5. Ready, approve, merge

After the push, since a push can reset approvals, and only while the MR still targets the branch you reviewed it against, else start again at step 2:

```bash
glab mr update <iid> --ready
```

```bash
glab mr approve <iid> --sha <pushed sha>
```

```bash
glab api --method PUT projects/:id/merge_requests/<iid>/merge -F auto_merge=true -F squash=true -F should_remove_source_branch=true -f sha=<pushed sha> -f squash_commit_message="$(cat <<'EOF'
<MR title>

Changelog: <value>
EOF
)"
```

Take the `Changelog:` value from the project's commit doc (AGENTS.md names it), else from the title's type: `feat` → `added`, `fix` → `fixed`, `refactor` → `changed`, `perf` → `performance`, anything else → `other`.

## 6. Watch until merged

One background watch per MR:

```bash
for i in $(seq 1 120); do s=$(glab mr view <iid> -F json | jq -r 'if .state == "opened" and (.sha != "<pushed sha>" or .target_branch != "<target_branch>") then "moved" else "\(.state) \(.head_pipeline.status) \(.detailed_merge_status)" end'); case "$s" in moved|merged*|closed*|*failed*|*canceled*|*need_rebase*|*conflict*) echo "$s"; exit 0;; esac; sleep 30; done; echo "timeout: $s"
```

- **Failed or canceled pipeline**: read the failed jobs' logs (`glab ci view`, or `glab api projects/:id/jobs/<id>/trace`) and rerun the test locally to tell a flaky one from a real failure. Flaky: `glab ci retry <job-id>`, or, when the job cannot be retried, a new pipeline with `glab api --method POST projects/:id/merge_requests/<iid>/pipelines`. Then set the auto-merge again (step 5), which the failure cancelled. Real: fix it in the MR's worktree and go back to step 4.
- **`need_rebase` or `conflict`**: rebase as in step 2, then step 4.
- **`moved`**: another session pushed to the branch, or the target changed, as GitLab does to a stacked MR once its parent merges; start again at step 2.
- **`timeout`**: restart the watch while a pipeline runs or the merge is queued. Otherwise hold the MR on what blocks it: an approval, an open thread, a manual job.
- **`closed`**: someone closed it; say so and drop it.

Once merged, check that the message of `squash_commit_sha` ends with the trailer and that `git ls-remote origin refs/heads/<source_branch>` prints nothing. Then remove the worktree and local branch you created for it.

## 7. Report

For each MR: what merge-ready found and fixed, by its report rules; what you fixed yourself; each push retry and why; and the squash commit, or the question it is held on.
