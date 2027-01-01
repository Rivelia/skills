export const meta = {
  name: 'merge-ready',
  description: 'Strip comments, repeat the adversarial review with freshly scouted finders until a round fixes too little to justify another, weigh the whole change for debt, simplify it, and review the refactors once',
  phases: [
    { title: 'Prepare', detail: 'lists the files in scope' },
    { title: 'Comments', detail: 'the no-comments workflow: full before round 1 and after simplify, flags over the fixes before simplify, delete-only after the closing review' },
    { title: 'Scout', detail: 'designs the finder dimensions of each round' },
    { title: 'Review', detail: 'the adversarial-review workflow; once the loop is quiet with files set aside, one finder over everything the loop changed' },
    { title: 'Triage', detail: 'Opus says which fixes changed production behaviour, which means another round', model: 'opus' },
    { title: 'Design', detail: 'Opus asks whether a file fixed in three rounds in a row needs a redesign; one that costs nothing lands, any other stops the loop', model: 'opus' },
    { title: 'Debt', detail: 'Opus weighs the converged change: refactors go to simplify, decisions to the user', model: 'opus' },
    { title: 'Simplify', detail: 'the simplify-converge workflow over the same scope' },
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
const REPO = `Repository: ${ROOT}. Its paths may hold brackets, so pass \`--literal-pathspecs\` to git.`
const BASE = input.base || null
const SCOPE = input.scope
const CHECKS = input.checks ? input.checks.trim() : null
const CHECK_CMD = input.checkCmd ? input.checkCmd.trim() : null
const INTENT_NOTE = input.intent ? input.intent.trim() : null
const MODEL = input.model ? input.model.trim() : 'opus'

const DEFAULT_EXCLUDE = '(^|/)(node_modules|vendor|third_party|dist|build|target|generated)/|\\.min\\.|(^|/)(package-lock\\.json|yarn\\.lock|pnpm-lock\\.yaml|Cargo\\.lock|poetry\\.lock|go\\.sum)$|\\.(json|jsonl|csv|tsv|md|mdx|lock|snap|svg|png|jpe?g|gif|ico|webp|pdf|woff2?|ttf|otf|eot|zip|gz|wasm|so|dylib|dll|exe|bin|jar|war|class|o|a|obj|lib|pyc|tar|tgz|bz2|xz|zst|7z|rar|mp3|mp4|wav|ogg|webm|mov|avi|bmp|tiff?|avif|heic|svgz|docx|xlsx|pptx|db|sqlite|parquet|pkl|npy|flac|mkv|ttc|whl|apk|dmg|iso|rst)$'
const EXCLUDE_PATTERN = input.excludePattern ? input.excludePattern.trim() : DEFAULT_EXCLUDE
const EXCLUDE_RE = new RegExp(EXCLUDE_PATTERN, input.excludePattern ? '' : 'i')
const COMMENT_EXTS = input.pruneExts.map((e) => (e.startsWith('.') ? e : `.${e}`))
const commentCandidates = (files) => [...new Set(files)].filter((f) => COMMENT_EXTS.some((e) => f.endsWith(e)) && !EXCLUDE_RE.test(f)).sort()

const SCOUT_OPTS = { model: MODEL, effort: 'medium' }
const TRIAGE_OPTS = { model: 'opus', effort: 'medium' }
const DESIGN_OPTS = { model: 'opus', effort: 'high' }
const REDESIGN_OPTS = { model: MODEL, effort: 'high' }
const COMMIT_OPTS = { model: 'sonnet', effort: 'low' }

const COSTS = 'every cost of the redesign against the current code: behaviour changed beyond the defects it targets, a caller outside its files that must change, a slower or hungrier hot path, an edge case dropped, a schema, migration, dependency or public API change, anything only an outside measurement such as a benchmark can confirm'
const TEST_PATH = /(^|\/)(tests?|__tests__|specs?)\/|[._-](test|spec)s?\.[^/]+$/i
const DEPENDENCY_PATH = /(^|\/)(package\.json|bun\.lockb?|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.(toml|lock)|go\.(mod|sum)|pyproject\.toml|poetry\.lock|requirements[^/]*\.txt|Gemfile(\.lock)?)$/

const SCOPE_LABEL = {
  uncommitted: 'the work uncommitted at launch',
  branch: 'the branch diff',
  unpushed: 'the unpushed work',
  since: `the work since ${BASE}`,
  codebase: 'the entire codebase',
}

const CONTEXT = `${REPO}
${input.context.trim()}
Scope: ${SCOPE_LABEL[SCOPE]}${BASE ? `, i.e. \`git diff ${BASE}\`` : ', every tracked file; there is no base commit'}.`

const READ_ONLY = 'Read-only: change neither the repository nor its git state. Scratch files go in /tmp, and you delete them when done.'

const LOOP_START = input.loopStart || null

function intentText() {
  const parts = []
  if (INTENT_NOTE) parts.push(`<<<\n${INTENT_NOTE}\n>>>`)
  if (LOOP_START) {
    const end = LOOP_START.slice(0, 9)
    if (!LOOP_START.startsWith(BASE) && !BASE.startsWith(LOOP_START)) {
      parts.push(`The messages of ${BASE.slice(0, 9)}..${end} state what the diff deliberately does. Read them per path (\`git log ${BASE.slice(0, 9)}..${end} -- <paths>\`): the range may hold hundreds.`)
    }
    parts.push(`Every commit after ${end} was made by this review loop, not by the author.`)
  }
  return parts.length ? `The author's intent, against which the diff is judged (a removal it states is a decision, not a loss):\n${parts.join('\n')}` : ''
}

