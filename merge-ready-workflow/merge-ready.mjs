export const meta = {
  name: 'merge-ready',
  description: 'Open with a comment pass over the scope, then repeat the adversarial code review over it, each round\'s finders re-scouted over the files not yet clean for two rounds, until a round fixes nothing medium or higher that changes production behaviour and fewer than half its finders reported a medium-or-higher fix, confirmed by a round over the full scope that only a high-or-higher fix or failure reopens, or until a design review of a file fixed in three rounds in a row proposes a redesign that cannot land on its own; then weigh the whole change for debt and simplify the same scope with the comment flags on every round\'s fixes and the debt refactors as seeds, strip what simplify wrote, and review the reshapes once',
  phases: [
    { title: 'Prepare', detail: 'Sonnet runs the command listing the files in scope', model: 'sonnet' },
    { title: 'Comments', detail: 'the no-comments workflow (no-comments.mjs): full before round 1 and after simplify, flags over every round\'s fixes before simplify, delete-only after the closing review' },
    { title: 'Scout', detail: 'the session model (or args.model) at medium effort designs the finder dimensions afresh for the round' },
    { title: 'Review', detail: 'the adversarial-review workflow (review.mjs) over the round\'s dimensions' },
    { title: 'Triage', detail: 'Opus classifies each fixed medium-or-higher finding (high-or-higher in a confirmation round) by the kinds of change in its hunks; a production kind means another round; runs beside the next round when the finders already justify one; otherwise the loop waits for it before deciding whether to stop', model: 'opus' },
    { title: 'Design', detail: 'Opus at high effort asks, of a file that took a production fix in each of three rounds in a row, whether one redesign removes the whole family of defects; a redesign that claims no cost, survives a skeptic, adds lines only to tests and named files, shrinks them and keeps the check passing lands and the loop goes on; any other stops it', model: 'opus' },
    { title: 'Debt', detail: 'once the loop converges, Opus at high effort weighs the whole change for debt, beside the comment flags pass: refactors that keep behaviour become simplify seeds, the rest decisions for the user', model: 'opus' },
    { title: 'Simplify', detail: 'the simplify-converge workflow (simplify.mjs) over the same scope, which computes its own file lists and commits its changes' },
  ],
}

const SCOPES = ['uncommitted', 'branch', 'unpushed', 'since', 'codebase']
const SEVERITIES = ['nit', 'low', 'medium', 'high', 'critical']
const atOrAbove = (threshold) => (f) => SEVERITIES.indexOf(f.severity) >= SEVERITIES.indexOf(threshold)
const canJustifyAnotherRound = atOrAbove('medium')
const MAX_ROUNDS = 25
const QUIET_ROUNDS = 2
const CHURN_ROUNDS = 3

const input = typeof args === 'string' ? JSON.parse(args) : args

if (!input || !SCOPES.includes(input.scope)) {
  throw new Error(`args.scope must be one of ${SCOPES.join(', ')}`)
}
if (!input.root) throw new Error('args.root: absolute project root path is required')
if (input.scope !== 'codebase' && !input.base) {
  throw new Error('args.base: the commit bounding the diff is required for every scope except codebase')
}
if (input.base && (typeof input.base !== 'string' || !/^[0-9a-f]{7,64}$/.test(input.base))) {
  throw new Error('args.base: the hex sha the commit bounding the diff resolves to, not a ref or commit-ish')
}
for (const key of ['reviewScript', 'simplifyScript', 'noCommentsScript']) {
  if (typeof input[key] !== 'string' || !input[key].startsWith('/')) {
    throw new Error(`args.${key}: absolute path to the script is required`)
  }
}
if (typeof input.context !== 'string' || !input.context.trim()) {
  throw new Error('args.context: a string describing the project (stack, agent docs to quote, commit convention) is required')
}
if (!Array.isArray(input.pruneExts) || input.pruneExts.length === 0) {
  throw new Error('args.pruneExts: non-empty string[] of comment-carrying source extensions is required, e.g. [".ts", ".js", ".svelte"]')
}
for (const key of ['checks', 'checkCmd', 'excludePattern', 'model', 'intent']) {
  if (input[key] !== undefined && (typeof input[key] !== 'string' || !input[key].trim())) {
    throw new Error(`args.${key}: a non-empty string when given; omit it otherwise`)
  }
}
if (input.files !== undefined) {
  throw new Error('args.files: omit it; the workflow lists the files in scope itself')
}
if (input.scope === 'codebase'
  ? input.loopStart !== undefined
  : typeof input.loopStart !== 'string' || !/^[0-9a-f]{7,64}$/.test(input.loopStart)) {
  throw new Error('args.loopStart: the hex commit the loop starts from (HEAD at launch, or the start of a dead earlier run) is required for a scope with a base; omit it for codebase')
}
if (input.excludePattern && input.excludePattern.includes("'")) {
  throw new Error('args.excludePattern: the pattern is embedded in single quotes in a shell command and may not contain one')
}
if (input.excludePattern && /\[[^\]]*\[[:=.]|\[:[^\]]*:\]/.test(input.excludePattern)) {
  throw new Error('args.excludePattern: grep -E and the JavaScript RegExp the comment passes use read a POSIX bracket expression such as [:alnum:] differently; spell the class out, e.g. [A-Za-z0-9]')
}

