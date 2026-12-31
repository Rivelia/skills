# Reporting a simplify.mjs result

A result with `skipped` never started simplifying: say why (`nothing-to-simplify`, `prepare-failed`, `comments-failed`) with its `error`, prominently for `comments-failed`, whose edits may sit uncommitted. Report nothing else but a non-null `comments.opening`, its seeds as ones no judge saw.

Otherwise, in this order, reading `WORKFLOW-REPORT.md` in the `no-comments` skill folder for the comment passes:

1. `comments.opening`.
2. `seeds`: how many were `proposed` and `approved`, then each `applied` with its `kind`, symbol and change. Say prominently, for a constraint, what it was (`seed`), what enforces it and where (`enforcedBy`), that the user should check it, and that a `runtime-check` changes behaviour. List `rejected` and `failed` with their reason and `description`; a constraint among them now has nothing enforcing it, so say so prominently.
3. `summary` under its two headings, with `iterations`, `sweeps`, `findingsProposed`, `findingsApproved` and `changesApplied`. List `rejectedFindings` with the judge's reason, and say how many more there are when `rejectedTotal` is larger.
4. `commit`: its sha and files, or its `reason`, and the check outputs it `discarded`.
5. `comments.closing`: its `mustKills.reported` are left for the user.
6. Every entry of `reportLines`, in order, prominently when marked so. They are the run's caveats: drop, soften and add none, and claim nothing they contradict.

When `unresolvedCheckFailures` is non-empty, repair what you can in the files the workflow touched, commit it, then list what remains prominently: the workflow's own fix-up already failed on these. An entry without a `file` has no known location.
