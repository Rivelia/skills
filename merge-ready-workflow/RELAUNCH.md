# Relaunching a dead merge-ready.mjs run

Resuming it would replay some agents against a tree that already holds their fixes and report `converged` on nothing. Redo steps 1 to 5 with the dead run's scope, `base` and `loopStart`, so its commits are not taken for the author's.

- Both are in the launch args of the dead run's `journal.jsonl`. After several dead runs, keep the first run's.
- Without them, `loopStart` is the `wip:` commit step 2 made, or else the parent of the run's earliest commit (`git log --format='%h %s' -n 50`). When you find neither, use HEAD and tell the user the dead run's commits will read as the author's.
- Without them, recompute `base` as in step 1, except for `uncommitted` and a commit-ish relative to HEAD (`HEAD~3`), which would now point into the dead run's commits. Resolve those against the HEAD the first run launched on: the parent of its `wip:` commit, else its `loopStart`. When you cannot find it, ask the user where the work started and stop.
- Before step 2, show the user the uncommitted changes, a dead agent's partial work, and the flags and constraints of its `seeds` pass that no seed applier applied: their comments are gone.