const ROOT = input.root
const shellQuote = (s) => `'${s.replace(/'/g, `'\\''`)}'`
const REPO = `Repository: ${ROOT}.`
const BASE = input.base || null
const SCOPE = input.scope
const CHECKS = input.checks ? input.checks.trim() : null
const CHECK_CMD = input.checkCmd ? input.checkCmd.trim() : null
const INTENT_NOTE = input.intent ? input.intent.trim() : null
const MODEL = input.model ? input.model.trim() : undefined

const DEFAULT_EXCLUDE = '(^|/)(node_modules|vendor|third_party|dist|build|target|generated)/|\\.min\\.|(^|/)(package-lock\\.json|yarn\\.lock|pnpm-lock\\.yaml|Cargo\\.lock|poetry\\.lock|go\\.sum)$|\\.(json|jsonl|csv|tsv|md|mdx|lock|snap|svg|png|jpe?g|gif|ico|webp|pdf|woff2?|ttf|otf|eot|zip|gz|wasm|so|dylib|dll|exe|bin|jar|war|class|o|a|obj|lib|pyc|tar|tgz|bz2|xz|zst|7z|rar|mp3|mp4|wav|ogg|webm|mov|avi|bmp|tiff?|avif|heic|svgz|docx|xlsx|pptx|db|sqlite|parquet|pkl|npy|flac|mkv|ttc|whl|apk|dmg|iso|rst)$'
const COMMENT_TOKEN = '//|/\\*|\\(\\*|<!--|#|--|"""|[[:space:]];'
const EXCLUDE_PATTERN =input.excludePattern ? input.excludePattern.trim() : DEFAULT_EXCLUDE
const EXCLUDE_RE = new RegExp(EXCLUDE_PATTERN, input.excludePattern ? '' : 'i')
const COMMENT_EXTS = input.pruneExts.map((e) => (e.startsWith('.') ? e : `.${e}`))
const commentCandidates = (files) => [...new Set(files)].filter((f) => COMMENT_EXTS.some((e) => f.endsWith(e)) && !EXCLUDE_RE.test(f)).sort()

const SCOUT_OPTS = { ...(MODEL ? { model: MODEL } : {}), effort: 'medium' }
const TRIAGE_OPTS = { model: 'opus', effort: 'medium' }
const DESIGN_OPTS = { model: 'opus', effort: 'high' }
const REDESIGN_OPTS = { ...(MODEL ? { model: MODEL } : {}), effort: 'high' }
const CHECK_OPTS = { model: 'haiku', effort: 'low' }
const COMMIT_OPTS = { model: 'sonnet', effort: 'low' }

const COSTS = 'every cost of the redesign against the current code: behaviour it changes beyond the defects it targets, a caller outside its files that must change, a slower or hungrier hot path, an edge case the current code handles that it drops, a schema, migration, dependency or public API change, and behaviour only an external measurement such as a benchmark can confirm'
const TEST_PATH = /(^|\/)(tests?|__tests__|specs?)\/|[._-](test|spec)s?\.[^/]+$/i
const DEPENDENCY_PATH = /(^|\/)(package\.json|bun\.lockb?|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.(toml|lock)|go\.(mod|sum)|pyproject\.toml|poetry\.lock|requirements[^/]*\.txt|Gemfile(\.lock)?)$/

const SCOPE_LABEL = {
  uncommitted: 'the work uncommitted at launch',
  branch: 'the branch diff',
  unpushed: 'the unpushed work',
  since: `the work since ${BASE}`,
  codebase: 'the entire codebase',
}

const SCOPE_TEXT = SCOPE === 'codebase'
  ? `Review scope: ${SCOPE_LABEL.codebase}, every tracked file. There is no base commit.`
  : `Review scope: ${SCOPE_LABEL[SCOPE]}, i.e. the tree against base commit ${BASE}.`

const CONTEXT = `${REPO}
${input.context.trim()}
${SCOPE_TEXT}`

const READ_ONLY = `You are READ-ONLY with respect to the repository: do not edit, create or delete files under ${ROOT}, and run no git command that changes state (no checkout, restore, stash, commit, reset, clean). Scratch files go in /tmp.`

const LOOP_START = input.loopStart || null

const LOADED_INSTRUCTIONS = 'a prompt, tool description, skill or agent instructions the product loads'

const RUNTIME_RESOLVED = 'adding, restoring, removing or renaming a translation key, asset or config entry that shipped code references, since what the code resolves at runtime changes'

const CHANGE_KINDS = {
  logic: { production: true, text: `a change to what shipped code does: application logic, data handling, queries, API handlers, UI behaviour; a helper local to the file it fixes is part of it; also ${RUNTIME_RESOLVED}` },
  config: { production: true, text: 'configuration the running product reads' },
  robustness: { production: true, text: 'a small guard or fallback with no user-visible effect today' },
  instructions: { production: true, text: LOADED_INSTRUCTIONS },
  rename: { production: false, text: 'a symbol renamed with every consumer updated and nothing else changed' },
  'dead-code': { production: false, text: 'unreachable or unused code removed' },
  types: { production: false, text: 'type annotations with no runtime effect' },
  format: { production: false, text: 'formatting only' },
  comment: { production: false, text: 'comments and docstrings' },
  docs: { production: false, text: 'docs and agent docs' },
  copy: { production: false, text: 'rewording user-facing copy, error message text or translations whose keys already exist and are already referenced' },
  'log-text': { production: false, text: 'log message text' },
  test: { production: false, text: 'tests, fixtures and test helpers, added or updated' },
  'ci-build': { production: false, text: 'existing CI or build configuration' },
}

const DIMENSIONS_SCHEMA = {
  type: 'object',
  properties: {
    dimensions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          key: { type: 'string', description: 'Short slug.' },
          title: { type: 'string' },
          focus: { type: 'string', description: 'A paragraph naming the specific things to attack in these files: the mechanisms the diff introduced, the invariants it could break, the callers that depend on it.' },
          files: { type: 'array', items: { type: 'string' }, description: 'Paths exactly as the scope names them, or a directory ending in / for every file in scope under it.' },
          production: { type: 'boolean', description: `True when any of its files holds code or configuration the running product executes or reads; false only when every one is docs, comments, rewordings of user-facing copy and translations, tests and fixtures, or CI and build configuration. Also production: ${LOADED_INSTRUCTIONS}, and a file whose change is ${RUNTIME_RESOLVED}.` },
        },
        required: ['key', 'title', 'focus', 'files', 'production'],
      },
    },
  },
  required: ['dimensions'],
}

const TRIAGE_SCHEMA = {
  type: 'object',
  properties: {
    verdicts: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          kinds: { type: 'array', items: { type: 'string', enum: Object.keys(CHANGE_KINDS) }, description: 'Every kind of change the fix\'s hunks contain, by key from the list in the prompt.' },
          reason: { type: 'string', description: 'The hunk each production kind rests on, quoted; for a fix with no production kind, what its hunks are instead.' },
        },
        required: ['id', 'kinds', 'reason'],
      },
    },
  },
  required: ['verdicts'],
}

const DESIGN_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['local', 'redesign'] },
    reason: { type: 'string', description: 'For redesign: the cause the defects share. For local: why they are independent.' },
    design: { type: 'string', description: 'For redesign: the replacement, concrete enough to implement on the author\'s version of the file, and which listed findings it makes impossible. Empty for local.' },
    replaces: { type: 'array', items: { type: 'string' }, description: 'For redesign: the shas of the listed fix commits the redesign makes unnecessary. Empty for local.' },
    revalidate: { type: 'string', description: 'For redesign: behaviour the project\'s checks cannot confirm that must be measured again after it, such as a benchmark the author\'s intent cites. Empty when none.' },
    cons: { type: 'array', items: { type: 'string' }, description: `For redesign: ${COSTS}. Empty only when you looked and found none.` },
    files: { type: 'array', items: { type: 'string' }, description: 'For redesign: every non-test file, existing or new, the redesign changes, repo-relative. Empty for local.' },
  },
  required: ['verdict', 'reason', 'design', 'replaces', 'revalidate', 'cons', 'files'],
}

const CONS_SCHEMA = {
  type: 'object',
  properties: {
    cons: { type: 'array', items: { type: 'string' }, description: 'Each cost you verified, with the code it rests on. Empty only when you looked and found none.' },
  },
  required: ['cons'],
}

const CHECK_SCHEMA = {
  type: 'object',
  properties: {
    passed: { type: 'boolean' },
    failures: { type: 'array', items: { type: 'object', properties: { file: { type: 'string' }, message: { type: 'string' } }, required: ['file', 'message'] } },
  },
  required: ['passed', 'failures'],
}

const REDESIGN_SCHEMA = {
  type: 'object',
  properties: {
    done: { type: 'boolean', description: 'Whether the redesign is in the tree and the checks you ran pass.' },
    reason: { type: 'string', description: 'When not done, why, in one sentence.' },
  },
  required: ['done', 'reason'],
}

const COMMIT_SCHEMA = {
  type: 'object',
  properties: {
    commitSha: { type: ['string', 'null'] },
    clean: { type: 'boolean', description: 'Whether your final `git status --porcelain --untracked-files=all` printed nothing.' },
  },
  required: ['commitSha', 'clean'],
}

function consPrompt(proposal) {
  return `${CONTEXT}

${READ_ONLY}

You are the SKEPTIC of a redesign that will be applied without asking the user unless you find a cost. A design reviewer proposed it for ${proposal.file}, whose fixes kept exposing new defects round after round:
Shared cause: ${proposal.reason}
Design: ${proposal.design}
Files it changes: ${proposal.files.join(', ')}

Read the current code, its callers and its tests, and list ${COSTS}. A cost the design shares with the current code is not one.`
}

function redesignPrompt(proposal) {
  return `${CONTEXT}

You are implementing a redesign of ${proposal.file} on the current tree, which is clean: everything in it is committed. Its fixes kept exposing new defects round after round because of this shared cause: ${proposal.reason}

Design: ${proposal.design}

Change only these non-test files: ${proposal.files.join(', ')}. Add a test for each defect the design makes impossible that no test covers yet; add tests to new files or append them to existing ones, never edit or delete an existing test: they are the yardstick the redesign is measured by. ${CHECKS ? `Run the project checks relevant to what you touched:\n${CHECKS}` : ''}

Commit nothing; the workflow measures your diff, then commits it or restores the tree.`
}

function checkPrompt() {
  return `Run exactly this command:

cd ${shellQuote(ROOT)} && (
${CHECK_CMD}
)

For every failure it reports, give the implicated file, relative to the project root, and a one-line message. Edit nothing.`
}

function redesignCommitPrompt(proposal, paths) {
  return `${REPO}
${input.context.trim()}

Run \`${GIT} --literal-pathspecs add -A -- ${paths.map(shellQuote).join(' ')}\`, then \`git commit\` with a message in the project's commit convention, with no attribution lines or trailers, saying ${proposal.file} was redesigned so that this cause of defects goes away: ${proposal.reason}`
}

