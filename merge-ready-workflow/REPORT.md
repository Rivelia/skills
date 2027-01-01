# Reporting a merge-ready.mjs result

What the fields mean:
- `decision.reasons` says why a round led to another. A file found clean two rounds in a row is set aside (`setAside` counts them) until a fix touches it. After a quiet round with files set aside, a `confirmation` round has one finder read everything the loop changed; only a high or critical finding, or its finder dying, reopens the loop, so no later round reviews a medium fix it lands.
- `stopReason`: `converged`, the only one that goes on to simplify; `redesign-suggested`, a redesign that could not land by itself; `scope-empty`; or a failure (`max-rounds`, `possibly-dirty`, `comments-failed`, `prepare-failed`, `review-failed`, `agent-failed`, `agent-limit`) that `stopDetail` explains.
- `designReviews`: the verdict of each design review, which findings in one file fixed in production code three rounds in a row can trigger. A redesign lands by itself, and later rounds review it, only when reviewer and skeptic find no cost, nothing needs measuring again, it stays in the files it names, shrinks them, deletes no line of an existing test and passes `checkCmd`. Its `auto` says whether it `applied`, or `why` not.

Report, in this order:

1. `openingComments`, by `WORKFLOW-REPORT.md` in the `no-comments` skill folder.
2. A table of the rounds: number (marking a confirmation), files set aside, finders, findings registered and confirmed, fixed and covered (how many at or above `decision.threshold`, by how many finders), fixes triaged as changing production behaviour with their ids, and the decision with its reasons.
3. The stop reason in a sentence. For anything but `converged` and `scope-empty`, say prominently that the review never became quiet, quoting `stopDetail`, and that simplify did not run.
   - `redesign-suggested`: present each `redesign` prominently: its `reason`, its `design`, the findings it makes impossible, the commits it `replaces`, what to `revalidate` and `auto.why`. It belongs on the author's version of the file, and the next run reviews the whole scope again.
   - Always state prominently each redesign that landed: file, `reason`, `design`, `auto.commitSha`, `auto.netLines`.
4. Each round's `review`, by `REPORT.md` in the `adversarial-review-workflow` folder, with these changes. Prefix finding numbers with the round (`2.5`). Take `excludedKinds` from the top level. Give each refuted finding one line: title, who refuted it, `refuteReason`. Gather the pre-existing and serious findings in one section after the last round, merging repeats. Add `unassignedFiles` (a catch-all finder reviewed them), a triage that `failed` (its fixes were assumed to change production behaviour) and, for a null `review`, the round's `error`.
5. `seedsComments`, by the same `WORKFLOW-REPORT.md`; when `simplify.ran` is false, as seeds no judge saw.
6. `debtReview`: each of its `decisions` prominently, with title, `file:line`, description and direction, since it changes behaviour and is the user's to take. Its `refactors` went to simplify as `debt` seeds; when simplify did not run, list them as left for the user. Or its `skipped` or `error`.
7. `simplify.result`, by `REPORT.md` in the `simplify-workflow` folder, or why it did not run (`simplify.skipped`, `simplify.error`).
8. `afterSimplifyComments`, by `WORKFLOW-REPORT.md`.
9. `closingReview`: its `files`, and its `review` like a round, numbered `C.1`, `C.2`. State prominently each fix in `mediumOrHigherFixes`: nothing reviewed those. Give its `error`, `unassignedFiles` or `skipped` when present.
10. `finalComments`, by `WORKFLOW-REPORT.md`: its `mustKills.reported` are left for the user.

Then the notes that apply:
- `failedStages`, prominently: what went wrong after or beside the loop, a `closingSkipped` being where the closing stages stopped.
- `agentLimit`, prominently and quoted: it ended the run, so agents reported dead after it never ran, the tree may be dirty, and only a fresh run can go on.
- `checksConfigured` false: the implementers were given no check, and ran only the tests they found.
- `possiblyDirty`, prominently: these paths may hold partial hunks, or, for an entry in parentheses, nobody knows which do. The user must look at `git status`.
- The model argument, when given, and what it ran.
- `W`, so the user can reword or squash it.

End with the final HEAD and the command that goes on: `/merge-ready-workflow <sha>` when it `converged` with no `failedStages`, else `/merge-ready-workflow <base>` (or `codebase`), which reviews the whole scope again.
