export const meta = {
  name: 'no-comments',
  description: 'Strip comments over a file list with Comment Sicko and audit each batch; then fix what the accepted flags name and encode the claimed constraints (full), return them as seeds (flags), or only report them (delete-only); commits what it changed',
  phases: [
    { title: 'Sicko', detail: 'Comment Sicko, per batch of files', model: 'opus' },
    { title: 'Audit', detail: 'an auditor per batch; a rejected batch is reverted and rerun once', model: 'opus' },
    { title: 'Fix', detail: 'full mode: fix what the accepted flags name and encode the constraints' },
    { title: 'Verify', detail: 'full mode: the check command, then an Opus fix-up only when it fails', model: 'opus' },
    { title: 'Commit', detail: 'Sonnet commits the pass', model: 'sonnet' },
  ],
}

const MODES = ['full', 'flags', 'delete-only']

const input = typeof args === 'string' ? JSON.parse(args) : args

if (!input || !MODES.includes(input.mode)) {
  throw new Error(`args.mode must be one of ${MODES.join(', ')}`)
}
if (typeof input.root !== 'string' || !input.root.startsWith('/')) {
  throw new Error('args.root: the absolute project root is required')
}
if (input.base !== undefined && (typeof input.base !== 'string' || !/^[0-9a-f]{7,64}$/.test(input.base))) {
  throw new Error('args.base: the hex commit bounding the diff whose comments are in scope; omit it to audit every comment in the files')
}
if (!Array.isArray(input.files) || input.files.some((f) => typeof f !== 'string' || !f.trim())) {
  throw new Error('args.files: string[] of the repo-relative files to audit is required')
}
for (const key of ['context', 'checks', 'checkCmd', 'model', 'tag']) {
  if (input[key] !== undefined && (typeof input[key] !== 'string' || !input[key].trim())) {
    throw new Error(`args.${key}: a non-empty string when given; omit it otherwise`)
  }
}
if (input.lines !== undefined && (!input.lines || typeof input.lines !== 'object' || Array.isArray(input.lines)
  || Object.values(input.lines).some((n) => !Number.isInteger(n) || n < 0))) {
  throw new Error('args.lines: an object mapping a file to its line count when given; omit it otherwise')
}

const ROOT = input.root
const BASE = input.base || null
const MODE = input.mode
const FILES = [...new Set(input.files.map((f) => f.trim()))]
const CHECKS = input.checks ? input.checks.trim() : null
const CHECK_CMD = MODE === 'full' && input.checkCmd ? input.checkCmd.trim() : null
const TAG = input.tag ? `@${input.tag.trim()}` : ''
const LINES = input.lines || {}
const BATCH_LINES = 2000
const BATCH_FILES_MAX = 15
const UNKNOWN_FILE_LINES = BATCH_LINES / 5
const FIX_GROUP_MAX = 20

const SICKO_OPTS = { model: 'opus', effort: 'high' }
const AUDIT_OPTS = { model: 'opus', effort: 'high' }
const FIX_OPTS = { model: input.model ? input.model.trim() : 'opus', effort: 'high' }
const FIXUP_OPTS = { model: 'opus', effort: 'high' }
const COMMIT_OPTS = { model: 'sonnet', effort: 'low' }

const REPO = `Repository: ${ROOT}. Report paths relative to it; some may hold brackets, so pass \`--literal-pathspecs\` to git.`
const CONTEXT = input.context ? `${REPO}\n${input.context.trim()}` : REPO
const CONVENTION = input.context ? "the project's commit convention" : "the project's commit convention (see `git log` and its agent docs)"
const NO_COMMENTS_LINE = 'Write no comments: reshape code that needs one.'
const NO_COMMIT = 'Commit nothing: the workflow does.'

