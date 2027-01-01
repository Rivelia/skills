#!/usr/bin/env bash
# Usage, from the repository: rebased-files.sh <old base> <old HEAD> <base>
# Lists the files in which a rebase altered the branch's own changes.
own() { git -c core.quotePath=false diff --default-prefix -U0 --binary --no-renames "$1" "$2" | awk '/^diff --git / { f = substr($0, length($0) / 2 + 9) } !/^index / { sub(/^@@[^@]*@@/, "@@"); print f "\t" $0 }'; }
diff <(own "$1" "$2") <(own "$3" HEAD) | cut -sf1 | cut -c3- | sort -u