const blocks = (...parts) => parts.filter(Boolean).join('\n\n')

const LOADED_INSTRUCTIONS = 'a prompt, tool description, skill or agent instructions the product loads'

const CHANGE_KINDS = {
  logic: { production: true, text: 'what shipped code does: application logic, data handling, queries, API handlers, UI behaviour, or adding, removing or renaming a translation key, asset or config entry that code references' },
  config: { production: true, text: 'configuration the running product reads' },
  robustness: { production: true, text: 'a small guard or fallback with no visible effect today' },
  instructions: { production: true, text: LOADED_INSTRUCTIONS },
  rename: { production: false, text: 'a symbol renamed with all its consumers and nothing else' },
  'dead-code': { production: false, text: 'unreachable or unused code removed' },
  types: { production: false, text: 'type annotations with no runtime effect' },
  format: { production: false, text: 'formatting' },
  comment: { production: false, text: 'comments and docstrings' },
  docs: { production: false, text: 'docs and agent docs' },
  copy: { production: false, text: 'user-facing copy, error messages or existing translations reworded' },
  'log-text': { production: false, text: 'log messages' },
  test: { production: false, text: 'tests, fixtures and test helpers' },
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
          focus: { type: 'string', description: 'What to attack in these files: the mechanisms the diff introduces, the invariants it could break, the callers that depend on it.' },
          files: { type: 'array', items: { type: 'string' }, description: 'Paths as given, or `dir/` for every file in scope under it.' },
          production: { type: 'boolean', description: `False only when every file is docs, comments, reworded copy, tests or fixtures, or CI or build configuration. True for ${LOADED_INSTRUCTIONS}.` },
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
          kinds: { type: 'array', items: { type: 'string', enum: Object.keys(CHANGE_KINDS) }, description: 'Every kind its hunks contain.' },
          reason: { type: 'string', description: 'The hunk each production kind rests on, quoted; without one, what the hunks are.' },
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
    reason: { type: 'string', description: 'The cause the defects share, or why they are independent.' },
    design: { type: 'string', description: 'For redesign: the replacement, concrete enough to implement on the author\'s version of the file, and which findings it makes impossible. Else empty.' },
    replaces: { type: 'array', items: { type: 'string' }, description: 'The listed fix commits it makes unnecessary.' },
    revalidate: { type: 'string', description: 'Behaviour the project\'s checks cannot confirm, to be measured again after it. Empty when none.' },
    cons: { type: 'array', items: { type: 'string' }, description: `For redesign: ${COSTS}. Empty only when you looked and found none.` },
    files: { type: 'array', items: { type: 'string' }, description: 'Every non-test file it changes or creates.' },
  },
  required: ['verdict', 'reason', 'design', 'replaces', 'revalidate', 'cons', 'files'],
}

const CONS_SCHEMA = {
  type: 'object',
  properties: {
    cons: { type: 'array', items: { type: 'string' }, description: 'Each with the code it rests on. Empty only when you looked and found none.' },
  },
  required: ['cons'],
}

const REDESIGN_SCHEMA = {
  type: 'object',
  properties: {
    done: { type: 'boolean', description: 'Whether the redesign is in the tree and the checks you ran pass.' },
    reason: { type: 'string', description: 'When not done, why, in one sentence.' },
  },
  required: ['done', 'reason'],
}

function consPrompt(proposal) {
  return `${blocks(CONTEXT, READ_ONLY)}

The redesign below will land without the user being asked unless you find a cost. Read the current code, its callers and its tests, and list ${COSTS}. A cost the current code shares is not one.

File: ${proposal.file}, whose fixes kept exposing new defects round after round
Shared cause: ${proposal.reason}
Design: ${proposal.design}
Files it changes: ${proposal.files.join(', ')}`
}