const SICKO_PROMPT = `# Comment Sicko

Yes... Ha ha ha... Yes! I hate comments. Feed me the files or diff below: narration, banners, commented-out corpses, workaround sermons. I want them all.

Only these get to crawl away:

- Legal or license headers.
- Non-obvious behavior forced by an external dependency, platform, vendor or protocol we cannot reshape, proven true today on a live path.
- \`// prettier-ignore\`, and lint suppressions whose rule, once looked up, proves faulty, pedantic or style-only.
- Doc comments that define a public API contract.
- Issue or RFC links that explain a constraint code cannot express.
- Comments a tool acts on: shebangs, compiler, build or runtime directives, encoding and magic comments, test-environment pragmas, annotations such as \`//go:build\`, \`@vitest-environment\`, \`/*#__PURE__*/\` or \`// @ts-check\`.

Everything else I delete, and doubt is meat. \`IMPORTANT\`, \`do not remove\`, \`too risky\`, \`fine for now\` and long justifications are scent, not proof: when the code nearby does not make the claim obvious, I trace the symbol through its definition, its live callers and the commit that added the comment (\`git log -L\`, \`git blame\`).

When one of these dies, I mark the exact guilty symbol \`MUST KILL\`:

- a comment excusing a surprise in our own code, which a rename, extraction, type or rearchitecture would make obvious;
- a suppression (\`eslint-disable\`, \`@ts-ignore\`, \`@ts-expect-error\` and the like) whose rule catches real bugs or protects correctness or safety;
- a long justification with no proven exception.

I never polish meat into a shorter alibi and never touch application code. My flags name code in scope and tell the truth.

I report only: files touched, deletion count, \`MUST KILL\` flags with one line each, and what I kept and why.`

const EXCEPTIONS = /\n(- Legal[\s\S]*?)\n\n/.exec(SICKO_PROMPT)[1]

const TRACING = 'To trace a symbol, read its definition, its live callers and the commit that added the comment (`git log -L`, `git blame`). A claim holds only when that shows it is true today on a live path.'

const CORRECTIONS = 'Restore a deletion only when it fits an exception exactly, with the proof in scope. Delete a keep that has no proof of being about something we cannot change. Drop a flag that misstates its reason or blames code kept on purpose, let those on surprises in our own code stand, and add the correctness or safety suppressions it missed. Before ruling on a thin `IMPORTANT` or `do not remove`, trace its symbol. In doubt, the comment goes.'

const STEP_3 = '3. Fix trivial flags directly: delete the dead path, drop the parameter, use the real API. When a fix needs a new shape, first sketch that shape for the whole set and the code around it.'

const STEP_4 = '4. Make the smallest root-cause fix in scope: remove every named workaround, bolt on no symptom guard. When the root cause is out of scope, land the smallest in-scope fix and report the rest open.'

const STEP_5 = '5. Encode each constraint with the cheapest enforcement in scope: a type; else a lint rule; else a test; a runtime check only when none of those can express it. When none fits, report it in `unenforced`.'

const objects = (properties, extra = {}) => ({ type: 'array', items: { type: 'object', properties, required: Object.keys(properties) }, ...extra })
const STRING = { type: 'string' }
const STRINGS = { type: 'array', items: STRING }

const SICKO_SCHEMA = {
  type: 'object',
  properties: {
    touchedFiles: STRINGS,
    deletions: { type: 'integer' },
    mustKills: objects({ file: STRING, symbol: STRING, reason: STRING }),
    skips: objects({ file: STRING, comment: STRING, reason: STRING }),
  },
  required: ['touchedFiles', 'deletions', 'mustKills', 'skips'],
}

const AUDIT_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['accept', 'reject'] },
    failure: { type: 'string', description: 'For reject, in one sentence. Else empty.' },
    restored: objects({ file: STRING, comment: STRING, reason: { type: 'string', description: 'The exception it fits and the proof.' } }),
    deletedKeeps: { type: 'integer', description: 'How many of its keeps you deleted.' },
    mustKills: objects({ file: STRING, symbol: STRING, reason: { type: 'string', description: 'One line: the surprise a reshape removes, or the correctness a suppression guards.' } }, { description: 'Every flag that stands, its own and those you add.' }),
    constraints: objects({ file: STRING, symbol: STRING, constraint: { type: 'string', description: 'What the comment claimed, quoted or restated exactly.' } }, { description: 'Every deleted comment that claimed a constraint (`do not remove`, `do not change wording`, `talk to X before changing`) on something we can change.' }),
  },
  required: ['verdict', 'failure', 'restored', 'deletedKeeps', 'mustKills', 'constraints'],
}

