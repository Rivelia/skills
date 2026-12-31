export const meta = {
  name: 'adversarial-review',
  description: 'Adversarial code review over a scope: a finder per dimension, dedup at intake, skeptics, root-cause clusters, implementers that commit their own fixes',
  phases: [
    { title: 'Find', detail: 'one finder per dimension: Opus, or Sonnet for a dimension with no production code', model: 'opus' },
    { title: 'Dedup', detail: 'Sonnet checks a new finding against those registered in its file', model: 'sonnet' },
    { title: 'Verify', detail: 'a Sonnet materiality skeptic, then a technical one for medium and above', model: 'sonnet' },
    { title: 'Cluster', detail: 'Opus groups confirmed findings by root cause when one is medium or higher', model: 'opus' },
    { title: 'Implement', detail: 'one implementer per medium-or-higher cluster, then one per six low and nit findings; sequential, a commit per fix' },
    { title: 'Cover', detail: 'Opus checks whether a fix also closes its medium-or-higher siblings', model: 'opus' },
    { title: 'Cleanup', detail: 'after every implementer, its commits are listed and whatever it left uncommitted is discarded' },
  ],
}

const SCOPES = ['uncommitted', 'branch', 'unpushed', 'since', 'codebase']
const SEVERITIES = ['nit', 'low', 'medium', 'high', 'critical']

const input = typeof args === 'string' ? JSON.parse(args) : args

if (!input || !SCOPES.includes(input.scope)) {
  throw new Error(`args.scope must be one of ${SCOPES.join(', ')}`)
}
if (!input.root) throw new Error('args.root: absolute project root path is required')
if (input.scope !== 'codebase' && !input.base) {
  throw new Error('args.base: the commit bounding the diff is required for every scope except codebase')
}
if (!Array.isArray(input.dimensions) || input.dimensions.length === 0) {
  throw new Error('args.dimensions: non-empty [{key, title, focus, files: string[], production?: boolean}] is required; a files entry ending in / stands for every file in scope under that directory')
}
for (const d of input.dimensions) {
  if (!d || !d.key || !d.title || !d.focus || !Array.isArray(d.files) || d.files.length === 0) {
    throw new Error(`args.dimensions: every entry needs key, title, focus and a non-empty files list (offending: ${JSON.stringify(d)})`)
  }
  if (d.production !== undefined && typeof d.production !== 'boolean') {
    throw new Error(`args.dimensions: production is a boolean when given (offending: ${JSON.stringify(d)})`)
  }
  if (d.since !== undefined && !/^[0-9a-f]{7,64}$/.test(d.since)) {
    throw new Error(`args.dimensions: since is the hex commit whose later changes the finder reads, when given (offending: ${JSON.stringify(d)})`)
  }
}
if (typeof input.context !== 'string' || !input.context.trim()) {
  throw new Error('args.context: a string describing the project (stack, agent docs to quote, commit convention) is required')
}
if (input.loopFields !== undefined && typeof input.loopFields !== 'boolean') {
  throw new Error('args.loopFields: true to return the field merge-ready\'s loop reads (each finding\'s finder); omit it otherwise')
}
if (input.implementerModel !== undefined && (typeof input.implementerModel !== 'string' || !input.implementerModel.trim())) {
  throw new Error('args.implementerModel: a model name (e.g. opus, sonnet, haiku) when given; omit it to run the implementers on the session model')
}
if (input.intent !== undefined && (typeof input.intent !== 'string' || !input.intent.trim())) {
  throw new Error("args.intent: a non-empty string when given (the author's note on what the diff deliberately does); omit it otherwise")
}
if (input.checks !== undefined && (typeof input.checks !== 'string' || !input.checks.trim())) {
  throw new Error('args.checks: a non-empty string of check commands when given; omit it otherwise')
}
if (input.authorEnd !== undefined && (typeof input.authorEnd !== 'string' || !/^[0-9a-f]{7,64}$/.test(input.authorEnd) || input.scope === 'codebase')) {
  throw new Error("args.authorEnd: the hex commit the author's commits end at (HEAD at launch), only for a scope with a base; omit it otherwise")
}

const ROOT = input.root
const BASE = input.base || null
const DIMENSIONS = input.dimensions
const LOOP_FIELDS = input.loopFields === true
const CHECKS = input.checks ? input.checks.trim() : null
const INTENT = input.intent ? input.intent.trim() : null
const AUTHOR_END = input.authorEnd || null
const IMPLEMENTER_MODEL = input.implementerModel ? input.implementerModel.trim() : null
const MINOR_BATCH = 6

const rank = (severity) => SEVERITIES.indexOf(severity)
const isMinor = (e) => rank(e.finalSeverity) < rank('medium')

