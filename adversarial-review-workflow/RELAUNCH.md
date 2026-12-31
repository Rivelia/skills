# Relaunching a dead review.mjs run

Resuming it would replay some agents against a tree that already holds the fixes, and the skeptics would refute every finding as fixed. Redo steps 2 to 5 instead, with the dead run's scope and model.

- Take `base` and `authorEnd` from the launch args in its `journal.jsonl`, or from the first of several dead runs. Resolved again, `uncommitted` and `HEAD~3` would point into the dead run's commits, and those commits would read as the author's. Omit both for `codebase`.
- Uncommitted changes are a dead agent's partial work: the user must look at them before step 2 commits them.