const FIX_SCHEMA = {
  type: 'object',
  properties: {
    shapeSketch: { type: 'string', description: 'Empty when every fix was trivial.' },
    fixes: objects({ symbol: STRING, description: { type: 'string', description: 'One sentence: what changed.' } }),
    encodings: objects({ constraint: STRING, kind: { type: 'string', enum: ['type', 'lint', 'test', 'runtime-check'] }, where: { type: 'string', description: 'The symbol, rule or test that enforces it.' } }),
    unenforced: objects({ constraint: STRING, file: STRING, sketch: { type: 'string', description: 'The out-of-scope work that would enforce it.' } }),
    open: objects({ item: STRING, reason: STRING }),
  },
  required: ['shapeSketch', 'fixes', 'encodings', 'unenforced', 'open'],
}

const FAILURES = objects({ file: STRING, message: STRING })

const FIXUP_SCHEMA = {
  type: 'object',
  properties: {
    fixed: { ...STRINGS, description: 'One line per repair.' },
    remaining: { ...FAILURES, description: 'What the pass broke and you could not repair.' },
    preexisting: { ...FAILURES, description: 'What already failed before the pass.' },
  },
  required: ['fixed', 'remaining', 'preexisting'],
}

const COMMIT_SCHEMA = {
  type: 'object',
  properties: {
    discarded: { ...STRINGS, description: 'Check outputs you deleted.' },
    problem: { type: 'string', description: 'Why something is left uncommitted. Empty when nothing is.' },
  },
  required: ['discarded', 'problem'],
}

function scopeBlock(files, failure) {
  const bound = BASE
    ? `Only the comments inside the hunks of \`git diff -U0 ${BASE} HEAD\`, as HEAD holds them, are in scope.`
    : 'Every comment in the files is in scope.'
  const guards = MODE === 'full'
    ? ''
    : ' Nothing in this pass reshapes code or runs checks, so a suppression whose rule protects correctness or safety stays in place, restored if it was deleted, its symbol marked `MUST KILL`.'
  return `${bound}${guards} Other agents edit other files at the same time: touch only these. ${NO_COMMIT}

Files:
${files.map((f) => `- ${f}`).join('\n')}${failure ? `\n\nAn earlier pass over these files was rejected and reverted: ${failure}` : ''}`
}

function sickoPrompt(batch, failure) {
  return `${REPO}

${SICKO_PROMPT}

${scopeBlock(batch, failure)}`
}

function auditPrompt(batch, sicko) {
  return `${CONTEXT}

Comment Sicko, an agent told to delete every comment, has just run over the files below; you audit its work. It had none of your context on purpose, so defer to its fresh eye. \`git diff HEAD\` over the files is its diff.

Only these comments are exempt:
${EXCEPTIONS}

Answer reject, naming the failure, when it edited application code or left the scope: the workflow reverts it and starts over. Otherwise correct its work yourself, editing nothing but comments. ${CORRECTIONS}

${TRACING}

${scopeBlock(batch)}

Its report (JSON):
${JSON.stringify(sicko)}`
}

function fixPrompt(flags, constraints, split) {
  return `${CONTEXT}

Comments were just stripped from this repository. Each flag below names code whose comment excused it; each constraint, a rule a deleted comment claimed about something we can change. Fix the code and encode the constraints.

${STEP_3}
${STEP_4}
${STEP_5}

In scope: what the flags and constraints name, the callers of a flagged symbol, and the test or lint config an encoding needs.

${CHECKS
    ? `Then run the checks that cover what you touched:\n${CHECKS}\nFix what they flag within the flags; when a check cannot pass that way, undo that fix and report it in \`open\`.`
    : 'Then run the tests that cover what you touched.'}