const finderOpts = (d) => (d.production === false ? { model: 'sonnet', effort: 'high' } : { model: 'opus', effort: 'medium' })
const DEDUP_OPTS = { model: 'sonnet', effort: 'medium' }
const CLUSTER_OPTS = { model: 'opus', effort: 'medium' }
const SIBLING_OPTS = { model: 'opus', effort: 'high' }
const skepticOpts = (severity) => ({ model: 'sonnet', effort: severity === 'nit' ? 'medium' : 'high' })
const implementerOpts = (severity) => ({ ...(IMPLEMENTER_MODEL ? { model: IMPLEMENTER_MODEL } : {}), effort: { nit: 'low', low: 'medium' }[severity] ?? 'high' })

const SCOPE_LABEL = {
  uncommitted: 'the work uncommitted at launch',
  branch: 'the branch diff',
  unpushed: 'the unpushed work',
  since: `the work since ${BASE}`,
  codebase: 'the entire codebase, every tracked file; there is no base commit',
}

const PROJECT = `Repository: ${ROOT}. Its paths may hold brackets, so pass \`--literal-pathspecs\` to git.
${input.context.trim()}
Review scope: ${SCOPE_LABEL[input.scope]}${BASE ? `, i.e. \`git diff ${BASE}\`` : ''}.`

const READ_ONLY = 'Read-only: change neither the repository nor its git state. You may run existing tests, and scratch scripts in /tmp, which you delete when done.'

function intentText() {
  const parts = []
  if (INTENT) parts.push(`<<<\n${INTENT}\n>>>`)
  if (AUTHOR_END) {
    const end = AUTHOR_END.slice(0, 9)
    parts.push(AUTHOR_END.startsWith(BASE) || BASE.startsWith(AUTHOR_END)
      ? 'The author made no commit in scope.'
      : `The messages of ${BASE.slice(0, 9)}..${end} state what the diff deliberately does. Read them per path (\`git log ${BASE.slice(0, 9)}..${end} -- <paths>\`): the range may hold hundreds.`)
    parts.push(`Every commit after ${end} was made by this review and carries none of the author's decisions.`)
  }
  return parts.length ? `The author's intent:\n${parts.join('\n')}` : ''
}

const INTENT_TEXT = intentText()

const DEAD_CODE = 'dead code (an unreachable branch, an unused export, an obsolete option)'
const STALE_TERMINOLOGY = "stale terminology (a term the project's docs mark as avoided or replaced, on any surface)"
const INCOMPLETE_FIX = 'a failure the author set out to fix that survives on a path the diff changed counts as introduced, at the severity of the failure'
const UNPROMPTED_BEHAVIOUR = 'batching calls, retrying a weak search'
const NON_INFERABLE_CONTRACT = 'a format, a limit, a fact about the environment'
const HOLLOW_TEST = "recomputes the implementation's formula or asserts what a stub returns"

const SEVERITY_SCALE = `Severity:
- critical: data loss or corruption, a security breach, a production crash.
- high: wrong behaviour in normal use; a hang or leak under normal load; a cost or quality regression on every request of a configuration (a cache miss, dropped context); a security or tenancy gap.
- medium: wrong behaviour on an edge path; a hard-to-hit leak or race; a breach of a convention the agent docs state; a false doc or comment a maintainer would act on.
- low: a false statement shipped to users; ${DEAD_CODE}; ${STALE_TERMINOLOGY}; a robustness gap with no effect today; a defect that needs an unusual setup (a rare platform, a chance collision, a process dying in a narrow window) and loses no data.
- nit: a cosmetic flaw that misleads no one (a typo, a name that breaks the pattern of those around it).`

const JUDGING = [PROJECT, READ_ONLY, INTENT_TEXT, SEVERITY_SCALE].filter(Boolean).join('\n\n')

const EXCLUSIONS = {
  'design-decision': "a behaviour or product choice that the code, the finding and the author's intent leave open",
  'new-infra': 'a new CI job or new infrastructure',
  'public-api': 'an export or public signature with a consumer outside this repo, or one the fix cannot update',
  schema: 'the DB schema, a new migration, or a migration the base commit holds (any migration in a codebase review)',
  dependency: 'a dependency change',
  'unnamed-file': 'a file other than those the findings name, their tests, and the direct callers of the code you change',
}
const EXCLUSION_KEYS = Object.keys(EXCLUSIONS)