function redesignPrompt(proposal) {
  return `${CONTEXT}

Implement this redesign of ${proposal.file}, whose fixes kept exposing new defects round after round. The tree is clean.

Shared cause: ${proposal.reason}
Design: ${proposal.design}

Change only these non-test files: ${proposal.files.join(', ')}. Test each defect the design makes impossible that no test covers yet, in new files or appended to existing ones, and never edit or delete an existing test: they measure the redesign. ${CHECKS ? `Run the checks that cover what you touched:\n${CHECKS}\n` : ''}
Commit nothing: the workflow measures your diff, then commits it or restores the tree.`
}

function redesignCommitPrompt(proposal) {
  return `${REPO}
${input.context.trim()}

Commit everything \`git status\` lists, in one commit following the project's commit convention, with no attribution lines or trailers. It redesigns ${proposal.file} so that this cause of defects goes away: ${proposal.reason}`
}

function designPrompt(file, fixes) {
  return `${blocks(CONTEXT, READ_ONLY, intentText())}

You are the design reviewer of a looping code review: finders attack the code as it stands, implementers make the smallest change that closes each finding, and nobody sees the history. ${file} took a fix that changed production behaviour in each of the last ${CHURN_ROUNDS} rounds:
${fixes.map((f) => `- round ${f.round}, ${f.commitSha}, [${f.severity}] ${f.title} (${f.file}:${f.line})`).join('\n')}${LOOP_START ? `\nThe author's version is \`git show ${shellQuote(`${LOOP_START.slice(0, 9)}:${file}`)}\`.` : ''}

Decide whether these defects share a cause in how the code represents or divides its work, so that each patch exposes the next: structured data turned into text and parsed back, state split across flags that must agree, a seam where the data has none. Answer redesign when a different design makes the whole family impossible, local when they are independent and merely share a file. What the author's intent delivers is settled; the mechanism is yours to replace.`
}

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
          description: { type: 'string', description: 'The debt and the change that removes it, concrete enough to implement, naming every other file it touches.' },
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
  return `${blocks(CONTEXT, READ_ONLY, intentText())}

You are the debt reviewer of a merge request whose review rounds have converged. Their finders hunted defects one slice at a time; you judge the change as a whole: is it good for the codebase, over-engineered, does it leave debt? Read the whole diff and the code around it, and search the codebase for code that already does what it adds. Hunt for:
${DEBT_HUNT}

A change that keeps behaviour is a refactor; one that alters it is a decision for the user. Rest every point on code you read. An empty answer is valid.`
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
  return `${blocks(context, READ_ONLY, intent)}

You are the scout of an adversarial code review. Split the scope into finder dimensions from its shape (paths, subsystems, layers, size of the change), not its content: the finders read the hunks.

A dimension is a slice one reviewer can hold in context and attack from one angle: a subsystem, a layer, or a concern across them such as authorization, i18n and docs, or tests and CI. Every file belongs to at least one, and to several when several angles need it. A dimension with no production code gets a cheaper finder, so give docs, tests and CI their own when there are enough of them; in doubt, mark it production. Forty to a hundred changed files took five to nine dimensions in past runs; a small diff may need two.

Files in scope (${inScope.length})${byDir ? `, counted per directory; \`${base ? `git diff --name-only ${base}` : 'git ls-files'} -- <dir>\` lists one` : ''}:
${byDir ? directoryCounts(inScope) : inScope.map((f) => `- ${f}`).join('\n')}`
}

function closingScoutPrompt(reshapeFiles, base) {
  return scoutPrompt(reshapeFiles, { base, context: `${REPO}\n${input.context.trim()}\nScope: ${base ? `the refactors since ${base}, i.e. \`git diff ${base}\`` : 'these files, whole; there is no base commit'}.`, intent: '' })
}

function triagePrompt(candidates, findings) {
  const fixes = candidates.map((c) => {
    const fixer = c.outcome === 'covered' && c.coveredBy != null ? findings.find((f) => f.id === c.coveredBy) : null
    const { commitSha, notes } = fixer || c
    return `Finding #${c.id} [${c.severity}] ${c.title}\nLocation: ${c.file}:${c.line}\nFix: ${commitSha ? `${commitSha}${fixer ? `, made for #${fixer.id} "${fixer.title}"` : ''}${notes ? `\nNotes: ${notes}` : ''}` : 'none, the tree no longer had the defect'}`
  }).join('\n\n')
  return `${REPO}
${input.context.trim()}

${READ_ONLY}

Classify each fix below by the kinds of change its hunks contain, judged by what they change at runtime rather than by file type. A fix that removes a defect users of the running product meet carries a production kind, whatever its hunks look like; otherwise list one only when a hunk changes what shipped code does.
${Object.entries(CHANGE_KINDS).map(([k, v]) => `- ${k}${v.production ? ' (production)' : ''}: ${v.text}`).join('\n')}

${fixes}`
}

const GIT = 'git -c core.quotePath=false'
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

