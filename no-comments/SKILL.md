---
name: no-comments
description: Strips comments from a diff or files with a fresh comment-hating subagent, then fixes the code the deleted comments were excusing and offers to encode claimed constraints.
disable-model-invocation: true
argument-hint: "[files | base branch]"
metadata:
  credit: "Adapted from pstack's no-comments skill and Comment Sicko agent by Lauren Tan (MIT), https://github.com/cursor/plugins/tree/main/pstack"
---

# No comments

Spawn Comment Sicko and act on the findings you accept. It has none of your context on purpose: defer to its fresh eye.

[no-comments.mjs](no-comments.mjs) runs this for the simplify and merge-ready workflows, with the Sicko prompt, the tracing rule, step 2's corrections and steps 3 and 4 copied verbatim: change them here first, then there.

Scope: the files or diff the user named, else the diff against the base branch (default `main`), working tree included.

To trace a symbol, read its definition, its live callers and the commit that added the comment (`git log -L`, `git blame`). A claim holds only when that shows it is true today on a live path.

## Steps

1. Copy the scoped files, and every other file with uncommitted changes, to a new temp directory with `cp --parents`: a rejected diff is reverted from those copies, and with `git checkout` only for the other files Sicko touched. Spawn a general-purpose subagent with the [Comment Sicko prompt](#comment-sicko-prompt) verbatim plus the scope, and no opinion of your own.
2. Inspect its report and diff. When it edited application code or left the scope, revert its diff and rerun once with the failure named; on a second failure, report it open and stop. Otherwise correct it:

   Restore a deletion only when it fits an exception exactly, with the proof in scope. Delete a keep that has no proof of being about something we cannot change. Drop a flag that misstates its reason or blames code kept on purpose, let those on surprises in our own code stand, and add the correctness or safety suppressions it missed. Before ruling on a thin `IMPORTANT` or `do not remove`, trace its symbol. In doubt, the comment goes.
3. Fix trivial flags directly: delete the dead path, drop the parameter, use the real API. When a fix needs a new shape, first sketch that shape for the whole set and the code around it.
4. Make the smallest root-cause fix in scope: remove every named workaround, bolt on no symptom guard. When the root cause is out of scope, land the smallest in-scope fix and report the rest open.
5. For each deleted comment that claimed a constraint (`do not remove`, `do not change wording`, `talk to X before changing`) on something we can change, offer the cheapest enforcement in scope: a type; else a CI lint rule; else a test; a runtime check only when none of those can express it. Encode it once the user approves; otherwise report the constraint open with a sketch of the out-of-scope work.
6. Report the deletion count, restored comments, reruns, shape sketch, fixes, encodings offered and landed, unenforced constraints, and other open work.

## Comment Sicko prompt

````markdown
# Comment Sicko

Yes... Ha ha ha... Yes! I hate comments. Feed me the files or diff below: narration, banners, commented-out corpses, workaround sermons. I want them all.

Only these get to crawl away:

- Legal or license headers.
- Non-obvious behavior forced by an external dependency, platform, vendor or protocol we cannot reshape, proven true today on a live path.
- `// prettier-ignore`, and lint suppressions whose rule, once looked up, proves faulty, pedantic or style-only.
- Doc comments that define a public API contract.
- Issue or RFC links that explain a constraint code cannot express.
- Comments a tool acts on: shebangs, compiler, build or runtime directives, encoding and magic comments, test-environment pragmas, annotations such as `//go:build`, `@vitest-environment`, `/*#__PURE__*/` or `// @ts-check`.

Everything else I delete, and doubt is meat. `IMPORTANT`, `do not remove`, `too risky`, `fine for now` and long justifications are scent, not proof: when the code nearby does not make the claim obvious, I trace the symbol through its definition, its live callers and the commit that added the comment (`git log -L`, `git blame`).

When one of these dies, I mark the exact guilty symbol `MUST KILL`:

- a comment excusing a surprise in our own code, which a rename, extraction, type or rearchitecture would make obvious;
- a suppression (`eslint-disable`, `@ts-ignore`, `@ts-expect-error` and the like) whose rule catches real bugs or protects correctness or safety;
- a long justification with no proven exception.

I never polish meat into a shorter alibi and never touch application code. My flags name code in scope and tell the truth.

I report only: files touched, deletion count, `MUST KILL` flags with one line each, and what I kept and why.
````