const REFUTE_GROUNDS = {
  'style-preference': 'a style preference no quotable rule states',
  ...(input.scope === 'codebase' ? {} : { 'pre-existing': `a condition the diff neither introduced nor worsened; but ${INCOMPLETE_FIX}` }),
  'documented-tradeoff': 'a documented tradeoff covering this very regression, not merely a related one',
  'intended-removal': "a removal the author's intent states, item by item or as a rule, when the finding names nothing that still depends on what was removed",
  'unprompted-behaviour': `a deleted prompt instruction stating what a current model does unprompted (${UNPROMPTED_BEHAVIOUR}), not what it cannot infer (${NON_INFERABLE_CONTRACT})`,
  'hollow-test': `a deleted test that ${HOLLOW_TEST}, so no plausible regression would fail it`,
}
const REFUTE_GROUND_KEYS = Object.keys(REFUTE_GROUNDS)

const FINDINGS_SCHEMA = {
  type: 'object',
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'One line.' },
          file: { type: 'string', description: 'Repo-relative.' },
          line: { type: 'integer', description: 'In the current file.' },
          severity: { type: 'string', enum: SEVERITIES },
          description: { type: 'string', description: 'The mechanism, the input or timing that triggers it, and the consequence.' },
          evidence: { type: 'string', description: 'What you read (file:line) or ran that shows it.' },
          suggestedFix: { type: 'string', description: 'The smallest change that closes it.' },
        },
        required: ['title', 'file', 'line', 'severity', 'description', 'evidence', 'suggestedFix'],
      },
    },
  },
  required: ['findings'],
}

const DEDUP_SCHEMA = {
  type: 'object',
  properties: { duplicateOf: { type: ['integer', 'null'], description: 'The id of the same defect, or null.' } },
  required: ['duplicateOf'],
}

const MATERIALITY_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['refute', 'downgrade', 'upgrade', 'confirm'] },
    ground: { type: 'string', enum: [...REFUTE_GROUND_KEYS, 'none'], description: 'For refute; else none.' },
    severity: { type: 'string', enum: SEVERITIES, description: 'The one you settle on.' },
    reason: { type: 'string' },
  },
  required: ['verdict', 'ground', 'severity', 'reason'],
}

const TECHNICAL_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['refute', 'confirm'] },
    reason: { type: 'string', description: 'What you read or ran.' },
  },
  required: ['verdict', 'reason'],
}

const CLUSTER_SCHEMA = {
  type: 'object',
  properties: {
    clusters: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          leadId: { type: 'integer' },
          memberIds: { type: 'array', items: { type: 'integer' }, description: 'The lead included.' },
          rootCause: { type: 'string' },
        },
        required: ['leadId', 'memberIds', 'rootCause'],
      },
    },
  },
  required: ['clusters'],
}

const IMPL_OUTCOMES = {
  applied: 'fixed and committed',
  covered: "the tree no longer has the defect, for instance after another finding's fix",
  not_applied: 'the smallest fix is one of the kinds never applied',
  reverted: 'a check could not pass within the finding, so you undid the change',
}
const UNVERIFIED_OUTCOMES = { ...IMPL_OUTCOMES, refuted: 'the code disproves the defect' }

function implSchema(outcomes) {
  return {
    type: 'object',
    properties: {
      results: {
        type: 'array',
        description: 'One per finding to fix.',
        items: {
          type: 'object',
          properties: {
            id: { type: 'integer' },
            outcome: { type: 'string', enum: Object.keys(outcomes), description: Object.entries(outcomes).map(([k, v]) => `${k}: ${v}`).join('. ') },
            commitSha: { type: ['string', 'null'] },
            reason: { type: 'string', description: 'Why this outcome, in a sentence or two.' },
            excludedKind: { type: ['string', 'null'], enum: [...EXCLUSION_KEYS, null], description: 'For not_applied.' },
            plan: { type: 'string', description: 'For not_applied or reverted: the smallest fix, in enough detail to apply by hand. Else empty.' },
            notes: { type: 'string', description: 'What a fuller fix would add. Empty when nothing.' },
          },
          required: ['id', 'outcome', 'commitSha', 'reason', 'excludedKind', 'plan', 'notes'],
        },
      },
    },
    required: ['results'],
  }
}

const SIBLING_SCHEMA = {
  type: 'object',
  properties: { covered: { type: 'boolean' }, reason: { type: 'string' } },
  required: ['covered', 'reason'],
}

function briefText(e) {
  return `Finding #${e.id} [${e.severity}] ${e.title}\nLocation: ${e.file}:${e.line}\nDescription: ${e.description}`
}

function findingText(e, withFix = true) {
  return `${briefText(e)}\nEvidence: ${e.evidence}${withFix ? `\nSuggested fix: ${e.suggestedFix}` : ''}`
}

