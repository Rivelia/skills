---
name: babysit
description: Takes GitLab MRs to merged. For each MR it runs merge-ready-workflow branch, pushes, marks it ready, approves it, sets a squash auto-merge with a Changelog trailer, and watches it until merged, fixing failures on the way. With no argument it babysits the current branch's MR.
argument-hint: "[<MR> ...]"
disable-model-invocation: true
---

# Babysit

You are done when every MR is merged, by a squash commit carrying its `Changelog:` trailer and with its source branch deleted, or **held** on a question you asked the user. A held MR leaves the others running.

## 1. Resolve the MRs

Without an argument, take the current branch's MR: `glab mr list --source-branch "$(git branch --show-current)"`. If there is none, or it is closed or merged, say so and drop it.

## 2. Give each MR a worktree

Fetch first. The MR whose source branch is checked out runs in place, fast-forwarded. If it holds uncommitted changes or unpushed commits, ask the user whether they belong in the MR; if not, it gets a worktree too. Any other gets a worktree at `origin/<source_branch>`, set up as AGENTS.md says. Push with `git push origin HEAD:<source_branch>`, after a rebase with `--force-with-lease=<source_branch>:<sha>`, `<sha>` being the remote commit you started from or last pushed. If the harness blocks writing to another worktree, tell the user to start those MRs from a session outside one.

When `detailed_merge_status` is `need_rebase` or `conflict`, first rebase onto the target branch, asking the user about conflicts that take judgement. Then `rebased-files.sh <old base> <old HEAD> <base>`, beside this file, lists the files where the rebase altered the MR's own changes, even without a conflict: restore what should not have gone.

## 3. Run merge-ready on each

Load the `merge-ready-workflow` skill once, for scope `branch`, then launch one Workflow per MR, all at once, each with its own `root`, `loopStart` and `base`, the merge base of HEAD and the MR's `origin/<target_branch>`.

**Hold** the MR and ask the user when:

- `stopReason` is not `converged`, or `possiblyDirty` or `failedStages` is non-empty;
- a `not_fixed` or `reverted` finding needs a design choice, or no later round fixed a medium or higher `agent_failed` one;
- a `MUST KILL` refactor is left for the user, an encoding is unenforced, or the debt review lists a decision.

When the user accepts a `redesign-suggested` proposal: drop the loop commits it `replaces`, implement it on the author's version, measure what it says to revalidate, squash the branch and rerun this step.

Apply a `not_fixed` or `reverted` finding that comes with a concrete plan yourself, and run its checks. Frontend changes get the browser verification of AGENTS.md before the push.

## 4. Push

Push only a HEAD that a review ended on:
- Any later commit, except a lint, formatting or syntax fix that leaves behaviour unchanged, first goes through a merge-ready run whose scope is the reviewed HEAD. Checks do not replace it.
- A later rebase gets [adversarial-review-workflow](../adversarial-review-workflow/SKILL.md) instead, if step 2 lists files: scope `branch`, the `base` of step 3, one dimension holding them. Its `context` adds: compare `git diff <old base> <old HEAD>` with `git diff <base> HEAD`; a change of the MR the rebase dropped is a defect this branch introduces. Hold as in step 3, and on any `finderFailures` or `agent_failed`.

Push with the hooks, never `--no-verify`. A pre-push hook can time out while other workflows load the machine: rerun each failing file alone, and push again when it passes and the diff does not touch it; else fix it.

## 5. Ready, approve, merge

After the push, which can reset approvals, and only if the MR's target has not changed (else back to step 2):

```bash
glab mr update <iid> --ready
glab mr approve <iid> --sha <pushed sha>
glab api --method PUT projects/:id/merge_requests/<iid>/merge -F auto_merge=true -F squash=true -F should_remove_source_branch=true -f sha=<pushed sha> -f squash_commit_message=$'<MR title>\n\nChangelog: <value>'
```

Take the `Changelog:` value from the project's commit doc, else from the title's type: `feat`: `added`, `fix`: `fixed`, `refactor`: `changed`, `perf`: `performance`, else `other`.

## 6. Watch until merged

One background `watch-mr.sh <iid> <pushed sha> <target_branch>` (beside this file) per MR ends on:

- **A failed or canceled pipeline**: read the failed jobs' logs (`glab api projects/:id/jobs/<id>/trace`) and rerun the test locally. Real: fix it and go back to step 4. Flaky: `glab ci retry <job-id>`, or a new MR pipeline, then set the auto-merge again (step 5).
- **`need_rebase` or `conflict`**: rebase as in step 2, then step 4.
- **`moved`**: another session pushed, or the target changed: go back to step 2.
- **`timeout`**: restart the watch while a pipeline runs, else hold the MR on what blocks it.

Once merged, check that the squash commit ends with the trailer and that the source branch is gone from `origin`. Then remove the worktree and branch you created.

## 7. Report

For each MR: what merge-ready found and fixed, by its report rules; what you fixed yourself; each push retry and why; and the squash commit, or the question holding it.
