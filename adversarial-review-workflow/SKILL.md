---
name: adversarial-review-workflow
description: Launches an adversarial code review workflow over a scope (uncommitted | branch | unpushed | codebase | a commit to start from), auto-fixing each confirmed finding with its smallest fix unless that fix is an excluded kind.
argument-hint: "<uncommitted|branch|unpushed|codebase|commit> [model]"
disable-model-invocation: true
---

One Workflow, [review.mjs](review.mjs), runs a finder per dimension, skeptics on each finding and implementers that commit the smallest fix. Running it needs nothing from inside the script.

## Steps

1. **Resolve the arguments**: a scope, then an optional model name for the implementers, which otherwise run on the session's. Without a scope, or when an argument makes no sense, ask the user and stop. The scope is a name below, or a commit-ish where the work starts (the `since` scope).

   `base` is the commit bounding the diff:
   - `uncommitted`: `git rev-parse HEAD`.
   - `branch`: `git merge-base HEAD "$(git symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null || git rev-parse --verify -q --abbrev-ref origin/main || echo main)"`.
   - `unpushed`: `git merge-base HEAD @{upstream}`; without an upstream, ask which remote ref bounds the work.
   - `since`: the sha the commit-ish resolves to, which must be an ancestor of HEAD.
   - `codebase`: none.

2. **Commit the user's work**, once `base` is resolved: every stage commits or discards what is uncommitted. If `git status --porcelain -uall` prints anything, first look at the untracked files. When one looks like a secret or a scratch file (`.env*`, a key, credentials, a `tmp` or `scratch` name), list them, ask the user and stop; what they want kept out goes in `.gitignore`, `.git/info/exclude` or out of the tree. Then `git add -A` and `git commit -m "wip: work in progress before adversarial review"`, with no trailers. That commit is `W`. Launch only once that status prints nothing.

3. **Design the dimensions** from the shape of the scope: `git diff --stat <base>`, or for `codebase` the file count per directory. If it is empty, say so and stop. The finders read the hunks themselves.

   Each is `{ key, title, focus, files, production }`: a slice one reviewer can hold in context and attack from one angle, such as a subsystem, a layer, authorization, i18n and docs, or tests and CI. Every changed file belongs to at least one; `dir/` stands for every file in scope under it. `focus` names what to attack: the mechanisms the diff introduces, the invariants it could break, the callers that depend on it. `production` is false, which gets a cheaper finder, only when every file is docs, comments, copy, tests or fixtures, or CI or build configuration; a prompt, skill or doc the product loads is production, and so is anything in doubt. Forty to a hundred changed files took five to nine dimensions in past runs; a small diff may need two.

4. **Describe the project**, omitting what you cannot find or trust.
   - `context`, read by every agent: the stack, where the agent docs, ADRs and domain docs live, and the commit-message convention. Never a guess about the diff's risks: every finder would read it and bring it back as a finding.
   - `authorEnd`: `git rev-parse HEAD`, omitted for `codebase`. The agents read the author's commit messages up to it.
   - `intent`: what the user told you the diff deliberately does, verbatim.
   - `checks`: the typecheck, lint and per-file test commands an implementer runs on what it touched, never a watch mode. Confirm each exists.

5. **Launch** the script beside this file, with real JSON arrays:

   ```
   Workflow({
     scriptPath: "<absolute path to review.mjs>",
     args: { scope, root: "<absolute project root>", base, dimensions, context, authorEnd, intent, checks, implementerModel: "<the model argument>" }
   })
   ```

   If the run dies (a session limit, a killed task), never resume it with `resumeFromRunId`: relaunch it by [RELAUNCH.md](RELAUNCH.md).

6. **Report** by [REPORT.md](REPORT.md). Name `W` when step 2 made one. End with the final HEAD and the command that reviews only what comes after it, `/adversarial-review-workflow <sha>`.