function finderPrompt(d) {
  const reads = d.since
    ? `the changes made to your files since ${d.since} (\`git diff ${d.since} HEAD -- <files>\`)`
    : input.scope === 'codebase' ? 'your files in full' : 'every hunk of your files'
  const others = DIMENSIONS.filter((o) => o !== d).map((o) => o.title)
  return `${JUDGING}

You are a finder. Read ${reads} and report every defect the severity scale rates, nits and dead code included, once you have verified it. Test a claim when that is cheap (a script, a library's source, an existing test).
- Report each defect once, at the line whose change fixes it.${input.scope === 'codebase' ? '' : `\n- Only what the diff introduced or worsened; but ${INCOMPLETE_FIX}.`}
- Judge a change by what it breaks, not by the commit that carries it. A deletion is a defect only when you can name what still depends on it; a deleted prompt instruction, only when it stated what a model cannot infer (${NON_INFERABLE_CONTRACT}), not what it does unprompted (${UNPROMPTED_BEHAVIOUR}).
- A false code comment counts only when acting on it would add or hide a bug.
- A missing test is no defect. A deleted one is when the code it covered still exists, unless it ${HOLLOW_TEST}.
- No style preference without a quotable rule, no speculative hardening.
- An empty list is a valid answer.

Your dimension: ${d.title}
Focus: ${d.focus}
Your files (\`dir/\` stands for every file in scope under it):
${d.files.map((f) => `- ${f}`).join('\n')}${others.length ? `\n\nOther finders cover: ${others.join('; ')}. Stay on yours, but report a defect your files expose even when its root is in theirs.` : ''}`
}

function dedupPrompt(f, candidates) {
  return `Is a new code-review finding the same defect as one already registered in ${f.file}? It is when one change at one location fixes both; related or nearby findings are not. In doubt, answer null.

Registered:
${candidates.map((c) => `- id ${c.id}, line ${c.line}: ${c.title}\n  ${c.description}`).join('\n')}

New, line ${f.line}: ${f.title}
${f.description}
Suggested fix: ${f.suggestedFix}`
}

function materialityPrompt(e) {
  return `${JUDGING}

You are the materiality skeptic: attack whether the finding below matters, refuting when its substance is in doubt. Take its mechanism as described; whether that is real is checked later.
- refute, on one of these grounds only:
${REFUTE_GROUND_KEYS.map((k) => `  - ${k}: ${REFUTE_GROUNDS[k]}`).join('\n')}
- downgrade: it matters, but less than claimed; an inflated severity never refutes. Rarity counts only when you can quote the config, seed data, docs or callers that show it.
- upgrade: its consequence sits in a higher tier.
- confirm: it matters as rated. That a change exceeds its commit's stated scope is no reason to confirm: judge what it breaks.

Downgrade these if you must, but never refute them:
- a false statement shipped to users, however few read it;
- dead code and stale terminology, which spread. A vocabulary rule covers every surface its doc does not exempt by name, and other code using the term widens the finding;
- a cosmetic flaw, which is a nit.

Quote the code or doc your verdict rests on.

${findingText(e, false)}`
}

function technicalPrompt(e) {
  return `${PROJECT}

${READ_ONLY}

You are the technical skeptic: attack whether the failure mechanism below is real, refuting when in doubt. That it matters is settled: impact, intent, conventions and whether it predates the diff are no grounds here.

Read the code path yourself rather than trust the evidence given, and the library's source when the claim rests on it. Try to build the input or sequence that triggers it. An experiment counts only under the conditions the finding names (runtime, version, platform, configuration, timing); short of those, the code decides.
- refute: the mechanism does not exist, the code already handles it, or nothing can trigger it.
- confirm: the defect is real where the finding says, even with a detail wrong.

Quote the code your verdict rests on.

${findingText(e, false)}`
}

function clusterPrompt(confirmed) {
  return `${PROJECT}

${READ_ONLY}

Group the confirmed findings below by root cause: one cluster when a single change fixes them all, across files if need be (a cap and the viewers it truncates, a missing predicate and the endpoints relying on it). Sharing a file, a theme or a subsystem is not enough; in doubt keep them apart, since one implementer takes a whole cluster. Its lead is the finding located where that change goes, the most severe if several are.

${confirmed.map(briefText).join('\n\n')}`
}

const CHECKS_TEXT = CHECKS
  ? `Before each commit, run the checks that cover what you touched:\n${CHECKS}\nFix what they flag within the finding; when a check cannot pass that way, undo your change and answer reverted.`
  : 'No check command is known: verify by reading the callers and running the tests that cover what you touched.'