${NO_COMMENTS_LINE} ${NO_COMMIT}

Flags (JSON):
${JSON.stringify(flags)}

Constraints (JSON):
${JSON.stringify(constraints)}${split
    ? `\n\nThese are group ${split.index + 1} of ${split.count}, worked one after another; the earlier groups' edits are in the tree. Act only on yours, but sketch the shape against the whole set, consistent with the earlier sketches.\n\nThe whole set (JSON):\n${JSON.stringify({ flags: split.flags, constraints: split.constraints })}\n\nEarlier sketches:\n${split.sketches.length ? split.sketches.join('\n\n') : '(none)'}`
    : ''}`
}

function fixupPrompt(output) {
  return `${REPO}

A comment pass has just stripped comments and reshaped code here, uncommitted, and the project's check now fails:

${CHECK_CMD}

${output ? `Its output ends with:\n${output}\n\n` : ''}Repair what the pass broke with the smallest behaviour-preserving fixes until the check passes, in three rounds at most. A failure ${input.originalHead ?? 'HEAD'} already has is not yours: leave it. When the diff does not settle whose it is, run the failing part in a temporary worktree of that commit; never stash. ${NO_COMMENTS_LINE} ${NO_COMMIT}`
}

function commitPrompt(summary, ranChecks) {
  return `${CONTEXT}

A comment pass has just edited this repository, which was clean before. ${ranChecks.length ? `Delete the untracked files these check commands wrote, then commit` : 'Commit'} everything else \`git status\` lists, in one commit following ${CONVENTION}, with no attribution lines or trailers. The subject says comments were stripped${MODE === 'full' ? ', and code reshaped or constraints encoded when the list below has any' : ''}. The body may list:
${summary}${ranChecks.length ? `\n\nThe check commands:\n${ranChecks.join('\n')}` : ''}`
}

const AGENT_LIMIT_ERRORS = ['WorkflowAgentCapError', 'WorkflowBudgetExceededError']

async function run(prompt, opts) {
  try {
    return await agent(prompt, opts)
  } catch (err) {
    if (err && AGENT_LIMIT_ERRORS.includes(err.name)) throw err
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
  const file = /^file (\/[\w./-]+)$/m.exec(listed?.out || '')?.[1]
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

async function readTree(label, phaseName = 'Commit') {
  const r = await sh(`echo "head $(git rev-parse HEAD)"\ns=$(git -c core.quotePath=false status --porcelain --untracked-files=all) && printf '%s\\n' "\${s:-nothing}" | head -n 100 | sed 's/^/dirty /'`, label, phaseName)
  const after = (word) => r.out.split('\n').filter((l) => l.startsWith(`${word} `)).map((l) => l.slice(word.length + 1))
  const [head, dirty] = r ? [after('head')[0], after('dirty')] : []
  return /^[0-9a-f]{40,64}$/.test(head || '') && dirty.length ? { head, dirty: dirty[0] === 'nothing' ? [] : dirty.map((l) => l.slice(3)) } : null
}

// Records the working tree as a git tree, to tell later edits from the ones before it.
async function snapshot(label, phaseName) {
  const r = await sh('git add -A && git write-tree && git reset -q', label, phaseName)
  return /^[0-9a-f]{40,64}$/m.exec(r?.out || '')?.[0] ?? null
}

// The files a commit changed after `tree` was recorded: all of them when that cannot be told.
async function changedAfter(tree, commit, label) {
  if (!commit.committed) return []
  const files = tree && await shLines(`git -c core.quotePath=false diff --name-only --no-renames ${tree} HEAD`, label, 'Commit')
  return files ? commit.files.filter((f) => files.includes(f)) : commit.files
}

// Commits what the tree holds. The result covers every commit since `since`, as an
// agent may have committed its own work.
async function commitTree(prompt, label, since) {
  const nothing = { committed: false, commitSha: null, files: [], discarded: [], reason: 'nothing changed', clean: true }
  const before = await readTree(`${label} tree`)
  if (!before) return { commit: { ...nothing, reason: 'the tree could not be read, so nothing was committed', clean: false }, head: null }
  const start = since || before.head
  const hasEdits = before.dirty.length > 0
  const r = hasEdits ? await run(prompt, { label, phase: 'Commit', schema: COMMIT_SCHEMA, ...COMMIT_OPTS }) : null
  const after = hasEdits ? await readTree(`${label} result`) : before
  const committed = after && after.head !== start
  const files = committed ? await shLines(`git -c core.quotePath=false diff --name-only --no-renames ${start} HEAD`, `${label} files`, 'Commit') : []
  if (!after || !files) return { commit: { ...nothing, reason: 'what the commit holds could not be read', clean: false }, head: null }
  const clean = !after.dirty.length
  const reason = committed && clean ? null : !hasEdits ? nothing.reason : !r ? 'the commit agent died' : r.problem || (clean ? 'only check outputs were left' : `left uncommitted: ${after.dirty.join(', ')}`)
  return { commit: { committed, commitSha: committed ? after.head : null, files, discarded: r?.discarded || [], reason, clean }, head: after.head }
}

function batchesOf(list, size) {
  const out = []
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size))
  return out
}

