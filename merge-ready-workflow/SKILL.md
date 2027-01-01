---
name: merge-ready-workflow
description: Takes a scope (uncommitted | branch | unpushed | codebase | a commit to start from) to a mergeable state. Strips its comments, repeats adversarial code review until a round fixes too little to justify another, simplifies it and reviews the refactors. Use only when the user explicitly asks.
argument-hint: "<uncommitted|branch|unpushed|codebase|commit> [model]"
hide-from-subagents: true
---

One Workflow, [merge-ready.mjs](merge-ready.mjs), does all of it and commits every change it makes. It launches [review.mjs](../adversarial-review-workflow/review.mjs), [simplify.mjs](../simplify-workflow/simplify.mjs) and [no-comments.mjs](../no-comments/no-comments.mjs) from the sibling skills, so all three must be installed. Running it needs nothing from inside the scripts.

## Steps

1. **Resolve the arguments**: a scope, then an optional model name. Without a scope, or when an argument makes no sense, ask the user and stop. The scope is a name below, or a commit-ish where the work starts (the `since` scope). The model runs the scout, the implementers and appliers and the comment passes' fix stage, which otherwise run on Opus.

   `base` is the commit bounding the diff:
   - `uncommitted`: `git rev-parse HEAD`.
   - `branch`: `git merge-base HEAD "$(git symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null || git rev-parse --verify -q --abbrev-ref origin/main || echo main)"`.
   - `unpushed`: `git merge-base HEAD @{upstream}`; without an upstream, ask which remote ref bounds the work.
   - `since`: the sha the commit-ish resolves to, which must be an ancestor of HEAD.
   - `codebase`: none.

   Files only moved, with no edit, are left out of the diff scopes.

2. **Commit the user's work**, once `base` is resolved: every stage commits or discards what is uncommitted. If `git status --porcelain -uall` prints anything, first look at the untracked files. When one looks like a secret or a scratch file (`.env*`, a key, credentials, a `tmp` or `scratch` name), list them, ask the user and stop; what they want kept out goes in `.gitignore`, `.git/info/exclude` or out of the tree. Then `git add -A` and `git commit -m "wip: work in progress before merge-ready"`, with no trailers. That commit is `W`. Launch only once that status prints nothing.

   `loopStart` is now `git rev-parse HEAD`: later commits are the run's, earlier ones the author's. Omit it for `codebase`.

3. **Locate the four scripts**: `merge-ready.mjs` beside this file, the others in the sibling folders `adversarial-review-workflow`, `simplify-workflow` and `no-comments`. Resolve them with `readlink -f`. If one is missing, name the skill to install and stop.

4. **Describe the project.**
   - `context`: the stack, where the agent docs, ADRs and domain docs live, and the commit-message convention. Never a guess about the diff's risks: every finder would read it and bring it back as a finding.
   - `intent`: what the user told you the diff deliberately does, verbatim. The agents read the author's commit messages themselves.
   - `checks`, one string: the typecheck, lint and per-file test commands an agent runs on what it touched, never a watch mode. Confirm each exists.
   - `checkCmd`: one non-interactive command for the whole project, preferably typecheck `&&` tests. Confirm it exists; do not run it, the workflow does when it needs to.
   - `pruneExts`: the repo's source extensions that carry comments, e.g. `[".ts", ".svelte"]`, whatever the diff holds.
   - `excludePattern`, only when the default lets build output, generated or vendored code of this repo through: a JavaScript regex that replaces `DEFAULT_EXCLUDE` in `simplify.mjs`, so start from it.

   `context` and `pruneExts` are required; omit anything else you cannot find or trust.

5. **Launch**, with `pruneExts` a real JSON array and never a file list:

   ```
   Workflow({
     scriptPath: "<merge-ready.mjs>",
     args: { scope, root: "<absolute project root>", base, loopStart, reviewScript: "<review.mjs>", simplifyScript: "<simplify.mjs>", noCommentsScript: "<no-comments.mjs>", context, intent, checks, checkCmd, pruneExts, excludePattern, model }
   })
   ```

   If the run dies (a session limit, a killed task), never resume it with `resumeFromRunId`: relaunch it by [RELAUNCH.md](RELAUNCH.md).

6. **Report** by [REPORT.md](REPORT.md).