function restorePrompt(changes) {
  const tracked = (changes || []).filter((c) => c.tracked).map((c) => shellQuote(c.path))
  const untracked = (changes || []).filter((c) => !c.tracked).map((c) => shellQuote(c.path))
  const steps = changes
    ? [
      tracked.length && `${GIT} --literal-pathspecs checkout HEAD -- ${tracked.join(' ')}`,
      untracked.length && `rm -rf -- ${untracked.join(' ')}`,
    ].filter(Boolean).join(' && ')
    : `${GIT} checkout HEAD -- . && git clean -fdq`
  return `Run exactly this command, then \`git status --porcelain --untracked-files=all\`:

cd ${shellQuote(ROOT)} && ${steps}

Do nothing else. Report no commitSha.`
}

function designPrompt(file, fixes) {
  const list = fixes.map((f) => `- round ${f.round}, [${f.severity}] ${f.title} (${f.file}:${f.line}), fixed by ${f.commitSha}`).join('\n')
  const history = LOOP_START
    ? ` The author's version is \`git show ${shellQuote(`${LOOP_START.slice(0, 9)}:${file}`)}\`; the loop's changes to it, \`git --literal-pathspecs diff ${LOOP_START.slice(0, 9)} HEAD -- ${shellQuote(file)}\`.`
    : ''
  return `${CONTEXT}

${READ_ONLY}
${scoutIntentText()}
You are the DESIGN REVIEWER of a looping adversarial code review. Every round, finders review the code as it stands and implementers make the smallest change that closes each finding, so no one sees the history. ${file} took a fix that changed production behaviour in each of the last ${CHURN_ROUNDS} rounds:
${list}

Read each fix with \`git show <sha>\`.${history}

Decide whether these defects share a cause in how the code represents or divides its work, so that each patch exposes the next: structured data turned into text and parsed back, state split across flags that must agree, a seam placed where the data has none. Answer redesign when a different design makes the whole family impossible, local when the defects are independent and merely share a file. The behaviour the author's intent states is settled; the mechanism that delivers it is yours to replace.`
}

const authorNote = () => `The author's note on what the diff deliberately does, verbatim:\n<<<\n${INTENT_NOTE}\n>>>`

const DEBT_HUNT = `- abstraction with no caller yet, built for a consumer that may never take that shape;
- two paths for one concern that can **drift**, including new code beside existing code that already does the job;
- patterns the MR applies inconsistently within itself;
- defensive code for cases no caller can reach;`

const DEBT_SCHEMA = {
  type: 'object',
  properties: {
    refactors: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          file: { type: 'string', description: 'Repo-relative path of the main file to change.' },
          symbol: { type: 'string' },
          description: { type: 'string', description: 'The debt, and the change that removes it without changing behaviour, concrete enough to implement; name every other file it touches.' },
        },
        required: ['file', 'symbol', 'description'],
      },
    },
    decisions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          file: { type: 'string' },
          line: { type: 'integer' },
          description: { type: 'string', description: 'The debt and what it costs, with the code it rests on.' },
          direction: { type: 'string', description: 'The change you recommend, and what it changes in behaviour.' },
        },
        required: ['title', 'file', 'line', 'description', 'direction'],
      },
    },
  },
  required: ['refactors', 'decisions'],
}

function debtPrompt() {
  return `${CONTEXT}

${READ_ONLY}
${INTENT_NOTE ? `\n${authorNote()}\n` : ''}
You are the DEBT REVIEWER of a merge request whose review rounds have converged. Their finders hunted defects one slice at a time; none weighed the change as a whole. Read the whole diff (\`git --literal-pathspecs diff ${BASE}\`) and the code around it, and judge whether it is good for the codebase, over-engineered, or leaves debt. Hunt for:
${DEBT_HUNT}
Search the codebase beyond the diff for code that already does what the diff adds.

Report a change that keeps behaviour as a refactor, and one that changes behaviour as a decision for the user. Every point names its file and symbol, and rests on code you read. An empty answer is valid.`
}

function scoutIntentText() {
  const parts = []
  if (INTENT_NOTE) parts.push(authorNote())
  if (LOOP_START) {
    const end = LOOP_START.slice(0, 9)
    if (!LOOP_START.startsWith(BASE) && !BASE.startsWith(LOOP_START)) {
      parts.push(`The author's commits are ${BASE.slice(0, 9)}..${end}; their messages state what the diff deliberately does. Read the subjects with \`git log --format='%h %s' ${BASE}..${end}\` piped through \`head -n 100\`, and a path's messages with \`git --literal-pathspecs log --format='--- %h%n%B' ${BASE}..${end} -- <paths>\`, never the whole range at once: it can hold hundreds of commits.`)
    }
    parts.push(`Every commit after ${end} was made by this review loop, not by the author; never list those.`)
  }
  if (!parts.length) return ''
  return `\nAuthor's intent for this diff:\n${parts.join('\n')}\nThe intent is the baseline the finders test the diff against: a removal it states is a decision they check for breakage, not a loss to audit.\n`
}

const SCOUT_PATHS_MAX = 200

function directoryCounts(inScope) {
  const keys = new Set(
    inScope.map((f) => {
      const parts = f.split('/')
      return parts.length > 2 ? `${parts[0]}/${parts[1]}/` : parts.length > 1 ? `${parts[0]}/` : f
    }),
  )
  return [...keys]
    .map((k) => {
      if (!k.endsWith('/')) return `- ${k}`
      const n = inScope.filter((f) => f.startsWith(k)).length
      return `- ${k} (${n} file${n === 1 ? '' : 's'})`
    })
    .join('\n')
}

function scoutPrompt(inScope, { base, context, intent }) {
  const byDir = inScope.length > SCOUT_PATHS_MAX
  const list = byDir ? directoryCounts(inScope) : inScope.map((f) => `- ${f}`).join('\n')
  const listing = base ? `\`git --literal-pathspecs diff --name-only ${base} -- <dir>\`` : '`git --literal-pathspecs ls-files -- <dir>`'
  return `${context}

${READ_ONLY}
${intent}
You are the SCOUT of an adversarial code review. Design the finder dimensions from the SHAPE of the scope, not its content: which files are in it, how large their change is, which subsystems and layers they belong to. The finders read the hunks themselves.

${byDir ? `Files in scope (${inScope.length}), counted per directory; list a directory's files with ${listing} when you need to split it:` : `Files in scope (${inScope.length}):`}
${list}

A dimension is a slice a single reviewer can hold in context and attack from one angle: a subsystem, a layer, or a cross-cutting concern such as authorization, i18n and docs, or tests and CI. Every file in scope belongs to at least one dimension; a file may appear in several when two angles both need it. \`production\` picks the finder's model: a dimension holding no production code gets a cheaper one, so keep docs, tests and CI in dimensions of their own when the scope has enough of them, and mark a dimension production whenever in doubt. Past runs used five to nine dimensions for branches of forty to a hundred changed files; a small diff may need two.`
}

function roundScoutPrompt(inScope) {
  return scoutPrompt(inScope, { base: BASE, context: CONTEXT, intent: scoutIntentText() })
}

function closingScoutPrompt(reshapeFiles, base) {
  const scopeLine = base ? `Review scope: the reshapes since ${base}, i.e. the tree against base commit ${base}.` : 'Review scope: these files, whole; there is no base commit.'
  return scoutPrompt(reshapeFiles, { base, context: `${REPO}\n${input.context.trim()}\n${scopeLine}`, intent: '' })
}

function fixLocation(f) {
  if (f.commitSha) return `committed as ${f.commitSha}${f.notes ? `\nImplementer notes: ${f.notes}` : ''}`
  return 'none: the implementer found the defect already closed in the tree'
}

function triagePrompt(round, candidates, findings) {
  const kindList = Object.keys(CHANGE_KINDS).map((k) => `- ${k}${CHANGE_KINDS[k].production ? ' (production)' : ''}: ${CHANGE_KINDS[k].text}`).join('\n')
  const blocks = candidates.map((c) => {
    const fixer = c.outcome === 'covered' && c.coveredBy != null ? findings.find((f) => f.id === c.coveredBy) : null
    const fix = fixer || c
    const via = fixer ? `\nFixed by the change for finding #${fixer.id} "${fixer.title}", which covers it.` : ''
    return `Finding #${c.id} [${c.severity}] ${c.title}\nLocation: ${c.file}:${c.line}${via}\nFix: ${fixLocation(fix)}`
  }).join('\n\n')
  return `${REPO}
${input.context.trim()}

${READ_ONLY}

You are the TRIAGE agent of a looping adversarial code review. Round ${round} just fixed the findings below. For each one, classify its fix by the kinds of change its hunks contain, from this list:
${kindList}

Judge a hunk by what it changes at runtime, not by the file type it sits in: when the finding describes a defect a user of the running product sees or hits, and the fix removes it, the fix carries a production kind whatever its hunks look like. List a production kind only when a hunk changes what shipped code does.

${blocks}`
}