function fixGroups(flags, constraints) {
  const items = [...flags.map((f) => ({ kind: 'flag', item: f })), ...constraints.map((c) => ({ kind: 'constraint', item: c }))]
  if (items.length <= FIX_GROUP_MAX) return [items]
  const byFile = new Map()
  for (const it of items) {
    if (!byFile.has(it.item.file)) byFile.set(it.item.file, [])
    byFile.get(it.item.file).push(it)
  }
  const groups = []
  let current = []
  const lists = [...byFile.values()].flatMap((list) => batchesOf(list, FIX_GROUP_MAX))
  for (const list of lists) {
    if (current.length && current.length + list.length > FIX_GROUP_MAX) {
      groups.push(current)
      current = []
    }
    current.push(...list)
  }
  if (current.length) groups.push(current)
  return groups
}

const empty = (extra = {}) => ({
  mode: MODE,
  batches: 0,
  deletions: 0,
  restored: [],
  reruns: 0,
  revertedBatches: [],
  deadBatches: [],
  mustKills: { applied: [], reported: [] },
  seeds: [],
  shapeSketch: [],
  encodings: [],
  unenforced: [],
  open: [],
  fixFiles: [],
  checkFailures: [],
  preexistingFailures: [],
  verification: 'not-configured',
  commit: null,
  head: null,
  ...extra,
})

if (FILES.length === 0) {
  log(`no-comments${TAG}: no file to audit`)
  return empty()
}

const batches = []
let batchLines = 0
for (const f of FILES) {
  const n = LINES[f] ?? UNKNOWN_FILE_LINES
  const last = batches[batches.length - 1]
  if (last && last.length < BATCH_FILES_MAX && batchLines + n <= BATCH_LINES) {
    last.push(f)
    batchLines += n
  } else {
    batches.push([f])
    batchLines = n
  }
}
log(`no-comments${TAG} (${MODE}): ${FILES.length} file(s) in ${batches.length} batch(es)${BASE ? `, comments in the diff against ${BASE.slice(0, 8)}` : ', every comment'}`)

// Other batches run git at the same time, hence the retries on a held index lock.
async function revert(batch, why) {
  const paths = batch.map(shellQuote).join(' ')
  const r = await sh(`for i in 1 2 3 4 5; do
  git --literal-pathspecs reset -q HEAD -- ${paths} && git --literal-pathspecs ls-files -z -- ${paths} | xargs -0 -r git --literal-pathspecs checkout HEAD -- && git --literal-pathspecs clean -fdq -- ${paths} && exit 0
  sleep 2
done
exit 1`, `revert${TAG}:${batch[0]}`, 'Audit')
  const reverted = r?.code === 0
  if (!reverted) log(`no-comments${TAG}: could not revert the batch starting at ${batch[0]} after ${why}; its unaudited edits stay in the tree`)
  return reverted
}