const shellQuote = (s) => `'${s.replace(/'/g, `'\\''`)}'`

const RELAY_SCHEMA = {
  type: 'object',
  properties: { output: { type: 'string', description: 'Everything the command printed, verbatim.' } },
  required: ['output'],
}

let directShell

function parseShell(text) {
  const lines = String(text || '').split('\n').map((l) => l.replace(/\r$/, ''))
  const at = lines.findLastIndex((l) => /^\s*::exit:: \d+\s*$/.test(l))
  return at < 0 ? null : { code: Number(lines[at].match(/\d+/)[0]), out: lines.slice(0, at).join('\n').replace(/\n$/, '') }
}

async function runDirectly(command) {
  try {
    return parseShell(await codemode.OutpostExec({ command, description: 'Workflow step', timeoutSeconds: 600 }))
  } catch {
    return null
  }
}

const hasDirectShell = () => (directShell ??= (async () => typeof codemode !== 'undefined' && (await runDirectly(`( cd ${shellQuote(ROOT)} ); echo "::exit:: $?"`))?.code === 0)())

// Runs a command from ROOT: by itself in Vulcain, whose scripts can reach the
// machine's shell, through a Haiku agent elsewhere or when that fails.
async function sh(cmd, label, phaseName) {
  const command = `( cd ${shellQuote(ROOT)} && {\n${cmd}\n} ) 2>&1; printf '\\n::exit:: %s\\n' "$?"`
  const direct = (await hasDirectShell()) ? await runDirectly(command) : null
  if (direct) return direct
  for (let attempt = 1; attempt <= 2; attempt++) {
    const r = await run(`You are a helper of a workflow the user launched on ${ROOT}, whose script cannot run commands itself. Run exactly this command, once, and do nothing else:\n\n${command}`, { label: `${label}.${attempt}`, phase: phaseName, schema: RELAY_SCHEMA, model: 'haiku', effort: 'low' })
    const relayed = r && parseShell(r.output)
    if (relayed) return relayed
  }
  return null
}

const utf8Length = (s) => encodeURIComponent(s).replace(/%../g, '-').length

// Reads an output too long to come back in one piece, checking that every part arrives whole.
async function shLines(cmd, label, phaseName) {
  const listed = await sh(`f=$(mktemp) || exit\n{\n${cmd}\n} > "$f" || { rm -f "$f"; exit 1; }\necho "file $f"\nLC_ALL=C awk -v max=${(await hasDirectShell()) ? 12000 : 2500} '{ l = length($0) + 1; if (n && b + l > max) { print s, NR - 1, b; n = 0; b = 0 } if (!n) s = NR; n++; b += l } END { if (n) print s, NR, b; print "lines", NR }' "$f"`, label, phaseName)
  const file = /^file (\/\S+)$/m.exec(listed?.out || '')?.[1]
  if (!file) return null
  const ranges = [...listed.out.matchAll(/^(\d+) (\d+) (\d+)$/gm)].map((m) => m.slice(1).map(Number))
  const listedLines = ranges.reduce((last, [start, end]) => (start === last + 1 ? end : NaN), 0)
  const isWhole = listedLines === Number(/^lines (\d+)$/m.exec(listed.out)?.[1])
  const parts = await parallel((isWhole ? ranges : []).map(([start, end, bytes]) => async () => {
    for (let attempt = 1; attempt <= 3; attempt++) {
      const r = await sh(`sed -n '${start},${end}p' ${file}`, `${label} ${start}-${end}`, phaseName)
      if (r && r.out.split('\n').length === end - start + 1 && utf8Length(r.out) === bytes - 1) return r.out.split('\n')
    }
    return null
  }))
  await sh(`rm -f ${file}`, `${label} done`, phaseName)
  return isWhole && parts.every(Boolean) ? parts.flat() : null
}

const COMMENT_SYNTAX = {
  c: /\.(c|cc|cjs|cpp|cs|css|cts|dart|go|gradle|groovy|h|hh|hpp|java|js|jsx|kt|kts|less|m|mjs|mm|mts|proto|rs|sass|scala|scss|styl|swift|ts|tsx|zig)$/i,
  markup: /\.(astro|htm|html|svelte|vue|xml)$/i,
  hash: /\.(bash|cmake|cfg|coffee|ex|exs|gql|graphql|jl|mk|nix|pl|pm|py|pyi|r|rb|sh|tf|toml|yaml|yml|zsh)$/i,
}

// Prints the line count of a file whose lines in the given ranges hold a comment:
// tokens inside a string or a URL do not count, every line of a block comment does.
// Reads one "@ start,count" line per range, "@@", then the file.
const COMMENT_SCAN = String.raw`BEGIN {
  q = sprintf("%c", 39)
  str = "\"([^\"\\\\]|\\\\.)*\"|" q "([^" q "\\\\]|\\\\.)*" q "|` + '`' + String.raw`([^` + '`' + String.raw`\\\\]|\\\\.)*` + '`' + String.raw`"
  if (syntax == "c") tok = "//|/[*]"
  else if (syntax == "markup") tok = "//|/[*]|<!--"
  else if (syntax == "hash") tok = "#|\"\"\"|" q q q
  else tok = "//|/[*]|[(][*]|<!--|#|--|\"\"\"|" q q q "|;"
  close_of["/*"] = "*/"; close_of["(*"] = "*)"; close_of["<!--"] = "-->"
  close_of["\"\"\""] = "\"\"\""; close_of[q q q] = q q q
}
!body {
  if ($0 == "@@") body = 1
  else { split($2, r, ","); first[++n] = r[1]; last[n] = r[1] + (r[2] == "" ? 1 : r[2]) - 1 }
  next
}
{
  line++
  while (k < n && line > last[k + 1]) k++
  inside = k < n && line >= first[k + 1]
  hit = open != "" || (syntax == "markup" && index($0, "<!--"))
  s = $0
  while (1) {
    if (open != "") {
      if (!(i = index(s, open))) break
      s = substr(s, i + length(open)); open = ""
    }
    if (!match(s, str "|" tok)) break
    t = substr(s, RSTART, RLENGTH); before = substr(s, 1, RSTART - 1); s = substr(s, RSTART + RLENGTH)
    if (!(t in close_of) && index("\"` + '`' + String.raw`" q, substr(t, 1, 1))) continue
    if (before ~ /\\$/ || (t == "//" && before ~ /[a-zA-Z]:$/ && s !~ /^[ \t]/) || (t == ";" && before !~ /(^|[ \t])$/)) continue
    hit = 1
    if (!(t in close_of)) break
    open = close_of[t]
  }
  if (hit && inside) found = 1
}
END { if (found) print line }`

const SCAN_FILES = 400

// Maps each file with a comment in scope to its line count; null when the scan failed.
async function scanComments(files, base, label, phaseName) {
  const scans = await parallel(Array.from({ length: Math.ceil(files.length / SCAN_FILES) }, (_, c) => async () => {
    const chunk = files.slice(c * SCAN_FILES, (c + 1) * SCAN_FILES)
    const rows = chunk.map((f) => `${Object.keys(COMMENT_SYNTAX).find((k) => COMMENT_SYNTAX[k].test(f)) || 'any'} ${shellQuote(f)}`)
    const ranges = base ? `git --literal-pathspecs diff --no-ext-diff --no-color -U0 ${base} -- "$f" | sed -n 's/^@@ [^+]*+\\([0-9,]*\\) @@.*/@ \\1/p'` : 'echo "@ 1,99999999"'
    const r = await sh(`scan() {\n  i=$((i + 1)); f=$2\n  [ -f "$f" ] || return 0\n  n=$({ ${ranges}; echo @@; cat -- "$f"; } | awk -v syntax="$1" '${COMMENT_SCAN}')\n  [ -z "$n" ] || { m=$((m + 1)); echo "$i $n"; }\n}\n${rows.map((l) => `scan ${l}`).join('\n')}\necho "scanned $i $((m + 0))"`, `${label}${c ? ` ${c + 1}` : ''}`, phaseName)
    const found = [...(r?.out || '').matchAll(/^(\d+) (\d+)$/gm)].map((m) => [chunk[m[1] - 1], Number(m[2])])
    return r?.out.endsWith(`scanned ${chunk.length} ${found.length}`) ? found : null
  }))
  return scans.every(Boolean) ? Object.fromEntries(scans.flat()) : null
}

// A direct command is killed after ten minutes, with everything it started, and
// some checks last longer: this one runs as a background job.
async function runCheck(command, label, phaseName) {
  const run = `out=$(mktemp); ( cd ${shellQuote(ROOT)} && {\n${command}\n} ) > "$out" 2>&1 < /dev/null; code=$?; tail -c 4000 "$out"; rm -f "$out"`
  let r = null
  try {
    const started = (await hasDirectShell()) && await codemode.OutpostExec({ command: `${run}; printf '\\n::exit:: %s\\n' "$code"`, description: label, runInBackground: 'untilDone' })
    const jobId = /\bas job ([\w-]+)/.exec(started || '')?.[1]
    if (jobId) {
      let running = true
      for (let waits = 0; running && !r && waits < 40; waits++) {
        const text = await codemode.JobOutput({ jobId, timeoutSeconds: 225 })
        r = parseShell(text)
        running = /still running/.test(text)
      }
      if (running && !r) await codemode.JobStop({ jobId })
    } else {
      r = await sh(`${run}; exit $code`, label, phaseName)
    }
  } catch {}
  return r && { passed: r.code === 0, output: r.out }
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

function normalizeDimensions(raw, inScope, { expandDirs = false } = {}) {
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
      title: 'Files the scout left out',
      focus: 'No other finder has these files: attack them from whatever angle they suggest, down to the invariants they could break, the callers that depend on them and the docs or copy they contradict.',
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

log(`scope ${SCOPE}${BASE ? ` against ${BASE.slice(0, 8)}` : ''}, a comment pass, then up to ${MAX_ROUNDS} review round(s), scout and implementers on ${MODEL}, simplify afterwards`)

phase('Prepare')
// A file only moved, with no edit, is left out: its new path would read as all new.
const launchFiles = await shLines(SCOPE === 'codebase' ? `${GIT} ls-files` : `git cat-file -e '${BASE}^{commit}' && ${GIT} diff -M --name-status ${BASE} | awk -F'\\t' '$1 != "R100" { print $NF }'`, 'list files', 'Prepare')
const [launchHead, ...dirty] = (await sh(`git rev-parse HEAD\n${GIT} status --porcelain --untracked-files=all | head -n 20`, 'read tree', 'Prepare'))?.out.split('\n').filter(Boolean) || []
const launch = launchFiles && !dirty.length && /^[0-9a-f]{40,64}$/.test(launchHead || '') ? { files: launchFiles, head: launchHead } : null
if (!launch) {
  stopReason = 'prepare-failed'
  stopDetail = dirty.length ? `uncommitted changes, which the stages would discard: ${dirty.join(', ')}` : 'the files in scope or HEAD could not be read'
  log(stopDetail)
}

async function commentPass(mode, files, base, tag) {
  let candidates = commentCandidates(files)
  if (!candidates.length) return { result: null, error: null, skipped: 'no comment-carrying file to audit' }
  const lines = await scanComments(candidates, base, `scan ${tag}`, 'Comments')
  if (lines) candidates = candidates.filter((f) => Object.hasOwn(lines, f))
  else log(`${tag} comment pass: the comment scan failed; every candidate goes to Comment Sicko`)
  if (!candidates.length) return { result: null, error: null, skipped: 'no file with a comment in scope' }
  const commentArgs = { mode, root: ROOT, files: candidates, lines: lines || {}, context: input.context, tag }
  if (base) commentArgs.base = base
  if (CHECKS) commentArgs.checks = CHECKS
  if (CHECK_CMD && mode === 'full') commentArgs.checkCmd = CHECK_CMD
  commentArgs.model = MODEL
  const { result, error } = await runChild(input.noCommentsScript, commentArgs, `${tag} comment pass`)
  if (result) {
    for (const f of result.commit?.files || []) {
      commentTouched.add(f)
      cleanStreak.delete(f)
    }
  }
  return { result, error, skipped: null }
}

function commentFailure(pass) {
  if (pass.error) return pass.error
  const commit = pass.result?.commit
  return commit && !commit.clean ? `its commit is incomplete or could not be read (${commit.reason})` : null
}

let passBase = BASE

async function scoutRound(round, inScope, expandDirs) {
  const scout = await run(scoutPrompt(inScope, { base: BASE, context: CONTEXT, intent: intentText() }), { label: `scout @${round}`, phase: 'Scout', schema: DIMENSIONS_SCHEMA, ...SCOUT_OPTS })
  if (!scout) return { stop: 'agent-failed', detail: `the scout of round ${round} died` }
  return { stop: null, ...normalizeDimensions(scout.dimensions, inScope, { expandDirs }) }
}

const loopBase = LOOP_START || launch?.head

async function filesTheLoopChanged() {
  const listed = await shLines(`${GIT} diff --no-renames --name-only ${loopBase} HEAD`, 'list loop changes', 'Review')
  return listed || [...new Set([...allFixes.flatMap((f) => f.files), ...commentTouched])].sort()
}

function confirmationDimension(files) {
  return {
    key: 'loop-changes',
    title: 'What the review loop itself changed',
    focus: 'Every fix, comment pass and redesign this loop committed, read together as one change: fixes that contradict or undo each other, a caller, test or doc one of them left behind, a rule one establishes and another breaks.',
    files,
    since: loopBase,
    production: true,
  }
}

function updateStreaks(inScope, dimensions, review, fixed) {
  const failed = new Set(review.finderFailures || [])
  const expand = (entry) => (entry.endsWith('/') ? inScope.filter((f) => f.startsWith(entry)) : [entry])
  const filesOf = (dims) => new Set(dims.flatMap((d) => d.files.flatMap(expand)))
  const unread = filesOf(dimensions.filter((d) => failed.has(d.key)))
  const flagged = new Set((review.findings || []).filter((f) => f.status !== 'refuted').map((f) => f.file))
  for (const f of filesOf(dimensions)) {
    if (flagged.has(f)) cleanStreak.delete(f)
    else if (!unread.has(f)) cleanStreak.set(f, (cleanStreak.get(f) || 0) + 1)
  }
  for (const f of fixed.flatMap((x) => x.files || [])) cleanStreak.delete(f)
}

async function runTriage(round, candidates, findings, threshold) {
  const triage = { failed: false, productionIds: [] }
  if (!candidates.length) return triage
  const t = await run(triagePrompt(candidates, findings), { label: `triage @${round}`, phase: 'Triage', schema: TRIAGE_SCHEMA, ...TRIAGE_OPTS })
  if (!t) {
    triage.failed = true
    triage.productionIds = candidates.map((f) => f.id)
    log(`round ${round}: the triage agent died; every ${threshold}-or-higher fix is assumed to have changed production behaviour`)
  } else {
    const isProduction = (v) => v.kinds.some((k) => CHANGE_KINDS[k] && CHANGE_KINDS[k].production)
    triage.productionIds = candidates
      .filter((f) => {
        const verdicts = t.verdicts.filter((v) => v.id === f.id)
        return !verdicts.length || verdicts.some((v) => !v.kinds.length || isProduction(v))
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

function parseRedesignDiff(lines) {
  const changes = []
  for (const l of lines) {
    const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(l)
    const u = /^new (\d+) (.+)$/.exec(l)
    if (m) changes.push({ path: m[3], tracked: true, binary: m[1] === '-', added: +m[1] || 0, deleted: +m[2] || 0 })
    else if (u) changes.push({ path: u[2], tracked: false, binary: false, added: +u[1], deleted: 0 })
    else return null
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
    () => runCheck(CHECK_CMD, `check before redesign @${round}`, 'Design'),
  ])
  if (!skeptic) return { applied: false, why: 'the skeptic died' }
  if (skeptic.cons.length) return { applied: false, why: `the skeptic found costs: ${skeptic.cons.join('; ')}` }
  if (!baseline?.passed) return { applied: false, why: baseline ? 'the check already fails without it' : 'the check before the redesign could not run' }
  const start = (await sh('git reset -q --hard HEAD && git clean -fdq && git rev-parse HEAD', `HEAD before redesign @${round}`, 'Design'))?.out.trim()
  if (!/^[0-9a-f]{40,64}$/.test(start || '')) return { applied: false, why: 'the tree could not be read before it' }

  const impl = await run(redesignPrompt(proposal), { label: `redesign ${proposal.file} @${round}`, phase: 'Design', ...REDESIGN_OPTS, schema: REDESIGN_SCHEMA })
  const diff = await shLines(`${GIT} diff --no-renames --numstat ${start}\n${GIT} ls-files -o --exclude-standard | while IFS= read -r f; do echo "new $(($(wc -l < "$f"))) $f"; done`, `redesign diff @${round}`, 'Design')
  const changes = diff && parseRedesignDiff(diff)
  let why = !impl ? 'the implementer died' : !impl.done ? `the implementer gave up: ${impl.reason}` : !changes ? 'its diff could not be read' : redesignGate(proposal, changes)
  if (!why) {
    const after = await runCheck(`git add -A\n${CHECK_CMD}`, `check after redesign @${round}`, 'Design')
    why = after?.passed ? null : after ? `the check fails with it: ${after.output.slice(-500)}` : 'the check after the redesign could not run'
  }

  const paths = (changes || []).map((c) => c.path)
  const isClean = async (label) => (await sh('[ -z "$(git status --porcelain)" ]', label, 'Design'))?.code === 0
  if (why) {
    await sh(`git reset -q --hard ${start} && git clean -fdq`, `restore after redesign @${round}`, 'Design')
    const restored = await isClean(`tree after redesign @${round}`)
    return { applied: false, why, dirty: restored ? [] : paths.length ? paths : ['(redesign restore failed: run git status)'] }
  }
  await sh('git checkout -q -- . && git clean -fdq', `drop check outputs @${round}`, 'Design')
  await run(redesignCommitPrompt(proposal), { label: `commit redesign @${round}`, phase: 'Design', ...COMMIT_OPTS })
  const sha = (await sh('git rev-parse HEAD', `HEAD after redesign @${round}`, 'Design'))?.out.trim()
  if (!sha || sha === start || !(await isClean(`tree after redesign @${round}`))) return { applied: false, why: 'its commit agent did not commit it cleanly', dirty: paths }
  const committed = await shLines(`${GIT} diff --name-only --no-renames ${start} HEAD`, `redesigned files @${round}`, 'Design')
  return { applied: true, commitSha: sha, files: committed || paths, netLines: netLines(changes) }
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
  const fullScope = [...new Set([...launch.files, ...allFixes.flatMap((f) => f.files || []), ...commentTouched])].sort()
  const active = fullScope.filter((f) => (cleanStreak.get(f) || 0) < QUIET_ROUNDS)
  const confirmation = confirmNext || (fullScope.length > 0 && active.length === 0)
  confirmNext = false
  const inScope = confirmation ? await filesTheLoopChanged() : active
  if (confirmation && !inScope.length) {
    stopReason = 'converged'
    log(`round ${round}: the loop changed nothing left to confirm; the review loop is done`)
    break
  }
  const setAside = fullScope.length - active.length
  if (confirmation) log(`round ${round}: confirmation round, one finder over the ${inScope.length} file(s) the loop changed`)
  else if (setAside) log(`round ${round}: ${setAside} file(s) set aside after ${QUIET_ROUNDS} clean rounds untouched`)
  if (!confirmation) phase('Scout')
  const scouted = confirmation
    ? { stop: null, dimensions: [confirmationDimension(inScope)], missing: [] }
    : fullScope.length
      ? await scoutRound(round, inScope, setAside > 0)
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
  reviewArgs.implementerModel = MODEL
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
  if (reasons.length === 0 && setAside && !confirmation) {
    confirmNext = true
    log(`round ${round}: quiet over the ${inScope.length} active file(s); a last finder reads everything the loop changed before it ends`)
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
    ? `round ${MAX_ROUNDS} was quiet over its active files but the ${MAX_ROUNDS}-round backstop left no round to confirm it`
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
let preSimplify = null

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
    preSimplify = /^[0-9a-f]{40,64}$/m.exec((await sh('git rev-parse HEAD', 'read HEAD', 'Simplify'))?.out || '')?.[0] || sp.result?.head || passBase
    phase('Simplify')
    const simplifyArgs = { scope: SCOPE, root: ROOT, pruneExts: input.pruneExts, skipComments: true, seeds: [...(sp.result ? sp.result.seeds : []), ...debt.refactors.map((r) => ({ kind: 'debt', ...r }))] }
    if (BASE) simplifyArgs.base = BASE
    if (CHECK_CMD) simplifyArgs.checkCmd = CHECK_CMD
    if (input.excludePattern) simplifyArgs.excludePattern = EXCLUDE_PATTERN
    simplifyArgs.applyModel = MODEL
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

if (simplify.ran && !simplify.result.commit?.clean) {
  closingSkipped = `simplify's commit is incomplete or could not be read (${simplify.result.commit?.reason})`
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
      ...(simplify.result.seeds?.files || []),
      ...(simplify.result.unaccountedFiles || []),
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
        const { dimensions, missing } = normalizeDimensions(scout.dimensions, reshapeFiles, { expandDirs: true })
        if (missing.length) closingReview.unassignedFiles = missing
        phase('Review')
        log(`closing review over ${reshapeFiles.length} reshaped file(s): ${dimensions.length} finder(s)`)
        const reviewArgs = { scope: preSimplify ? 'since' : 'codebase', root: ROOT, dimensions, context: input.context, loopFields: true }
        if (preSimplify) reviewArgs.base = preSimplify
        if (CHECKS) reviewArgs.checks = CHECKS
        reviewArgs.implementerModel = MODEL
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