const GIT = 'git -c core.quotePath=false'
const PREPARE_OPTS = { model: 'sonnet', effort: 'low' }

const PREPARE_SECTIONS = [
  { name: 'files', cmd: SCOPE === 'codebase' ? `${GIT} ls-files` : `${GIT} diff --name-only ${BASE}` },
]

const COPY_SCHEMA = {
  type: 'object',
  properties: {
    output: { type: 'string', description: 'The command\'s output, verbatim.' },
    declined: { type: 'string', description: 'Only when you did not run the command: why, in one sentence. Leave output empty then.' },
  },
  required: ['output'],
}

const MARKER = '::section::'
const CHUNK_BYTES = 6000
const COPY_ATTEMPTS = 3
const SPLIT_DEPTH = 3

function copyBody(sections) {
  const body = sections.map((sec) => `echo '${MARKER} ${sec.name}'\n${sec.cmd}`).join('\n')
  return `cd ${shellQuote(ROOT)} && (
${body}
echo '${MARKER} end'
)`
}

function copyIntro(what) {
  return `You are a helper of the merge-ready workflow the user launched on the repository ${ROOT}. The workflow's script cannot run commands itself, so it asks you to run one and hand back its output: ${what}. The command only reads git state; it changes nothing.`
}

const COPY_RULE = 'Return its entire output verbatim as `output`: every line, in order, nothing added, removed or reworded. The script checks the copy against a checksum. There is nothing to review in it, so you need not open any file.'

function copyPrompt(sections, what) {
  const ranges = `LC_ALL=C awk -v max=${CHUNK_BYTES} '{ l = length($0) + 1; if (n && b + l > max) { print s, NR - 1; n = 0; b = 0 } if (!n) s = NR; n++; b += l } END { if (n) print s, NR }' "$f"`
  return `${copyIntro(what)} A long output comes back cut or miscopied, so the command saves the output to a file, prints its path on a \`::file::\` line, numbers the output's lines into parts of at most ${CHUNK_BYTES} bytes, prints one \`::part::\` line per part (first line, last line, cksum), then the first part itself; other helpers fetch the remaining parts from the file.

Run exactly this shell command via Bash, unmodified, as a single call:

f=$(mktemp /tmp/merge-ready-copy.XXXXXX) && ${copyBody(sections)} > "$f" && r=$(${ranges}) && echo "::file:: $f" && echo "$r" | while read -r s e; do echo "::part:: $s $e $(sed -n "$s,\${e}p" "$f" | cksum)"; done && sed -n "$(echo "$r" | head -n 1 | tr ' ' ',')p" "$f"

${COPY_RULE}`
}

function chunkPrompt(file, what, start, end) {
  const slice = `sed -n '${start},${end}p' ${shellQuote(file)}`
  return `${copyIntro(what)} A long output comes back cut or miscopied, so another helper saved it to a file and it is fetched in parts; this part is lines ${start} to ${end}, after a \`::part::\` line carrying their cksum.

Run exactly this shell command via Bash, unmodified, as a single call:

echo "::part:: ${start} ${end} $(${slice} | cksum)"; ${slice}

${COPY_RULE}`
}

function parsePart(output, start, end) {
  const lines = copiedLines(output)
  const at = lines.findIndex((l) => l.startsWith('::part:: '))
  const c = at < 0 ? null : /^::part:: (\d+) (\d+) (\d+) (\d+)\s*$/.exec(lines[at])
  if (!c || +c[1] !== start || +c[2] !== end) return null
  return verifyChunk(lines.slice(at + 1).join('\n'), { start, end, crc: +c[3], bytes: +c[4] })
}

function copiedLines(text) {
  return String(text || '').split('\n').map((l) => l.replace(/\r$/, ''))
}

function parseHead(output) {
  const lines = copiedLines(output)
  const at = lines.findIndex((l) => /^::file:: \/tmp\/merge-ready-copy\.\S+\s*$/.test(l))
  if (at < 0) return null
  const file = lines[at].trim().slice('::file:: '.length)
  const chunks = []
  let i = at + 1
  for (; i < lines.length; i++) {
    const c = /^::part:: (\d+) (\d+) (\d+) (\d+)\s*$/.exec(lines[i])
    if (c) chunks.push({ start: +c[1], end: +c[2], crc: +c[3], bytes: +c[4] })
    else if (chunks.length) break
  }
  if (!chunks.length || chunks.some((c, k) => c.start !== (k ? chunks[k - 1].end + 1 : 1) || c.end < c.start)) return null
  const first = verifyChunk(lines.slice(i).join('\n'), chunks[0])
  return first ? { file, chunks, first } : null
}

const isCodeFence = (l) => /^\s*```\S*\s*$/.test(l)

function unfenced(lines) {
  const bare = lines.slice(isCodeFence(lines[0] || '') ? 1 : 0)
  while (bare.length && bare[bare.length - 1] === '') bare.pop()
  if (bare.length && isCodeFence(bare[bare.length - 1])) bare.pop()
  return bare
}

function fittedToLineCount(lines, count) {
  const fitted = lines.slice()
  while (fitted.length > count && fitted[fitted.length - 1] === '') fitted.pop()
  while (fitted.length < count) fitted.push('')
  return fitted.length === count ? fitted : null
}

function matchesChecksum(lines, chunk) {
  const bytes = utf8(lines.map((l) => `${l}\n`).join(''))
  return bytes.length === chunk.bytes && cksum(bytes) === chunk.crc
}

function verifyChunk(text, chunk) {
  const asCopied = copiedLines(text)
  const count = chunk.end - chunk.start + 1
  for (const reading of [asCopied, unfenced(asCopied)]) {
    const fitted = fittedToLineCount(reading, count)
    if (fitted && matchesChecksum(fitted, chunk)) return fitted
  }
  return null
}

// POSIX cksum: CRC-32 with polynomial 0x04C11DB7, MSB first, over the bytes
// and then the byte count, inverted.
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n << 24
  for (let k = 0; k < 8; k++) c = c & 0x80000000 ? (c << 1) ^ 0x04c11db7 : c << 1
  return c >>> 0
})

function cksum(bytes) {
  let crc = 0
  const step = (b) => { crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ b) & 0xff]) >>> 0 }
  for (const b of bytes) step(b)
  for (let n = bytes.length; n > 0; n = Math.floor(n / 256)) step(n & 0xff)
  return ~crc >>> 0
}

function utf8(s) {
  const out = []
  for (const ch of s) {
    const c = ch.codePointAt(0)
    if (c < 0x80) out.push(c)
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63))
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63))
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63))
  }
  return out
}

function parseCopy(lines, sections) {
  const raw = {}
  let current = null
  for (const line of lines) {
    const marker = new RegExp(`^\\s*${MARKER} (\\w+)\\s*$`).exec(line)
    if (marker) {
      current = marker[1]
      raw[current] = []
      continue
    }
    if (current) raw[current].push(line)
  }
  if (!raw.end) return null
  const value = {}
  for (const sec of sections) {
    if (!raw[sec.name]) return null
    value[sec.name] = [...new Set(raw[sec.name].map((l) => l.trim()).filter((l) => l && !l.startsWith('```')))].sort()
  }
  return value
}

async function runCopy(sections, what, label, phaseName, opts) {
  const head = await copyAttempts(copyPrompt(sections, what), label, phaseName, opts, parseHead)
  if (!head.value) return head
  const { file, chunks, first } = head.value
  const rest = await joinRanges(chunks.slice(1).map((c) => () => fetchRange(file, what, c.start, c.end, label, phaseName, opts, 0)), label)
  if (!rest.value) return rest
  const value = parseCopy([...first, ...rest.value], sections)
  return value ? { value, error: null } : { value: null, error: `the ${label} output lacks a section marker` }
}

