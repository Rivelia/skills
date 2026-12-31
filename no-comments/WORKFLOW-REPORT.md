# Reporting a no-comments.mjs result

One short block, leaving out what is empty:

- `deletions` over `batches` batches, each `restored` comment with its file and exception, and the `reruns`.
- `revertedBatches` (rejected twice; give the `failure`) and `deadBatches` (an agent died, `at`): their files keep their comments. When `reverted` is false, say prominently that unaudited edits went into the commit.
- `mustKills.applied`: the symbol and what changed. `mustKills.reported`: refactors left for the user, with their reason.
- `encodings`, prominently: each constraint, its `kind` of enforcement and `where` it lives. The user should check each; a `runtime-check` changes behaviour.
- `unenforced`: constraints whose comment is gone with nothing enforcing them, with the `sketch`. `open`: what the fix stage left. `shapeSketch`.
- Prominently: `checkFailures`, and a `verification` of `fixup-died` or `unverified`, which leave the pass unchecked. Also `preexistingFailures`, which the check already had before the pass.
- `commit`: its sha and files, or its `reason`, and the check outputs it `discarded`.

A `flags` pass returns `seeds` for simplify's judge, whose verdicts the simplify report carries: give only their number. When no judge saw them, their comments are gone all the same: list each `must-kill` as a refactor left for the user and each `constraint` as one nothing enforces.