function implementerPrompt(findings, siblings) {
  const several = findings.length > 1
  return `${[PROJECT, INTENT_TEXT].filter(Boolean).join('\n\n')}

You are the implementer. Close ${several ? 'each finding' : 'the finding'} below with the smallest change that does: nobody reviews it after you, and the maintainer sends back anything bigger.

Never applied, whatever the finding:
${EXCLUSION_KEYS.map((k) => `- ${k}: ${EXCLUSIONS[k]}`).join('\n')}
Size alone is no reason to refuse.

- Leave a fuller fix, or the same defect in a component the finding does not name, to \`notes\`.
- When a comment or doc warns about a defect in the code, fix the code.
- A test adds nothing to production code (no test-only parameter, seam or export), never asserts a bug that is still there and never reads source as text.
- Write no comments: reshape code that needs one.

${CHECKS_TEXT}

Commit ${several ? 'each fix by itself before starting the next' : 'the fix'}, staging only its files, in the project's commit convention, with no attribution lines or trailers. What you leave uncommitted is discarded.
${findings.every(isMinor) ? `\nNobody has checked that ${several ? 'these defects are' : 'this defect is'} real: when the code disproves ${several ? 'one' : 'it'}, change nothing and answer refuted, quoting that code.\n` : ''}
${findings.map((e) => findingText(e)).join('\n\n')}${siblings.length ? `\n\nThe same change should also close these, which share its root cause:\n\n${siblings.map((s) => findingText(s)).join('\n\n')}` : ''}`
}