// A copy agent drops or repeats a line of a long list the same way on every
// retry, so a failed range is halved instead of retried, down to SPLIT_DEPTH.
async function fetchRange(file, what, start, end, label, phaseName, opts, depth) {
  const leaf = depth === SPLIT_DEPTH || start === end
  const r = await copyAttempts(chunkPrompt(file, what, start, end), `${label} lines ${start}-${end}`, phaseName, opts, (out) => parsePart(out, start, end), leaf ? COPY_ATTEMPTS : 1)
  if (r.value || leaf) return r
  const mid = Math.floor((start + end) / 2)
  return joinRanges([[start, mid], [mid + 1, end]].map(([s, e]) => () => fetchRange(file, what, s, e, label, phaseName, opts, depth + 1)), label)
}

async function joinRanges(thunks, label) {
  const parts = await parallel(thunks)
  const failed = parts.find((p) => !p || !p.value)
  if (failed !== undefined) return failed || { value: null, error: `a ${label} copy threw` }
  return { value: parts.flatMap((p) => p.value), error: null }
}

async function copyAttempts(prompt, label, phaseName, opts, parse, attempts = COPY_ATTEMPTS) {
  const failures = []
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const r = await run(prompt, { label: `${label}.${attempt}`, phase: phaseName, schema: COPY_SCHEMA, ...opts })
    const declined = r && r.declined && r.declined.trim()
    const value = r && !declined ? parse(r.output) : null
    if (value) return { value, error: null }
    failures.push(!r ? 'died' : declined ? `declined to run the command (${declined})` : 'returned an output that failed its check')
  }
  return { value: null, error: `the ${label} agent failed ${attempts === 1 ? 'once' : `${attempts} times`}: ${failures.join('; ')}` }
}

const AGENT_LIMIT_ERRORS = ['WorkflowAgentCapError', 'WorkflowBudgetExceededError']
let agentLimit = null

function noteAgentLimit(err) {
  if (err && AGENT_LIMIT_ERRORS.includes(err.name)) agentLimit ??= err.message || err.name
}

async function run(prompt, opts) {
  try {
    return await agent(prompt, opts)
  } catch (err) {
    noteAgentLimit(err)
    return null
  }
}

async function runChild(scriptPath, childArgs, what) {
  try {
    const result = await workflow({ scriptPath }, childArgs)
    if (!result) return { result: null, error: `the ${what} returned nothing` }
    return { result, error: null }
  } catch (err) {
    noteAgentLimit(err)
    return { result: null, error: `the ${what} threw: ${err && err.message ? err.message : String(err)}` }
  }
}

function normalizeDimensions(raw, inScope, { expandDirs = false, diff }) {
  const scope = new Set(inScope)
  const expand = (entry) => (entry.endsWith('/') ? inScope.filter((f) => f.startsWith(entry)) : scope.has(entry) ? [entry] : [])
  const keys = new Set()
  const dimensions = []
  for (const d of raw || []) {
    if (!d || !d.title || !d.focus || !Array.isArray(d.files)) continue
    const named = d.files.filter((f) => typeof f === 'string' && expand(f).length)
    const files = [...new Set(expandDirs ? named.flatMap(expand) : named)]
    if (files.length === 0) continue
    let key = String(d.key || '').trim().replace(/\s+/g, '-') || `dim-${dimensions.length + 1}`
    const stem = key
    for (let n = 2; keys.has(key); n++) key = `${stem}-${n}`
    keys.add(key)
    dimensions.push({ key, title: d.title, focus: d.focus, files, production: d.production !== false })
  }
  const covered = new Set(dimensions.flatMap((d) => d.files.flatMap(expand)))
  const missing = inScope.filter((f) => !covered.has(f))
  if (missing.length) {
    let key = 'unassigned'
    for (let n = 2; keys.has(key); n++) key = `unassigned-${n}`
    dimensions.push({
      key,
      title: 'Files the scout assigned to no dimension',
      focus: `These files are in the review scope but the scout left them out of every dimension. ${diff
        ? 'Read their hunks, work out what each change introduces, and attack it from the angle the change itself suggests'
        : 'Read these files in full and attack them from the angle their code suggests'}: the invariants it could break, the callers that depend on it, the contradictions with docs or copy.`,
      files: missing,
      production: true,
    })
  }
  return { dimensions, missing }
}

const rounds = []
const allFixes = []
const allPossiblyDirty = new Set()
const commentTouched = new Set()
const cleanStreak = new Map()
let stopReason = null
let stopDetail = null
const excludedKindsTable = {}

log(`scope ${SCOPE}${BASE ? ` against ${BASE.slice(0, 8)}` : ''}, a comment pass, then up to ${MAX_ROUNDS} review round(s), scout and implementers on ${MODEL || 'the session model'}, simplify afterwards`)

phase('Prepare')
const { value: launch, error: prepareError } = await runCopy(PREPARE_SECTIONS, 'the files in scope the review loop starts from', 'prepare', 'Prepare', PREPARE_OPTS)
if (!launch) {
  stopReason = 'prepare-failed'
  stopDetail = prepareError
  log(`the launch state could not be read: ${prepareError}`)
}

function commentScanSections(files, base) {
  const hasComment = base
    ? `${GIT} --literal-pathspecs diff ${base} -- "$f" | grep -qE '^\\+(.*(${COMMENT_TOKEN})|[[:space:]]*[*;])'`
    : `grep -qE '(${COMMENT_TOKEN}|^;)' -- "$f"`
  return [{
    name: 'scan',
    cmd: `printf '%s\\n' ${files.map(shellQuote).join(' ')} | while IFS= read -r f; do i=$((i + 1)); if [ -f "$f" ] && ${hasComment}; then echo "$i $(($(wc -l < "$f")))"; fi; done`,
  }]
}

async function commentPass(mode, files, base, tag) {
  let candidates = commentCandidates(files)
  if (!candidates.length) return { result: null, error: null, skipped: 'no comment-carrying file to audit' }
  const lines = {}
  const { value: scan, error: scanError } = await runCopy(commentScanSections(candidates, base), 'which files carry a comment in scope, by position in the list, and their line counts', `scan ${tag}`, 'Comments', PREPARE_OPTS)
  if (scan) {
    for (const l of scan.scan) {
      const m = /^(\d+) (\d+)$/.exec(l)
      const f = m && candidates[+m[1] - 1]
      if (f) lines[f] = +m[2]
    }
    candidates = candidates.filter((f) => Object.hasOwn(lines, f))
    if (!candidates.length) return { result: null, error: null, skipped: 'no file with a comment in scope' }
  } else {
    log(`${tag} comment pass: the comment scan failed (${scanError}); every candidate goes to Comment Sicko`)
  }
  const commentArgs = { mode, root: ROOT, files: candidates, lines, context: input.context, tag }
  if (base) commentArgs.base = base
  if (CHECKS) commentArgs.checks = CHECKS
  if (CHECK_CMD && mode === 'full') commentArgs.checkCmd = CHECK_CMD
  if (MODEL) commentArgs.model = MODEL
  const { result, error } = await runChild(input.noCommentsScript, commentArgs, `${tag} comment pass`)
  if (result) {
    for (const f of [...(result.commit?.files || []), ...(result.fixFiles || [])]) {
      commentTouched.add(f)
      cleanStreak.delete(f)
    }
  }
  return { result, error, skipped: null }
}

function commentFailure(pass) {
  if (pass.error) return pass.error
  if (pass.result?.commit?.reason === 'the commit agent died') return 'its commit agent died, so the tree may be dirty'
  if (pass.result && pass.result.commit?.clean !== true) return 'its commit agent did not report a clean tree, so the tree may be dirty'
  if (pass.result?.commit?.committed && !pass.result.head) return 'its commit agent reported no valid HEAD sha'
  return null
}

let passBase = BASE

async function scoutRound(round, inScope) {
  const scout = await run(roundScoutPrompt(inScope), { label: `scout @${round}`, phase: 'Scout', schema: DIMENSIONS_SCHEMA, ...SCOUT_OPTS })
  if (!scout) return { stop: 'agent-failed', detail: `the scout of round ${round} died` }
  return { stop: null, ...normalizeDimensions(scout.dimensions, inScope, { diff: SCOPE !== 'codebase' }) }
}

function updateStreaks(inScope, dimensions, review, fixed) {
  const failed = new Set(review.finderFailures || [])
  const expand = (entry) => (entry.endsWith('/') ? inScope.filter((f) => f.startsWith(entry)) : [entry])
  const reviewed = new Set(dimensions.filter((d) => !failed.has(d.key)).flatMap((d) => d.files.flatMap(expand)))
  const flagged = new Set((review.findings || []).filter((f) => f.status === 'confirmed').map((f) => f.file))
  for (const f of reviewed) cleanStreak.set(f, flagged.has(f) ? 0 : (cleanStreak.get(f) || 0) + 1)
  for (const f of fixed.flatMap((x) => x.files || [])) cleanStreak.delete(f)
}