const NOTHING_TO_AUDIT = { verdict: 'accept', failure: '', restored: [], deletedKeeps: 0, mustKills: [], constraints: [] }

async function runBatch(batch) {
  let failure = null
  let reruns = 0
  for (let attempt = 1; attempt <= 2; attempt++) {
    const label = `${batch[0]}${batch.length > 1 ? ` +${batch.length - 1}` : ''}${TAG}${attempt > 1 ? ' rerun' : ''}`
    const sicko = await run(sickoPrompt(batch, failure), { label: `sicko:${label}`, phase: 'Sicko', schema: SICKO_SCHEMA, ...SICKO_OPTS })
    if (!sicko) {
      const reverted = await revert(batch, 'a dead Comment Sicko')
      return { batch, status: 'dead', at: 'Comment Sicko', reverted, reruns }
    }
    if (!sicko.deletions && !sicko.touchedFiles.length && !sicko.mustKills.length && !sicko.skips.length) {
      return { batch, status: 'accepted', sicko, audit: NOTHING_TO_AUDIT, reruns }
    }
    const touched = [...new Set([...batch, ...sicko.touchedFiles.filter((f) => !FILES.includes(f))])]
    const audit = await run(auditPrompt(batch, sicko), { label: `audit:${label}`, phase: 'Audit', schema: AUDIT_SCHEMA, ...AUDIT_OPTS })
    if (!audit) {
      const reverted = await revert(touched, 'a dead auditor')
      return { batch: touched, status: 'dead', at: 'auditor', reverted, reruns }
    }
    if (audit.verdict === 'accept') return { batch, status: 'accepted', sicko, audit, reruns }
    failure = audit.failure || 'the auditor named no failure'
    log(`no-comments${TAG}: batch ${batch[0]} rejected: ${failure}`)
    const reverted = await revert(touched, 'a rejected report')
    if (!reverted || attempt === 2) return { batch: touched, status: 'rejected', failure, reverted, reruns }
    reruns++
  }
}

phase('Sicko')
const results = (await pipeline(batches, (batch) => runBatch(batch))).map((r, i) => r || { batch: batches[i], status: 'dead', at: 'the batch stage', reverted: false, reruns: 0 })

const accepted = results.filter((r) => r.status === 'accepted')
const out = empty({
  batches: batches.length,
  deletions: accepted.reduce((n, r) => n + (r.sicko.deletions || 0) - r.audit.restored.length + (r.audit.deletedKeeps || 0), 0),
  restored: accepted.flatMap((r) => r.audit.restored),
  reruns: results.reduce((n, r) => n + r.reruns, 0),
  revertedBatches: results.filter((r) => r.status === 'rejected').map((r) => ({ files: r.batch, failure: r.failure, reverted: r.reverted })),
  deadBatches: results.filter((r) => r.status === 'dead').map((r) => ({ files: r.batch, at: r.at, reverted: r.reverted })),
})
const flags = accepted.flatMap((r) => r.audit.mustKills)
const constraints = accepted.flatMap((r) => r.audit.constraints)
log(`no-comments${TAG}: ${out.deletions} comment(s) deleted, ${out.restored.length} restored, ${flags.length} MUST KILL flag(s), ${constraints.length} constraint(s), ${out.revertedBatches.length} batch(es) rejected, ${out.deadBatches.length} dead`)