function siblingPrompt(s, lead) {
  return `${PROJECT}

${READ_ONLY}

Two findings were judged to share a root cause. The first was fixed in ${lead.commits.join(', ')}. Read that fix and answer covered=true only when the defect the second describes can no longer occur.

Fixed:
${briefText(lead)}

To check:
${findingText(s, false)}`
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

const registry = []
let nextId = 1
const verifications = []
const finderFailures = []

function serializedPerKey() {
  const tails = new Map()
  return {
    run(key, task) {
      const p = (tails.get(key) || Promise.resolve()).then(task)
      tails.set(key, p.catch(() => undefined))
      return p
    },
    drained: () => Promise.all(tails.values()),
  }
}

const dedupPerFile = serializedPerKey()

function settledSeverity(mat, current) {
  const moves = mat.verdict === 'downgrade' || mat.verdict === 'upgrade'
  return moves && SEVERITIES.includes(mat.severity) ? mat.severity : current
}

function refute(e, by, reason, ground = null) {
  Object.assign(e, { status: 'refuted', refutedBy: by, refuteReason: reason, refuteGround: ground })
  log(`#${e.id} refuted (${by})`)
}

async function verify(e) {
  const mat = await run(materialityPrompt(e), { label: `materiality #${e.id}`, phase: 'Verify', schema: MATERIALITY_SCHEMA, ...skepticOpts(e.severity) })
  if (!mat) {
    e.status = 'agent_failed'
    e.failedAt = 'materiality skeptic'
    return
  }
  if (mat.verdict === 'refute') {
    refute(e, 'materiality', mat.reason, REFUTE_GROUND_KEYS.includes(mat.ground) ? mat.ground : null)
    return
  }
  e.finalSeverity = settledSeverity(mat, e.severity)
  if (!isMinor(e)) {
    const tech = await run(technicalPrompt(e), { label: `technical #${e.id}`, phase: 'Verify', schema: TECHNICAL_SCHEMA, ...skepticOpts(e.finalSeverity) })
    if (!tech) {
      e.status = 'agent_failed'
      e.failedAt = 'technical skeptic'
      return
    }
    if (tech.verdict === 'refute') {
      refute(e, 'technical', tech.reason)
      return
    }
  }
  e.status = 'confirmed'
  log(`#${e.id} confirmed at ${e.finalSeverity}`)
}

function registerAndVerify(f, dim) {
  return dedupPerFile.run(f.file, async () => {
    const sameFile = registry.filter((c) => c.file === f.file)
    const d = sameFile.length
      ? await run(dedupPrompt(f, sameFile), { label: `dedup: ${f.title.slice(0, 50)}`, phase: 'Dedup', schema: DEDUP_SCHEMA, ...DEDUP_OPTS })
      : null
    const original = d && sameFile.find((c) => c.id === d.duplicateOf)
    if (original) {
      original.alsoReportedBy.push(dim)
      log(`dedup: "${f.title}" (${dim}) attached to #${original.id}`)
      return
    }
    const entry = {
      id: nextId++,
      dimension: dim,
      title: f.title,
      file: f.file,
      line: f.line,
      severity: SEVERITIES.includes(f.severity) ? f.severity : 'medium',
      description: f.description,
      evidence: f.evidence,
      suggestedFix: f.suggestedFix,
      alsoReportedBy: [],
      status: 'pending',
      finalSeverity: null,
    }
    registry.push(entry)
    log(`registered #${entry.id} [${entry.severity}] ${entry.title} (${dim})`)
    verifications.push(verify(entry))
  })
}

phase('Find')
log(`scope ${input.scope}${BASE ? ` against ${BASE.slice(0, 8)}` : ''}, ${DIMENSIONS.length} finder dimension(s) (${DIMENSIONS.filter((d) => d.production === false).length} on Sonnet), implementers on ${IMPLEMENTER_MODEL || 'the session model'}`)

await parallel(DIMENSIONS.map((d) => async () => {
  const res = await run(finderPrompt(d), { label: `find: ${d.key}`, phase: 'Find', schema: FINDINGS_SCHEMA, ...finderOpts(d) })
  if (!res) {
    finderFailures.push(d.key)
    log(`finder ${d.key} failed; its dimension was not reviewed`)
    return
  }
  const list = res.findings.filter((f) => f && f.title && f.file)
  log(`finder ${d.key}: ${list.length} finding(s)`)
  await Promise.all(list.map((f) => registerAndVerify(f, d.key)))
}))
await dedupPerFile.drained()
await Promise.all(verifications)

const confirmed = registry.filter((e) => e.status === 'confirmed')
log(`verification done: ${registry.length} registered, ${confirmed.length} confirmed, ${registry.filter((e) => e.status === 'refuted').length} refuted, ${registry.filter((e) => e.status === 'agent_failed').length} agent-failed`)

async function clustersOf(findings) {
  const alone = (e) => ({ lead: e, siblings: [] })
  if (findings.length < 2 || findings.every(isMinor)) return findings.map(alone)
  phase('Cluster')
  const c = await run(clusterPrompt(findings), { label: 'root-cause clustering', phase: 'Cluster', schema: CLUSTER_SCHEMA, ...CLUSTER_OPTS })
  if (!c) log('clustering agent failed; every confirmed finding becomes its own cluster')
  const left = new Map(findings.map((e) => [e.id, e]))
  const clusters = []
  for (const cl of c ? c.clusters : []) {
    const members = [...new Set([cl.leadId, ...cl.memberIds])].map((id) => left.get(id)).filter(Boolean)
    if (!members.length) continue
    for (const e of members) left.delete(e.id)
    clusters.push({ lead: members[0], siblings: members.slice(1) })
  }
  clusters.push(...[...left.values()].map(alone))
  log(`${clusters.length} cluster(s): ${clusters.map((cl) => `#${[cl.lead, ...cl.siblings].map((e) => e.id).join('+')}`).join(' ')}`)
  return clusters
}

const possiblyDirty = new Set()
const UNREAD_TREE = '(cleanup failed: run git status)'
let committedUpTo = null

// Lists what an implementer committed and discards what it left behind: the
// tree was clean when it started.
async function settleTree(why) {
  const status = 'git -c core.quotePath=false status --porcelain --untracked-files=all'
  const commits = committedUpTo ? `\ngit -c core.quotePath=false log --reverse --no-renames --format='commit %H' --name-only ${committedUpTo}..HEAD | sed '/^$/d; /^commit /!s/^/file /'` : ''
  const r = await sh(`before=$(${status})
[ -z "$before" ] || { git reset -q --hard HEAD; git clean -fdq; echo "$before" | head -n 50 | sed 's/^/dirty /'; ${status} | head -n 50 | sed 's/^/left /'; }${commits}
git rev-parse --verify --quiet HEAD | sed 's/^/head /'`, `cleanup after ${why}`, 'Cleanup')
  const lines = r ? r.out.split('\n') : []
  const after = (word) => lines.filter((l) => l.startsWith(`${word} `)).map((l) => l.slice(word.length + 1))
  const head = after('head')[0]
  if (!head) {
    log(`cleanup after ${why} failed; the tree may hold stray hunks`)
    possiblyDirty.add(UNREAD_TREE)
    return { commits: null, discarded: [] }
  }
  for (const l of after('left')) possiblyDirty.add(l.slice(3))
  const known = Boolean(committedUpTo)
  committedUpTo = head
  const made = []
  for (const l of lines) {
    if (l.startsWith('commit ')) made.push({ sha: l.slice(7), files: [] })
    else if (l.startsWith('file ') && made.length) made[made.length - 1].files.push(l.slice(5))
  }
  const discarded = after('dirty').map((l) => l.slice(3))
  if (discarded.length) log(`cleanup after ${why}: discarded ${discarded.join(', ')}`)
  return { commits: known ? made : null, discarded }
}

function recordFix(e, commits, notes) {
  e.outcome = 'fixed'
  e.commits = commits.map((c) => c.sha)
  e.commitSha = e.commits[e.commits.length - 1]
  e.files = [...new Set(commits.flatMap((c) => c.files))]
  if (notes) e.notes = notes
  log(`#${e.id} fixed (${e.commits.join(', ')})`)
}

function lose(e, at) {
  e.outcome = 'agent_failed'
  e.failedAt = at
  log(`#${e.id} not fixed: ${at}`)
}

function settle(e, r, tree, unclaimed) {
  const mine = r.outcome === 'applied' && r.commitSha ? (tree.commits || []).filter((c) => c.sha.startsWith(r.commitSha)) : []
  if (mine.length) {
    for (const c of mine) unclaimed.delete(c)
    const discarded = tree.discarded.splice(0)
    const lost = discarded.length ? `The implementer left ${discarded.join(', ')} uncommitted, now discarded: check that the commit does not need them.` : ''
    recordFix(e, mine, [r.notes, lost].filter(Boolean).join(' '))
    return
  }
  if (!tree.commits) {
    if (r.outcome === 'applied' && r.commitSha) recordFix(e, [{ sha: r.commitSha, files: [e.file] }], r.notes)
    else lose(e, 'implementer (commits unknown)')
    return
  }
  if (r.outcome === 'refuted') {
    refute(e, 'implementer', r.reason)
    return
  }
  e.outcome = { covered: 'covered', not_applied: 'not_fixed' }[r.outcome] ?? 'reverted'
  Object.assign(e, { reason: r.reason, plan: r.plan, excludedKind: r.excludedKind })
  if (e.outcome === 'covered') e.coveredBy = e.lead?.outcome === 'fixed' ? e.lead.id : null
  if (r.outcome === 'applied') {
    e.reason = `the implementer committed nothing for it, so whatever it changed was discarded; its reason: ${r.reason}`
    e.plan = e.suggestedFix
  }
  log(`#${e.id} ${e.outcome}: ${String(e.reason).slice(0, 120)}`)
}

async function implement(findings, siblings = []) {
  if (possiblyDirty.size) {
    for (const e of findings) lose(e, 'cleanup')
    return
  }
  const label = `implement ${findings.map((e) => `#${e.id}`).join(' ')}`
  const severity = SEVERITIES[Math.max(...[...findings, ...siblings].map((e) => rank(e.finalSeverity)))]
  const outcomes = findings.every(isMinor) ? UNVERIFIED_OUTCOMES : IMPL_OUTCOMES
  const impl = await run(implementerPrompt(findings, siblings), { label, phase: 'Implement', schema: implSchema(outcomes), ...implementerOpts(severity) })
  const tree = await settleTree(impl ? label : `the dead ${label}`)
  const unclaimed = new Set(tree.commits)
  const lost = []
  const answerTo = (e) => impl && impl.results.find((x) => x.id === e.id)
  const answeredNoFix = (e) => e.outcome !== 'fixed' && !!answerTo(e) && answerTo(e).outcome !== 'applied'
  for (const e of findings) {
    const r = answerTo(e)
    if (r) settle(e, r, tree, unclaimed)
    else lost.push(e)
  }
  for (const c of unclaimed) {
    const fits = [
      (x) => x.outcome !== 'fixed' && !answeredNoFix(x) && c.files.includes(x.file),
      (x) => x.outcome === 'fixed' && c.files.includes(x.file),
      (x) => !answeredNoFix(x),
      (x) => c.files.includes(x.file),
      () => true,
    ]
    const e = findings.find(fits.find((fit) => findings.some(fit)))
    const earlier = e.outcome === 'fixed' ? e.commits.map((sha, k) => ({ sha, files: k ? [] : e.files })) : []
    const how = impl ? `The implementer did not report ${c.sha} as a fix${e.outcome && e.outcome !== 'fixed' ? ` and answered ${e.outcome}` : ''}` : `The implementer died after committing ${c.sha}`
    if (e.status === 'refuted') Object.assign(e, { status: 'confirmed', refutedBy: null, refuteReason: null })
    recordFix(e, [...earlier, c], [e.notes, `${how}, so nothing confirms its checks passed: inspect it with git show.`].filter(Boolean).join(' '))
  }
  for (const e of lost.filter((x) => x.outcome !== 'fixed')) {
    if (findings.length > 1) await implement([e])
    else lose(e, tree.commits ? 'implementer' : 'implementer (commits unknown)')
  }
}

const severest = (members) => Math.max(...members.map((e) => rank(e.finalSeverity)))

if (confirmed.length) {
  const clusters = await clustersOf(confirmed)
  phase('Implement')
  const head = await sh('git rev-parse HEAD', 'read HEAD', 'Implement')
  if (head && /^[0-9a-f]{40,64}$/.test(head.out.trim())) committedUpTo = head.out.trim()
  else log('reading HEAD failed; the first implementer\'s commits cannot be listed')

  const minor = []
  const major = clusters.filter((cl) => ![cl.lead, ...cl.siblings].every(isMinor))
  for (const cl of clusters) if (!major.includes(cl)) minor.push([cl.lead, ...cl.siblings])
  major.sort((a, b) => severest([b.lead, ...b.siblings]) - severest([a.lead, ...a.siblings]))
  for (const { lead, siblings } of major) {
    await implement([lead], siblings)
    for (const s of siblings) s.lead = lead
    const rest = siblings.filter((s) => !isMinor(s))
    const checks = lead.outcome === 'fixed'
      ? await parallel(rest.map((s) => () => run(siblingPrompt(s, lead), { label: `sibling #${s.id} vs fix #${lead.id}`, phase: 'Cover', schema: SIBLING_SCHEMA, ...SIBLING_OPTS })))
      : []
    for (const [k, s] of rest.entries()) {
      if (checks[k]?.covered) {
        s.outcome = 'covered'
        s.coveredBy = lead.id
        log(`#${s.id} covered by the fix for #${lead.id}`)
      } else {
        await implement([s])
      }
    }
    if (rest.length < siblings.length) minor.push(siblings.filter(isMinor))
  }

  minor.sort((a, b) => (a[0].file < b[0].file ? -1 : a[0].file > b[0].file ? 1 : 0))
  let batch = []
  for (const group of minor) {
    if (batch.length && batch.length + group.length > MINOR_BATCH) {
      await implement(batch)
      batch = []
    }
    batch.push(...group)
  }
  if (batch.length) await implement(batch)
}

log(`done: ${registry.filter((e) => e.outcome === 'fixed').length} fixed, ${registry.filter((e) => e.outcome === 'covered').length} covered, ${registry.filter((e) => e.outcome === 'not_fixed').length} confirmed not auto-fixed, ${registry.filter((e) => e.outcome === 'reverted').length} reverted, ${registry.filter((e) => e.status === 'agent_failed' || e.outcome === 'agent_failed').length} agent-failed, ${registry.filter((e) => e.status === 'refuted').length} refuted, ${finderFailures.length} finder(s) failed`)

function firstSentence(text) {
  const reason = String(text || '')
  const end = reason.search(/(?<!\b(?:[eE]\.g|[iI]\.e|[vV]s|[eE]tc|[cC]f))[.!?](?=\s+[A-Z`]|\s*$)/)
  const first = end >= 0 ? reason.slice(0, end + 1) : reason
  return first.length > 300 ? `${first.slice(0, 300)}…` : first
}

function reported(e) {
  const f = {
    id: e.id,
    title: e.title,
    file: e.file,
    line: e.line,
    severity: e.finalSeverity ?? e.severity,
    status: e.status,
  }
  const handedOn = e.refuteGround === 'pre-existing' && (e.severity === 'high' || e.severity === 'critical')
  if ((e.status !== 'refuted' || handedOn) && e.outcome !== 'fixed' && e.outcome !== 'covered') f.description = e.description
  if (LOOP_FIELDS) f.dimension = e.dimension
  if (e.alsoReportedBy.length) f.alsoReportedBy = e.alsoReportedBy
  if (e.status === 'refuted') Object.assign(f, { refutedBy: e.refutedBy, refuteReason: firstSentence(e.refuteReason) })
  if (e.refuteGround) f.refuteGround = e.refuteGround
  if (e.failedAt) f.failedAt = e.failedAt
  if (!e.outcome) return f
  f.outcome = e.outcome
  if (e.outcome === 'fixed') {
    Object.assign(f, { commitSha: e.commitSha, files: e.files })
    if (e.notes) f.notes = e.notes
  } else if (e.outcome === 'covered') {
    f.coveredBy = e.coveredBy ?? null
  } else if (e.outcome === 'not_fixed') {
    Object.assign(f, { excludedKind: e.excludedKind, plan: e.plan })
  } else if (e.outcome === 'reverted') {
    Object.assign(f, { reason: e.reason, plan: e.plan })
  }
  return f
}

return {
  implementerModel: IMPLEMENTER_MODEL,
  checksConfigured: CHECKS !== null,
  excludedKinds: Object.fromEntries(EXCLUSION_KEYS.filter((k) => registry.some((e) => e.outcome === 'not_fixed' && e.excludedKind === k)).map((k) => [k, EXCLUSIONS[k]])),
  finderFailures,
  possiblyDirty: [...possiblyDirty],
  findings: registry.map(reported),
}