async function runTriage(round, candidates, findings, threshold) {
  const triage = { failed: false, productionIds: [] }
  if (!candidates.length) return triage
  const t = await run(triagePrompt(round, candidates, findings), { label: `triage @${round}`, phase: 'Triage', schema: TRIAGE_SCHEMA, ...TRIAGE_OPTS })
  if (!t) {
    triage.failed = true
    triage.productionIds = candidates.map((f) => f.id)
    log(`round ${round}: the triage agent died; every ${threshold}-or-higher fix is assumed to have changed production behaviour`)
  } else {
    const isProduction = (v) => v.kinds.some((k) => CHANGE_KINDS[k] && CHANGE_KINDS[k].production)
    triage.productionIds = candidates
      .filter((f) => {
        const verdicts = t.verdicts.filter((v) => v.id === f.id)
        return !verdicts.length || verdicts.some(isProduction)
      })
      .map((f) => f.id)
  }
  return triage
}

const triages = new Map()
const designReviews = []
const designReviewedAt = new Map()

function fixesAtThreshold(entry, productionOnly) {
  const production = new Set(entry.triage?.productionIds || [])
  return (entry.review?.findings || []).filter((f) => f.outcome === 'fixed'
    && atOrAbove(entry.decision.threshold)(f)
    && (!productionOnly || production.has(f.id)))
}

function churnedFiles(window, productionOnly) {
  const perRound = window.map((e) => new Set(fixesAtThreshold(e, productionOnly).map((f) => f.file)))
  return [...perRound[0]].filter((file) => perRound.every((s) => s.has(file))
    && !(designReviewedAt.get(file) >= window[0].round))
}

async function reviewDesign(round) {
  const window = rounds.slice(-CHURN_ROUNDS)
  if (window.length < CHURN_ROUNDS || window.some((e, k) => !e.review || e.round !== round - CHURN_ROUNDS + 1 + k)) return []
  if (!churnedFiles(window, false).length) return []
  await Promise.all(window.map((e) => triages.get(e.round)))
  const files = churnedFiles(window, true)
  if (!files.length) return []
  phase('Design')
  log(`round ${round}: ${files.join(', ')} took a production fix in each of rounds ${window[0].round} to ${round}; a design review checks for a shared cause`)
  const verdicts = await parallel(files.map((file) => async () => {
    designReviewedAt.set(file, round)
    const fixes = window.flatMap((e) => fixesAtThreshold(e, true).filter((f) => f.file === file).map((f) => ({ round: e.round, ...f })))
    const v = await run(designPrompt(file, fixes), { label: `design ${file} @${round}`, phase: 'Design', schema: DESIGN_SCHEMA, ...DESIGN_OPTS })
    const record = { round, file, findings: fixes.map((f) => `${f.round}.${f.id}`), ...(v || { verdict: null, failed: true }) }
    designReviews.push(record)
    log(`round ${round}: design review of ${file}: ${v ? v.verdict : 'the agent died, so the loop goes on'}`)
    return record
  }))
  return verdicts.filter((v) => v.verdict === 'redesign')
}

const autoRedesigned = new Set()

const REDESIGN_DIFF_SECTIONS = [
  { name: 'numstat', cmd: `${GIT} diff --no-renames --numstat HEAD` },
  { name: 'untracked', cmd: `${GIT} ls-files -o --exclude-standard | while IFS= read -r f; do echo "$(wc -l < "$f") $f"; done` },
]

function parseRedesignDiff(diff) {
  const changes = []
  for (const l of diff.numstat) {
    const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(l)
    if (!m) return null
    changes.push({ path: m[3], tracked: true, binary: m[1] === '-', added: +m[1] || 0, deleted: +m[2] || 0 })
  }
  for (const l of diff.untracked) {
    const m = /^(\d+) (.+)$/.exec(l)
    if (!m) return null
    changes.push({ path: m[2], tracked: false, binary: false, added: +m[1], deleted: 0 })
  }
  return changes
}

