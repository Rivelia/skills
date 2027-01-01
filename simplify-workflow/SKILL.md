---
name: simplify-workflow
description: Strip comments with the no-comments workflow and apply its MUST KILL flags and constraints through a judge, loop simplification rounds (find, judge, apply) over a scope (uncommitted | branch | unpushed | codebase | a commit to start from) via a Workflow until fresh finders come up empty, commit, then strip the comments the appliers wrote.
argument-hint: "<uncommitted|branch|unpushed|codebase|commit> [model effort]"
disable-model-invocation: true
---

One Workflow, [simplify.mjs](simplify.mjs), does all of it, lists the files itself and commits what it changes. Running it needs nothing from inside the script.

## Steps

1. **Resolve the arguments**: a scope, then optionally a model with its effort (`low`, `medium`, `high`, `xhigh`, `max`). Without a scope, when an argument makes no sense, or when a model comes without an effort, ask the user and stop: the pairing is theirs to choose. The scope is a name below, or a commit-ish where the work starts (the `since` scope). The override drives the finders and appliers; the judges, the fix-up and the comment passes keep their models.

   `base` is the commit bounding the diff:
   - `uncommitted`: `git rev-parse HEAD`.
   - `branch`: `git merge-base HEAD "$(git symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null || echo main)"`.
   - `unpushed`: `git merge-base HEAD @{upstream}`; without an upstream, ask which remote ref bounds the work.
   - `since`: the sha the commit-ish resolves to, which must be an ancestor of HEAD.
   - `codebase`: none.

   Files only moved, with no edit, are left out of the diff scopes.

2. **Describe the project**. `pruneExts` is required; omit the others when you cannot find or trust them.
   - `checkCmd`: one non-interactive command for the whole project, preferably typecheck `&&` tests, never a watch mode. Confirm it exists; do not run it, the workflow does when it needs to.
   - `pruneExts`: the repo's source extensions that carry comments, e.g. `[".ts", ".svelte"]`, whatever the diff holds.
   - `excludePattern`, only when the default lets build output, generated or vendored code of this repo through (for `codebase`, look at the top-level directories and `.gitattributes`): a JavaScript regex that replaces `DEFAULT_EXCLUDE` in `simplify.mjs`, so start from it.

3. **Commit the user's work**, once `base` is resolved: the workflow commits or discards what is uncommitted. If `git status --porcelain -uall` prints anything, first look at the untracked files. When one looks like a secret or a scratch file (`.env*`, a key, credentials, a `tmp` or `scratch` name), list them, ask the user and stop; what they want kept out goes in `.gitignore`, `.git/info/exclude` or out of the tree. Then `git add -A` and `git commit -m "wip: work in progress before simplify"`, with no trailers. That commit is `W`. Launch only once that status prints nothing.

4. **Locate the scripts**: `simplify.mjs` beside this file, `no-comments.mjs` in the sibling `no-comments` folder. Resolve them with `readlink -f`. If one is missing, name the skill to install and stop.

5. **Launch** with real JSON arrays:

   ```
   Workflow({
     scriptPath: "<simplify.mjs>",
     args: { scope, root: "<absolute project root>", base, pruneExts, noCommentsScript: "<no-comments.mjs>", excludePattern, checkCmd, model, effort }
   })
   ```

   If the run dies (a session limit, a killed task), never resume it with `resumeFromRunId`: relaunch it with the same arguments and the `base` of the launch args in its `journal.jsonl`, since `uncommitted` or `HEAD~3` would now point into its commits. Show the user anything it left uncommitted before step 3 commits it. If its opening comment pass committed but simplify did not, the flags and constraints that pass found are unapplied and their comments gone: list them to the user from its audit agents' results in the journal.

6. **Repair** what you can of `unresolvedCheckFailures`, in the files the workflow touched, and commit it. Then **report** by [REPORT.md](REPORT.md). Name `W` when step 3 made one. End with the final HEAD and the command that goes on: `/simplify-workflow <sha>` when it `converged`, dropped no batch and left `git status` clean, else `/simplify-workflow <base>` (or `codebase`), which covers the whole scope again.