// What a child that returned a result still failed at.
function childFailures(what, r) {
  return r ? [
    r.stopReason && r.stopReason !== 'converged' && `${what} ended on ${r.stopReason}`,
    ['fixup-died', 'unverified'].includes(r.verification) && `nothing verified ${what} (${r.verification})`,
    (r.checkFailures || r.unresolvedCheckFailures || []).length && `the check still fails after ${what}`,
    [...(r.deadBatches || []), ...(r.revertedBatches || [])].some((b) => !b.reverted) && `${what} left the edits of a failed batch in place`,
  ] : []
}

const failedStages = [
  ...childFailures('the opening comment pass', openingComments),
  ...childFailures('the seeds comment pass', seedsComments),
  debtReview.error,
  simplify.error,
  ...childFailures('simplify', simplify.result),
  ...childFailures('the comment pass after simplify', afterSimplifyComments),
  closingSkipped,
  closingReview.error,
  closingReview.review?.findings.some((f) => canJustifyAnotherRound(f) && [f.status, f.outcome].includes('agent_failed')) && 'an agent of the closing review died, leaving a medium or higher finding unverified or unfixed',
  closingReview.review?.finderFailures?.length && `finder(s) ${closingReview.review.finderFailures.join(', ')} of the closing review failed`,
  ...childFailures('the final comment pass', finalComments),
].filter(Boolean)

log(`done: ${rounds.length} review round(s), stop reason ${stopReason}, ${allFixes.length} fix(es) in the loop, simplify ${simplify.ran ? 'ran' : `skipped (${simplify.skipped})`}, closing review ${closingReview.ran ? 'ran' : `skipped (${closingReview.skipped})`}`)

return {
  model: MODEL,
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
  failedStages,
  seedsComments,
  debtReview,
  simplify,
  afterSimplifyComments,
  closingReview,
  finalComments,
  closingSkipped,
}