function redesignGate(proposal, changes) {
  const named = new Set(proposal.files.map((f) => f.replace(/^\.\//, '')))
  if (!changes.length) return 'the implementer left no change'
  for (const c of changes) {
    if (c.binary) return `it changes the binary file ${c.path}`
    if (DEPENDENCY_PATH.test(c.path)) return `it changes the dependency file ${c.path}`
    if (TEST_PATH.test(c.path)) {
      if (c.deleted) return `it edits or deletes lines of the existing test ${c.path}`
    } else if (!named.has(c.path)) {
      return `it changes ${c.path}, which the design does not name`
    }
  }
  const net = netLines(changes)
  return net < 0 ? null : `it adds ${net} net line(s) outside tests, so it is not simpler`
}

function netLines(changes) {
  return changes.filter((c) => !TEST_PATH.test(c.path)).reduce((n, c) => n + c.added - c.deleted, 0)
}

function checkRegressed(baseline, after) {
  if (after.passed) return null
  const known = new Set(baseline.failures.map((f) => f.file))
  const fresh = after.failures.filter((f) => !known.has(f.file))
  if (baseline.passed || fresh.length || (!after.failures.length && baseline.failures.length)) {
    return `the check fails where it did not before: ${(fresh.length ? fresh : after.failures).map((f) => `${f.file}: ${f.message}`).join('; ') || 'with no file named'}`
  }
  return null
}

async function runCheck(label) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const r = await run(checkPrompt(), { label: `${label}.${attempt}`, phase: 'Design', schema: CHECK_SCHEMA, ...CHECK_OPTS })
    if (r) return r
  }
  return null
}

function autoRedesignBlocker(proposal) {
  if (!CHECK_CMD) return 'no checkCmd can verify it'
  if (proposal.cons.length) return `the design reviewer lists its costs: ${proposal.cons.join('; ')}`
  if (proposal.revalidate.trim()) return `it needs measuring again: ${proposal.revalidate.trim()}`
  if (!proposal.files.length) return 'it names no file to change'
  const again = proposal.files.find((f) => autoRedesigned.has(f))
  if (again) return `${again} was already redesigned automatically in this run`
  return null
}

async function autoRedesign(round, proposal) {
  const blocker = autoRedesignBlocker(proposal)
  if (blocker) return { applied: false, why: blocker }
  const [skeptic, baseline] = await parallel([
    () => run(consPrompt(proposal), { label: `redesign skeptic ${proposal.file} @${round}`, phase: 'Design', schema: CONS_SCHEMA, ...DESIGN_OPTS }),
    () => runCheck(`check:before redesign @${round}`),
  ])
  if (!skeptic) return { applied: false, why: 'the skeptic died' }
  if (skeptic.cons.length) return { applied: false, why: `the skeptic found costs: ${skeptic.cons.join('; ')}` }
  if (!baseline) return { applied: false, why: 'the check before the redesign could not run' }

  const impl = await run(redesignPrompt(proposal), { label: `redesign ${proposal.file} @${round}`, phase: 'Design', ...REDESIGN_OPTS, schema: REDESIGN_SCHEMA })
  const { value: diff, error: diffError } = await runCopy(REDESIGN_DIFF_SECTIONS, 'the redesign\'s changes, with line counts', `redesign diff @${round}`, 'Design', PREPARE_OPTS)
  const changes = diff && parseRedesignDiff(diff)
  let why = !impl ? 'the implementer died' : !impl.done ? `the implementer gave up: ${impl.reason}` : !changes ? `its diff could not be read: ${diffError || 'unparsable lines'}` : redesignGate(proposal, changes)
  if (!why) {
    const after = await runCheck(`check:after redesign @${round}`)
    why = after ? checkRegressed(baseline, after) : 'the check after the redesign could not run'
  }

  const paths = (changes || []).map((c) => c.path)
  if (why) {
    const r = await run(restorePrompt(changes), { label: `restore after redesign @${round}`, phase: 'Design', schema: COMMIT_SCHEMA, ...CHECK_OPTS })
    return { applied: false, why, dirty: !r || !r.clean ? (paths.length ? paths : ['(redesign restore failed: run git status)']) : [] }
  }
  const commit = await run(redesignCommitPrompt(proposal, paths), { label: `commit redesign @${round}`, phase: 'Design', schema: COMMIT_SCHEMA, ...COMMIT_OPTS })
  const sha = commit && /^[0-9a-f]{7,64}$/.test(commit.commitSha || '') ? commit.commitSha : null
  if (!sha || !commit.clean) return { applied: false, why: 'its commit agent did not commit it cleanly', dirty: paths }
  return { applied: true, commitSha: sha, files: paths, netLines: netLines(changes) }
}

function trimmedReview(review) {
  return {
    finderFailures: review.finderFailures,
    findings: (review.findings || []).map(({ dimension, ...f }) => {
      if (f.commitSha) delete f.files
      return f
    }),
  }
}

const backgroundTriages = []
let confirmNext = false

let openingComments = null
let openingCommentsSkipped = null
if (launch) {
  phase('Comments')
  const pass = await commentPass('full', launch.files, BASE, 'opening')
  openingComments = pass.result
  openingCommentsSkipped = pass.skipped
  const passFailure = commentFailure(pass)
  if (passFailure) {
    stopReason = 'comments-failed'
    stopDetail = `the opening comment pass failed: ${passFailure}`
    log(`stopping before round 1, the opening comment pass failed: ${passFailure}`)
  } else if (pass.result?.head) {
    passBase = pass.result.head
  }
}

for (let round = 1; launch && !stopReason && round <= MAX_ROUNDS; round++) {
  phase('Scout')
  const fullScope = [...new Set([...launch.files, ...allFixes.flatMap((f) => f.files || []), ...commentTouched])].sort()
  const active = fullScope.filter((f) => (cleanStreak.get(f) || 0) < QUIET_ROUNDS)
  const confirmation = confirmNext || (fullScope.length > 0 && active.length === 0)
  confirmNext = false
  const inScope = confirmation ? fullScope : active
  const setAside = fullScope.length - inScope.length
  if (confirmation) log(`round ${round}: confirmation round over the full scope of ${fullScope.length} file(s)`)
  else if (setAside) log(`round ${round}: ${setAside} file(s) set aside after ${QUIET_ROUNDS} clean rounds untouched`)
  const scouted = fullScope.length
    ? await scoutRound(round, inScope)
    : { stop: 'scope-empty', detail: `round ${round} found nothing in scope` }
  if (scouted.stop) {
    rounds.push({ round, review: null, triage: null, decision: null, error: scouted.detail })
    stopReason = scouted.stop
    stopDetail = scouted.detail
    break
  }
  const { dimensions, missing } = scouted
  if (missing.length) log(`round ${round}: the scout left ${missing.length} file(s) out of every dimension; a catch-all finder takes them`)

  phase('Review')
  log(`round ${round}: ${dimensions.length} finder(s): ${dimensions.map((d) => d.key).join(', ')}`)
  const reviewArgs = { scope: SCOPE, root: ROOT, dimensions, context: input.context, loopFields: true }
  if (BASE) reviewArgs.base = BASE
  if (CHECKS) reviewArgs.checks = CHECKS
  if (MODEL) reviewArgs.implementerModel = MODEL
  if (LOOP_START) reviewArgs.authorEnd = LOOP_START
  if (INTENT_NOTE) reviewArgs.intent = INTENT_NOTE
  const { result: review, error } = await runChild(input.reviewScript, reviewArgs, 'review workflow')

  const entry = { round, review, triage: null, decision: null }
  if (confirmation) entry.confirmation = true
  if (setAside) entry.setAside = setAside
  if (missing.length) entry.unassignedFiles = missing
  if (error) entry.error = error
  rounds.push(entry)
  if (!review) {
    stopReason = 'review-failed'
    stopDetail = `round ${round}: ${error}`
    break
  }

  for (const p of review.possiblyDirty || []) allPossiblyDirty.add(p)

  const findings = review.findings || []
  const fixed = findings.filter((f) => f.outcome === 'fixed')
  for (const f of fixed) allFixes.push({ round, id: f.id, files: f.files || [] })
  updateStreaks(inScope, dimensions, review, fixed)
  const covered = findings.filter((f) => f.outcome === 'covered')
  const resolved = fixed.length + covered.length
  const threshold = confirmation ? 'high' : 'medium'
  const justifies = atOrAbove(threshold)
  const candidates = [...fixed, ...covered].filter(justifies)
  const unhandled = findings.filter((f) => justifies(f) && (f.status === 'agent_failed' || f.outcome === 'agent_failed') && f.failedAt !== 'cleanup')
  const finderKeys = new Set(dimensions.map((d) => d.key))
  const productiveFinders = new Set(
    candidates
      .flatMap((f) => [f.dimension, ...(f.alsoReportedBy || [])])
      .filter((k) => finderKeys.has(k)),
  )
  const counts = {
    finders: dimensions.length,
    finderFailures: (review.finderFailures || []).length,
    registered: findings.length,
    confirmed: findings.filter((f) => f.status === 'confirmed').length,
    fixed: fixed.length,
    covered: covered.length,
    resolvedAtThreshold: candidates.length,
    productiveFinders: productiveFinders.size,
    agentFailedAtThreshold: unhandled.length,
  }

  const reasons = []
  if (productiveFinders.size * 2 >= dimensions.length) {
    reasons.push(`${productiveFinders.size} of ${dimensions.length} finder(s) reported a ${threshold}-or-higher issue that was fixed or covered (${[...productiveFinders].join(', ')})`)
  }
  if (counts.finderFailures) {
    reasons.push(`finder(s) ${review.finderFailures.join(', ')} failed, so their dimension was never reviewed`)
  }
  if (unhandled.length) {
    reasons.push(`${threshold}-or-higher finding(s) #${unhandled.map((f) => f.id).join(', #')} lost their skeptic or implementer, so they were never verified or fixed`)
  }
  entry.decision = { threshold, counts, reasons }
  const triaged = runTriage(round, candidates, findings, threshold).then((triage) => {
    entry.triage = triage
    if (triage.productionIds.length) {
      reasons.unshift(`${triage.productionIds.length} ${threshold}-or-higher fix(es) changed production behaviour (#${triage.productionIds.join(', #')})`)
    }
  })
  triages.set(round, triaged)
  Object.assign(excludedKindsTable, review.excludedKinds)
  entry.review = trimmedReview(review)

  if ((review.possiblyDirty || []).length > 0) {
    await triaged
    stopReason = 'possibly-dirty'
    stopDetail = `round ${round}: a cleanup after an implementer could not restore ${review.possiblyDirty.join(', ')}`
    log(`round ${round}: stopping, the tree may hold partial hunks`)
    break
  }
  const redesigns = await reviewDesign(round)
  if (redesigns.length) {
    const auto = redesigns.length === 1
      ? await autoRedesign(round, redesigns[0])
      : { applied: false, why: 'several files need a redesign at once' }
    for (const r of redesigns) r.auto = auto
    if (auto.applied) {
      for (const f of redesigns[0].files) autoRedesigned.add(f)
      for (const f of auto.files) cleanStreak.delete(f)
      allFixes.push({ round, id: 'redesign', files: auto.files })
      reasons.unshift(`the redesign of ${redesigns[0].file} landed automatically as ${auto.commitSha.slice(0, 9)}, so later rounds review it`)
      log(`round ${round}: ${reasons[0]}, ${auto.netLines} net line(s) outside tests`)
    } else {
      await triaged
      for (const p of auto.dirty || []) allPossiblyDirty.add(p)
      stopReason = auto.dirty?.length ? 'possibly-dirty' : 'redesign-suggested'
      stopDetail = `round ${round}: the design review proposes redesigning ${redesigns.map((r) => r.file).join(', ')}, fixed in each of rounds ${round - CHURN_ROUNDS + 1} to ${round}; not applied automatically because ${auto.why}${auto.dirty?.length ? ', and the tree may be dirty' : ''}`
      log(`stopping: ${stopDetail}`)
      break
    }
  }
  if (reasons.length) {
    backgroundTriages.push(triaged)
    log(`round ${round}: ${resolved} issue(s) resolved by ${counts.finders} finder(s); another round because ${reasons.join('; ')}${candidates.length ? '; the triage runs beside it' : ''}`)
    continue
  }
  await triaged
  if (reasons.length === 0 && setAside) {
    confirmNext = true
    log(`round ${round}: quiet over the ${inScope.length} active file(s); a confirmation round reviews the full scope before the loop ends`)
    continue
  }
  if (reasons.length === 0) {
    stopReason = 'converged'
    log(`round ${round}: ${resolved} issue(s) resolved, ${counts.resolvedAtThreshold} of them ${threshold} or higher from ${counts.productiveFinders} of ${counts.finders} finder(s), none of those in production code; the review loop is done`)
    break
  }
  log(`round ${round}: ${resolved} issue(s) resolved by ${counts.finders} finder(s); another round because ${reasons.join('; ')}`)
}
if (!stopReason) {
  stopReason = 'max-rounds'
  stopDetail = confirmNext
    ? `round ${MAX_ROUNDS} was quiet over its active files but the ${MAX_ROUNDS}-round backstop left no round to confirm it over the full scope`
    : `the last round still justified another and the ${MAX_ROUNDS}-round backstop ended the loop`
}
if (agentLimit && stopReason !== 'converged') {
  stopDetail = `${agentLimit}; ${stopDetail}`
  stopReason = 'agent-limit'
}

async function reviewDebt() {
  if (!BASE) return { ran: false, skipped: 'a codebase scope has no change to weigh as a whole', refactors: [], decisions: [] }
  const r = await run(debtPrompt(), { label: 'debt review', phase: 'Debt', schema: DEBT_SCHEMA, ...DESIGN_OPTS })
  if (!r) return { ran: false, error: 'the debt reviewer died', refactors: [], decisions: [] }
  log(`debt review: ${r.refactors.length} refactor(s) for simplify, ${r.decisions.length} decision(s) for the user`)
  return { ran: true, refactors: r.refactors, decisions: r.decisions }
}

let seedsComments = null
let debtReview = { ran: false, skipped: `the review loop ended on ${stopReason}`, refactors: [], decisions: [] }
let simplify
let afterSimplifyComments = null
let closingReview = { ran: false, skipped: null, error: null, files: [], review: null }
let finalComments = null
let closingSkipped = null

if (stopReason !== 'converged') {
  simplify = { ran: false, skipped: `review-loop-${stopReason}`, error: null, result: null }
  log(`simplify skipped: the review loop ended on ${stopReason}`)
} else {
  phase('Comments')
  const [sp, debt] = await parallel([
    () => commentPass('flags', allFixes.flatMap((f) => f.files || []), passBase, 'seeds'),
    () => reviewDebt(),
  ])
  debtReview = debt
  seedsComments = sp.result
  const spFailure = commentFailure(sp)
  if (spFailure) {
    simplify = { ran: false, skipped: 'comments-failed', error: `the seeds comment pass failed: ${spFailure}`, result: null }
    log(`simplify skipped: ${simplify.error}`)
  } else {
    if (sp.result?.head) passBase = sp.result.head
    phase('Simplify')
    const simplifyArgs = { scope: SCOPE, root: ROOT, pruneExts: input.pruneExts, excludePattern: EXCLUDE_PATTERN, skipComments: true, seeds: [...(sp.result ? sp.result.seeds : []), ...debt.refactors.map((r) => ({ kind: 'debt', ...r }))] }
    if (BASE) simplifyArgs.base = BASE
    if (CHECK_CMD) simplifyArgs.checkCmd = CHECK_CMD
    if (MODEL) simplifyArgs.applyModel = MODEL
    const { result, error } = await runChild(input.simplifyScript, simplifyArgs, 'simplify workflow')
    if (!result) {
      simplify = { ran: false, skipped: 'simplify-failed', error, result: null }
      log(`simplify failed: ${error}`)
    } else if (result.skipped) {
      simplify = { ran: false, skipped: result.skipped, error: result.error, result: null }
      log(`simplify skipped: ${result.error || result.skipped}`)
    } else {
      simplify = { ran: true, skipped: null, error: null, result }
    }
  }
}

const preSimplify = passBase
if (simplify.ran && simplify.result.commit?.reason === 'the commit agent died') {
  closingSkipped = 'simplify\'s commit agent died, so the tree may be dirty'
} else if (simplify.ran && simplify.result.commit?.committed && !simplify.result.head) {
  closingSkipped = 'simplify\'s commit agent reported no valid HEAD sha, so the tree may be dirty'
} else if (simplify.ran && simplify.result.commit?.clean !== true) {
  closingSkipped = 'simplify\'s commit agent did not report a clean tree'
} else if (simplify.ran) {
  phase('Comments')
  const ap = await commentPass('full', simplify.result.touchedFiles || [], preSimplify, 'after simplify')
  afterSimplifyComments = ap.result
  const apFailure = commentFailure(ap)
  if (apFailure) {
    closingSkipped = `the comment pass after simplify failed: ${apFailure}`
  } else {
    const afterHead = ap.result?.head || simplify.result.head || preSimplify
    const reshapeFiles = [...new Set([
      ...(simplify.result.seeds?.applied || []).flatMap((c) => c.files || []),
      ...(ap.result?.fixFiles || []),
    ])].sort()
    if (!reshapeFiles.length) {
      closingReview.skipped = 'no MUST KILL reshape or encoding landed since the last review round'
    } else {
      closingReview = { ran: true, skipped: null, error: null, files: reshapeFiles, review: null }
      phase('Scout')
      const scout = await run(closingScoutPrompt(reshapeFiles, preSimplify), { label: 'scout @closing', phase: 'Scout', schema: DIMENSIONS_SCHEMA, ...SCOUT_OPTS })
      if (!scout) {
        closingReview.error = 'the scout of the closing review died'
      } else {
        const { dimensions, missing } = normalizeDimensions(scout.dimensions, reshapeFiles, { expandDirs: true, diff: Boolean(preSimplify) })
        if (missing.length) closingReview.unassignedFiles = missing
        phase('Review')
        log(`closing review over ${reshapeFiles.length} reshaped file(s): ${dimensions.length} finder(s)`)
        const reviewArgs = { scope: preSimplify ? 'since' : 'codebase', root: ROOT, dimensions, context: input.context, loopFields: true }
        if (preSimplify) reviewArgs.base = preSimplify
        if (CHECKS) reviewArgs.checks = CHECKS
        if (MODEL) reviewArgs.implementerModel = MODEL
        const { result: review, error } = await runChild(input.reviewScript, reviewArgs, 'closing review workflow')
        if (!review) {
          closingReview.error = error
        } else {
          for (const p of review.possiblyDirty || []) allPossiblyDirty.add(p)
          const fixed = (review.findings || []).filter((f) => f.outcome === 'fixed')
          closingReview.mediumOrHigherFixes = fixed.filter(canJustifyAnotherRound).map((f) => f.id)
          Object.assign(excludedKindsTable, review.excludedKinds)
          closingReview.review = trimmedReview(review)
          if ((review.possiblyDirty || []).length) {
            closingSkipped = `a cleanup after an implementer of the closing review could not restore ${review.possiblyDirty.join(', ')}`
          } else {
            phase('Comments')
            const fp = await commentPass('delete-only', fixed.flatMap((f) => f.files || []), afterHead, 'final')
            finalComments = fp.result
            const fpFailure = commentFailure(fp)
            if (fpFailure) closingSkipped = `the final comment pass failed: ${fpFailure}`
          }
        }
      }
    }
  }
}

await Promise.all(backgroundTriages)

if (!closingReview.ran && !closingReview.skipped) {
  closingReview.skipped = closingSkipped || `simplify did not run (${simplify.skipped})`
}

log(`done: ${rounds.length} review round(s), stop reason ${stopReason}, ${allFixes.length} fix(es) in the loop, simplify ${simplify.ran ? 'ran' : `skipped (${simplify.skipped})`}, closing review ${closingReview.ran ? 'ran' : `skipped (${closingReview.skipped})`}`)

return {
  model: MODEL || null,
  checksConfigured: CHECKS !== null,
  excludedKinds: excludedKindsTable,
  stopReason,
  stopDetail,
  agentLimit,
  openingComments,
  openingCommentsSkipped,
  rounds,
  designReviews,
  possiblyDirty: [...allPossiblyDirty],
  seedsComments,
  debtReview,
  simplify,
  afterSimplifyComments,
  closingReview,
  finalComments,
  closingSkipped,
}