let fixDispatched = false
const strippedTree = out.deletions > 0 || flags.length || constraints.length ? await snapshot(`snapshot${TAG}`, 'Fix') : null
if (MODE === 'flags') {
  out.seeds = [
    ...flags.map((f) => ({ kind: 'must-kill', file: f.file, symbol: f.symbol, description: f.reason })),
    ...constraints.map((c) => ({ kind: 'constraint', file: c.file, symbol: c.symbol, description: c.constraint })),
  ]
} else if (MODE === 'delete-only') {
  out.mustKills.reported = flags
  out.unenforced = constraints.map((c) => ({ constraint: c.constraint, file: c.file, sketch: '' }))
} else if (flags.length || constraints.length) {
  phase('Fix')
  const groups = fixGroups(flags, constraints)
  fixDispatched = true
  for (const [k, group] of groups.entries()) {
    const gFlags = group.filter((g) => g.kind === 'flag').map((g) => g.item)
    const gConstraints = group.filter((g) => g.kind === 'constraint').map((g) => g.item)
    const fix = await run(fixPrompt(gFlags, gConstraints, groups.length > 1 ? { index: k, count: groups.length, flags, constraints, sketches: out.shapeSketch } : null), { label: `fix${TAG}${groups.length > 1 ? `.${k + 1}` : ''}`, phase: 'Fix', schema: FIX_SCHEMA, ...FIX_OPTS })
    if (!fix) {
      log(`no-comments${TAG}: fix agent ${k + 1} died; its flags are reported open`)
      out.mustKills.reported.push(...gFlags)
      out.unenforced.push(...gConstraints.map((c) => ({ constraint: c.constraint, file: c.file, sketch: 'the fix agent died before encoding it' })))
      out.open.push({ item: `fix group ${k + 1}`, reason: 'the fix agent died; anything it edited before dying is in the commit unverified by it' })
      continue
    }
    out.mustKills.applied.push(...fix.fixes)
    if (fix.shapeSketch && fix.shapeSketch.trim()) out.shapeSketch.push(fix.shapeSketch.trim())
    out.encodings.push(...fix.encodings)
    out.unenforced.push(...fix.unenforced)
    out.open.push(...fix.open)
  }
}

const unrevertedFiles = [...out.deadBatches, ...out.revertedBatches].filter((d) => !d.reverted).flatMap((d) => d.files)
out.verification = CHECK_CMD ? 'no-changes' : 'not-configured'
if (CHECK_CMD && (out.deletions > 0 || fixDispatched || unrevertedFiles.length > 0)) {
  phase('Verify')
  out.verification = 'ran'
  const check = await runCheck(CHECK_CMD, `check${TAG}`, 'Verify')
  if (!check?.passed) {
    log(`no-comments${TAG}: the check ${check ? 'fails' : 'could not run'} after the pass; a fix-up looks at it`)
    const fixup = await run(fixupPrompt(check?.output), { label: `fixup${TAG}`, phase: 'Verify', schema: FIXUP_SCHEMA, ...FIXUP_OPTS })
    if (!fixup) {
      out.verification = 'fixup-died'
      log(`no-comments${TAG}: the fix-up died; the pass is unverified`)
    } else {
      out.checkFailures = fixup.remaining
      out.preexistingFailures = fixup.preexisting
      if (!fixup.remaining.length && !fixup.preexisting.length) {
        const recheck = await runCheck(CHECK_CMD, `check after fixup${TAG}`, 'Verify')
        if (!recheck) out.verification = 'unverified'
        else if (!recheck.passed) out.checkFailures = [{ file: null, message: 'the check still fails after the fix-up, which named no failure' }]
      }
    }
  }
}

phase('Commit')
const summary = [
  `- ${out.deletions} comment(s) deleted`,
  ...out.mustKills.applied.map((f) => `- ${f.symbol}: ${f.description}`),
  ...out.encodings.map((e) => `- enforced by a ${e.kind} (${e.where}): ${e.constraint}`),
].join('\n')
const { commit, head } = await commitTree(commitPrompt(summary, [...new Set([fixDispatched && CHECKS, CHECK_CMD].filter(Boolean))]), `commit${TAG}`)
out.commit = commit
out.head = head
out.fixFiles = await changedAfter(strippedTree, commit, `fix files${TAG}`)
log(commit.committed ? `no-comments${TAG}: committed as ${commit.commitSha}` : `no-comments${TAG}: nothing committed (${commit.reason})`)

return out
