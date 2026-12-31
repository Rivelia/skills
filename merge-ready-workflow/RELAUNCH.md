# Relaunching a dead merge-ready.mjs run

Resuming it would replay some agents against a tree that already holds their fixes and report `converged` on nothing. Redo steps 1 to 5 instead, with the dead run's scope, `base` and `loopStart`, so its commits are not taken for the author's.

- Both are in the launch args of the dead run's `journal.jsonl`; `codebase` has neither and needs neither. After several dead runs, keep the first run's.
- Without them, `loopStart` is the `wip:` commit step 2 made, or else the parent of the run's earliest commit (`git log --format='%h %s' -n 50`), and must be an ancestor of HEAD. When you find neither, use HEAD and tell the user the dead run's commits will read as the author's.
- Without them, recompute `base` as in step 1, except for `uncommitted` and a commit-ish relative to HEAD (`HEAD~3`), which would now point into the dead run's commits. Resolve those against the HEAD the first run launched on: the parent of its `wip:` commit if it made one, else its `loopStart`. When you cannot find it, ask the user where the work started and stop.
- If its `seeds` comment pass committed but simplify did not, the flags and constraints that pass found are unapplied and their comments gone: list them to the user from its audit agents' results in the journal.
- Uncommitted changes are a dead agent's partial work: show them to the user before step 2 commits them.
