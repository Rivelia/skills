# Reporting a review.mjs result

Report every finding under one of these, most severe first, numbered continuously:

- **Fixed** (`outcome` `fixed`): its `commitSha`, and `notes` when present.
- **Covered** (`covered`): by the fix of finding `coveredBy`, or, when null, already closed in the tree.
- **Confirmed, not auto-fixed** (`not_fixed`): its `excludedKind`, in the words of `excludedKinds`, and the `plan`.
- **Attempted and undone** (`reverted`): the `reason` and the `plan`.
- **Not verified or not fixed because an agent failed** (`status` or `outcome` `agent_failed`): a skeptic in `failedAt` means never verified; `cleanup`, never attempted because an earlier cleanup left the tree dirty; `implementer`, it died and its hunks were discarded; `implementer (commits unknown)`, it may have left an unverified commit, so the user should look at `git log`.
- **Pre-existing and serious** (`refuted` with `refuteGround` `pre-existing`, at high or critical): location, `description` and `refuteReason`. Nothing fixed these, and each needs a fix of its own outside this diff.
- **Refuted**, the rest: by whom (`refutedBy`: the `materiality` or `technical` skeptic, or the `implementer`), the `refuteGround` and the `refuteReason`.

Give `alsoReportedBy` as "also reported by", without a number. Then the notes that apply:
- `finderFailures`, prominently: these dimensions were never reviewed, so do not claim the scope was covered.
- `checksConfigured` false: every fix was verified only by reading, so the user should run the project's checks.
- `possiblyDirty`, prominently: these paths may hold partial hunks, or, for an entry in parentheses, nobody knows which do. The user must look at `git status`.
- `implementerModel`, when not null: it applied the fixes.
