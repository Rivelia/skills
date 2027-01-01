export const meta = {
  name: 'simplify-converge',
  description: 'Strip comments with the no-comments workflow and judge its flags and constraints as seeds, loop simplification rounds (find, judge, apply) over a scope until fresh finders come up empty, commit, then strip the comments the appliers wrote',
  phases: [
    { title: 'Prepare', detail: 'lists the scope and hashes the tree' },
    { title: 'Comments', detail: 'standalone only: the no-comments workflow, in flags mode before the loop and delete-only after the commit' },
    { title: 'Seeds', detail: 'judge, then apply, the refactors and constraints handed to the run' },
    { title: 'Find', detail: 'read-only agents propose simplifications per batch', model: 'opus' },
    { title: 'Judge', detail: 'gatekeepers strike proposals that are not genuine improvements', model: 'sonnet' },
    { title: 'Apply', detail: 'implement the approved findings per batch' },
    { title: 'Verify', detail: 'the check command once the loop ends, then an Opus fix-up only when it fails', model: 'opus' },
    { title: 'Commit', detail: 'Sonnet commits what the run left in the tree', model: 'sonnet' },
  ],
}

const SCOPES = ['uncommitted', 'branch', 'unpushed', 'since', 'codebase']

const input = typeof args === 'string' ? JSON.parse(args) : args

if (!input || !SCOPES.includes(input.scope)) {
  throw new Error(`args.scope must be one of ${SCOPES.join(', ')}`)
}
if (!input.root) throw new Error('root: absolute project root path is required')
if (input.scope !== 'codebase' && !input.base) {
  throw new Error('every scope except codebase requires base (the commit bounding the diff)')
}

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']
if (input.model && !EFFORTS.includes(input.effort)) {
  throw new Error(`when model is overridden, effort must also be chosen: one of ${EFFORTS.join(', ')}`)
}

if (!Array.isArray(input.pruneExts) || input.pruneExts.length === 0) {
  throw new Error('pruneExts: string[] is required, the comment-carrying source extensions of this repo, e.g. [".ts", ".js", ".svelte"]')
}
if (input.skipComments !== undefined && typeof input.skipComments !== 'boolean') {
  throw new Error('skipComments: true when the caller runs the comment passes itself; omit it otherwise')
}
if (!input.skipComments && (typeof input.noCommentsScript !== 'string' || !input.noCommentsScript.startsWith('/'))) {
  throw new Error('noCommentsScript: the absolute path to no-comments.mjs is required unless skipComments is set')
}
if (input.seeds !== undefined && (!input.skipComments || !Array.isArray(input.seeds)
  || input.seeds.some((x) => !x || !['must-kill', 'constraint', 'debt'].includes(x.kind) || typeof x.file !== 'string' || typeof x.description !== 'string'))) {
  throw new Error('seeds: [{kind: "must-kill" | "constraint" | "debt", file, symbol, description}] from a flags-mode comment pass or a debt review, only with skipComments')
}
if (input.excludePattern !== undefined && (typeof input.excludePattern !== 'string' || !input.excludePattern.trim() || input.excludePattern.includes("'"))) {
  throw new Error('excludePattern: a non-empty extended regex with no single quote (it is embedded in single quotes in a shell command) when given; omit it to keep the default')
}
if (input.excludePattern && /\[[^\]]*\[[:=.]|\[:[^\]]*:\]/.test(input.excludePattern)) {
  throw new Error('excludePattern: no POSIX bracket expression such as [:alnum:] (grep -E refuses one outside a bracket, and the file list would come out empty); spell the class out, e.g. [A-Za-z0-9]')
}

if (input.applyModel !== undefined && (typeof input.applyModel !== 'string' || !input.applyModel.trim())) {
  throw new Error('applyModel: a model name (e.g. opus, sonnet, haiku) when given; omit it to run the appliers on the session model')
}

const DEFAULT_EXCLUDE = '(^|/)(node_modules|vendor|third_party|dist|build|target|generated)/|\\.min\\.|(^|/)(package-lock\\.json|yarn\\.lock|pnpm-lock\\.yaml|Cargo\\.lock|poetry\\.lock|go\\.sum)$|\\.(json|jsonl|csv|tsv|md|mdx|lock|snap|svg|png|jpe?g|gif|ico|webp|pdf|woff2?|ttf|otf|eot|zip|gz|wasm|so|dylib|dll|exe|bin|jar|war|class|o|a|obj|lib|pyc|tar|tgz|bz2|xz|zst|7z|rar|mp3|mp4|wav|ogg|webm|mov|avi|bmp|tiff?|avif|heic|svgz|docx|xlsx|pptx|db|sqlite|parquet|pkl|npy|flac|mkv|ttc|whl|apk|dmg|iso|rst)$'
const SCOPE = input.scope
const ROOT = input.root
const BASE = input.base || null
const EXCLUDE = input.excludePattern ? input.excludePattern.trim() : DEFAULT_EXCLUDE
const EXCLUDE_FLAGS = input.excludePattern ? '' : 'i'
const EXCLUDE_RE = new RegExp(EXCLUDE, EXCLUDE_FLAGS)
const PRUNE_EXTS = input.pruneExts.map((e) => (e.startsWith('.') ? e : `.${e}`))
const GIT = 'git -c core.quotePath=false'
const REPO = `Repository: ${ROOT}. Report paths relative to it; some may hold brackets, so pass \`--literal-pathspecs\` to git.`
// A file only moved, with no edit, is left out: its new path would read as all new.
const LIST_TRACKED_CMD = SCOPE === 'codebase' ? `${GIT} ls-files` : `${GIT} diff -M --name-status ${BASE} | awk -F'\\t' '$1 != "R100" { print $NF }'`
const LIST_FILES_CMD = `${BASE ? `git cat-file -e '${BASE}^{commit}' && ` : ''}{ ${LIST_TRACKED_CMD} | grep -v${EXCLUDE_FLAGS}E '${EXCLUDE}' | while IFS= read -r f; do [ -f "$f" ] && echo "$f"; done || :; }`
const HASH_CMD = SCOPE === 'codebase'
  ? '{ git ls-files -z; git ls-files -o --exclude-standard -z; } | sort -zu | xargs -0 -r sha256sum -- | sha256sum'
  : `{ git diff ${BASE}...HEAD; git diff HEAD; git status --porcelain -z; git ls-files -o --exclude-standard -z | sort -z | xargs -0 -r sha256sum --; } | sha256sum`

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

async function readTree(label, phaseName = 'Commit') {
  const r = await sh(`echo "head $(git rev-parse HEAD)"\ngit -c core.quotePath=false status --porcelain --untracked-files=all | head -n 100 | sed 's/^/dirty /'`, label, phaseName)
  const after = (word) => r.out.split('\n').filter((l) => l.startsWith(`${word} `)).map((l) => l.slice(word.length + 1))
  const head = r && after('head')[0]
  return /^[0-9a-f]{40,64}$/.test(head || '') ? { head, dirty: after('dirty').map((l) => l.slice(3)) } : null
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

async function runHash(label) {
  const r = await sh(HASH_CMD, label, 'Prepare')
  return /^([0-9a-f]{64})\b/m.exec(r?.out || '')?.[1] ?? null
}

phase('Prepare')
const [scopeFiles, launchTree, launchHash] = await Promise.all([
  shLines(LIST_FILES_CMD, 'list files', 'Prepare'),
  readTree('read tree', 'Prepare'),
  runHash('hash:tree'),
])
if (!scopeFiles || !launchTree || launchTree.dirty.length || !launchHash) {
  const error = launchTree?.dirty.length ? `uncommitted changes, which the run would commit as its own: ${launchTree.dirty.slice(0, 20).join(', ')}` : 'the files in scope, the tree or its hash could not be read'
  log(`simplify skipped: ${error}`)
  return { skipped: 'prepare-failed', error }
}
if (scopeFiles.length === 0) {
  log('simplify skipped: no source file in scope after the exclusions')
  return { skipped: 'nothing-to-simplify', error: null }
}

const BATCH_SIZE = 15
const MAX_ROUNDS = 100

const override = input.model ? { model: input.model, effort: input.effort } : null
const simplifyOpts = override ?? { model: 'opus', effort: 'medium' }
const applyOpts = override ?? { ...(input.applyModel ? { model: input.applyModel.trim() } : {}), effort: 'medium' }
const seedApplyOpts = { ...applyOpts, effort: override?.effort ?? 'high' }
const COMMIT_OPTS = { model: 'sonnet', effort: 'low' }
const judgeOpts = { model: 'sonnet', effort: 'high' }
const fixOpts = { model: 'opus', effort: 'high' }

const GROUPS = ['Performance improvements', 'Code simplifications']

const FINDINGS_SCHEMA = {
  type: 'object',
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          group: { type: 'string', enum: GROUPS },
          files: { type: 'array', items: { type: 'string' } },
          description: { type: 'string', description: 'The construct, the change and how to make it, concrete enough for another agent to implement without guessing.' },
        },
        required: ['group', 'files', 'description'],
      },
    },
  },
  required: ['findings'],
}

function judgeSchema(count) {
  return {
    type: 'object',
    properties: {
      verdicts: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            index: { type: 'integer', minimum: 0, maximum: count - 1, description: 'Zero-based position in the JSON array.' },
            approved: { type: 'boolean' },
            reason: { type: 'string' },
          },
          required: ['index', 'approved', 'reason'],
        },
      },
    },
    required: ['verdicts'],
  }
}

const APPLY_SCHEMA = {
  type: 'object',
  properties: {
    applied: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          group: { type: 'string', enum: GROUPS },
          description: { type: 'string', description: 'One sentence: what changed.' },
          files: { type: 'array', items: { type: 'string' } },
        },
        required: ['group', 'description', 'files'],
      },
    },
    createdFiles: { type: 'array', items: { type: 'string' } },
    failed: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          description: { type: 'string' },
          reason: { type: 'string' },
        },
        required: ['description', 'reason'],
      },
    },
  },
  required: ['applied', 'createdFiles', 'failed'],
}

const FAILURE_LIST_SCHEMA = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      file: { type: 'string' },
      message: { type: 'string' },
    },
    required: ['file', 'message'],
  },
}

const FIX_SCHEMA = {
  type: 'object',
  properties: {
    fixed: { type: 'array', items: { type: 'string' }, description: 'One line per repair.' },
    remaining: { ...FAILURE_LIST_SCHEMA, description: 'What the run broke and you could not repair.' },
    preexisting: { ...FAILURE_LIST_SCHEMA, description: 'What already failed before the run.' },
  },
  required: ['fixed', 'remaining', 'preexisting'],
}

const NO_COMMENTS_LINE = 'Write no comments: reshape code that needs one.'
const NO_COMMIT = 'Commit nothing: the workflow does.'
const SHARED_TREE_LINE = 'Other agents work in this tree at the same time: run no project-wide command (typecheck, build, lint, test suite).'
const DELETED_COMMENT_HINT = 'A deleted comment is in the last commits touching the file (`git log -p -n 3 -- <file>`).'
const FAITHFUL_LINE = 'Implement each as described. When one proves unsafe or impossible once you see the code, report it in `failed` rather than improvise, and undo what you began by hand: git would take earlier uncommitted edits with it.'

const SEED_APPLY_SCHEMA = {
  type: 'object',
  properties: {
    applied: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          index: { type: 'integer', description: 'The seed\'s `index` field.' },
          description: { type: 'string', description: 'One sentence: what changed.' },
          files: { type: 'array', items: { type: 'string' } },
          kind: { type: 'string', enum: ['reshape', 'type', 'lint', 'test', 'runtime-check'], description: 'For a constraint, what enforces it; else reshape.' },
          where: { type: 'string', description: 'For a constraint: the symbol, rule or test that enforces it. Else empty.' },
        },
        required: ['index', 'description', 'files', 'kind', 'where'],
      },
    },
    createdFiles: { type: 'array', items: { type: 'string' } },
    failed: {
      type: 'array',
      items: {
        type: 'object',
        properties: { index: { type: 'integer', description: 'The seed\'s `index` field.' }, reason: { type: 'string' } },
        required: ['index', 'reason'],
      },
    },
  },
  required: ['applied', 'createdFiles', 'failed'],
}

const COMMIT_SCHEMA = {
  type: 'object',
  properties: {
    discarded: { type: 'array', items: { type: 'string' }, description: 'Check outputs you deleted.' },
    problem: { type: 'string', description: 'Why something is left uncommitted. Empty when nothing is.' },
  },
  required: ['discarded', 'problem'],
}

function fileListBlock(files) {
  return files.map(f => `- ${f}`).join('\n')
}

async function runChild(scriptPath, childArgs, what) {
  try {
    const result = await workflow({ scriptPath }, childArgs)
    if (!result) return { result: null, error: `the ${what} returned nothing` }
    return { result, error: null }
  } catch (err) {
    return { result: null, error: `the ${what} threw: ${err && err.message ? err.message : String(err)}` }
  }
}

let openingComments = null
let seeds = input.seeds ?? []
let startHash = launchHash
let startHead = launchTree.head
if (!input.skipComments) {
  phase('Comments')
  const candidates = scopeFiles.filter((f) => PRUNE_EXTS.some((e) => f.endsWith(e)))
  const lines = await scanComments(candidates, BASE, 'scan comments', 'Comments')
  if (!lines) log('the comment scan failed; every candidate goes to Comment Sicko')
  const { result, error } = await runChild(input.noCommentsScript, { mode: 'flags', root: ROOT, files: lines ? Object.keys(lines) : candidates, ...(lines ? { lines } : {}), ...(BASE ? { base: BASE } : {}), tag: 'opening' }, 'opening comment pass')
  openingComments = result
  const openingFailure = error || (result.commit && result.commit.clean !== true && 'the opening comment pass did not commit its edits, which may sit uncommitted in the working tree')
  if (openingFailure) {
    log(`simplify skipped: ${openingFailure}`)
    return { skipped: 'comments-failed', error: openingFailure, comments: { opening: result, closing: null } }
  }
  seeds = result.seeds ?? []
  if (result.head) startHead = result.head
  if (result.commit?.committed) {
    const hash = await runHash('hash:tree@comments')
    if (hash) startHash = hash
    else log('the tree could not be hashed after the opening comment pass; the first round may read it as moved')
  }
}

const allChanges = []
const allRejected = []
// Maps each state of the tree to how many changes led to it.
const globalSeen = new Map([[startHash, 0]])
let iterations = 0
let sweeps = 0
let stopReason = 'converged'
let outstandingFailures = []
let treeEdited = false
let roundApplierDispatched = false
let lastTreeHash = startHash
const filesCreatedDuringRun = []
const unreportedEdits = new Set()
let proposedTotal = 0
let approvedTotal = 0

function fixPrompt(output) {
  return `${REPO}

An automated simplification run has just edited this project, its last edits uncommitted, and the project's check now fails:

${input.checkCmd}

${output ? `Its output ends with:\n${output}\n\n` : ''}Repair what the run broke with the smallest behaviour-preserving fixes until the check passes, in three rounds at most. A failure ${launchTree.head} already has is not yours: leave it. When the diff does not settle whose it is, run the failing part in a temporary worktree of that commit; never stash. ${NO_COMMENTS_LINE} ${NO_COMMIT}`
}

function topDir(path) {
  return path.includes('/') ? path.slice(0, path.indexOf('/')) : '(root)'
}

function newBatch(name, group, files) {
  return { name, group, files, status: 'active', progress: 'unread', visits: 0 }
}

const isPending = (b) => b.status === 'active' || b.status === 'retrying'

const batches = []
const byDir = new Map()
for (const path of scopeFiles) {
  const dir = topDir(path)
  if (!byDir.has(dir)) byDir.set(dir, [])
  byDir.get(dir).push(path)
}
for (const [dir, files] of byDir) {
  for (let i = 0; i < files.length; i += BATCH_SIZE) {
    const name = files.length > BATCH_SIZE ? `${dir}#${i / BATCH_SIZE + 1}` : dir
    batches.push(newBatch(name, dir, files.slice(i, i + BATCH_SIZE)))
  }
}
log(`${scopeFiles.length} files across ${batches.length} batches (scope: ${input.scope})`)

const known = new Set(scopeFiles)

const unanalyzedFiles = []

const abandonedAfterProgress = []

const wholeFile = new Set()

function batchScope(files) {
  if (input.scope === 'codebase') return ''
  const fresh = files.filter(f => wholeFile.has(f))
  const changed = `Propose changes only to the code \`git diff ${input.base} -- <file>\` touches`
  if (!fresh.length) return `${changed}.`
  return fresh.length === files.length ? '' : `${changed}, and anywhere in these new files: ${fresh.join(', ')}.`
}

function finderPrompt(batch, isSweep) {
  const note = isSweep
    ? 'This is the last sweep, over the files the run changed: report only what earlier rounds clearly missed or an inconsistency they left between files.'
    : batch.visits > 0 ? `Earlier rounds already simplified these files ${batch.visits === 1 ? 'once' : `${batch.visits} times`}.` : ''
  return `${REPO}

You are the finder of an automated code-simplification loop. Report every refinement worth making in the files below, and edit nothing. A refinement:
- keeps behaviour exactly;
- follows the standards in the project's agent docs (CLAUDE.md, AGENTS.md and the docs they reference);
- makes the code clearer, not merely shorter: less nesting or duplication, clearer names, related logic in one place, a new file when shared logic calls for one. A switch or an if/else chain beats a nested ternary, and a helpful abstraction stays even when inlining it saves lines.

Fresh agents re-read these files until one finds nothing, so an empty list is the expected end, not a failure. Leave out the marginal, the cosmetic and the judgement calls: renaming a clear identifier, extracting a single-use helper, restructuring readable code.

${SHARED_TREE_LINE}

${[batchScope(batch.files), note].filter(Boolean).join(' ')}
Files:
${fileListBlock(batch.files)}`
}

const SCOPE_TEXT = input.scope === 'codebase' ? 'the entire codebase' : `the code changed since ${input.base}`

const verdictLine = (item) => `Edit nothing. ${SHARED_TREE_LINE} Return one verdict per ${item}, with a one-line reason.`

function judgePrompt(findings, isSweep) {
  return `${REPO}

You gate an automated code-simplification loop over ${SCOPE_TEXT}. Approve a proposal only when it clearly keeps behaviour and makes the code easier to read or maintain by enough to justify touching settled code. Reject the cosmetic and the preferential (a clear name changed, readable code reshuffled), an extraction that removes no real duplication, what is too vague to apply as written or reaches beyond the scope, and whatever leaves you in doubt.

${verdictLine('proposal')}${isSweep ? '\n\nThese come from a last sweep, and an approval starts another round: approve what earlier rounds genuinely missed, never a choice they already made.' : ''}

Proposals (JSON):
${JSON.stringify(findings)}`
}

const APPLY_LINE = `${NO_COMMENTS_LINE} ${NO_COMMIT} ${SHARED_TREE_LINE} Verify by reading. In \`applied\`, report only what you changed.`

function applyPrompt(approved) {
  return `${REPO}

Apply the code simplifications below, which an independent judge approved, keeping behaviour exactly. ${FAITHFUL_LINE} ${APPLY_LINE}

Simplifications (JSON):
${JSON.stringify(approved)}`
}

function seedJudgePrompt(list) {
  return `${REPO}

You gate the refactors a comment pass or a debt review asked for, over ${SCOPE_TEXT}. Approve a seed that can be done as stated:
- must-kill: a comment excused surprising code, and a rename, extraction, type or rearchitecture in scope makes the behaviour obvious without it.
- constraint: a comment claiming a constraint was deleted, and a type, a lint rule, a test or a runtime check in scope can enforce it as stated.
- debt: the change it describes removes the debt and keeps behaviour; it may reach the files it names outside the scope.
Reject a seed that rests on a claim the code contradicts. ${DELETED_COMMENT_HINT}

${verdictLine('seed')}

Seeds (JSON):
${JSON.stringify(list.map(({ kind, file, symbol, description }) => ({ kind, file, symbol, description })))}`
}

function seedApplyPrompt(approved) {
  return `${REPO}

Apply the seeds below in order; an independent judge approved them. ${FAITHFUL_LINE}
- must-kill: reshape the named symbol (rename, extract, type or rearchitect) until the behaviour its comment explained is obvious without it. Make the smallest root-cause fix in scope, remove every named workaround, bolt on no symptom guard.
- constraint: encode the cheapest enforcement: a type; else a lint rule; else a test; a runtime check only when none of those can express it.
- debt: make the change it describes in the files it names, keeping behaviour.

${DELETED_COMMENT_HINT} ${APPLY_LINE}

Seeds (JSON):
${JSON.stringify(approved)}`
}

function commitPrompt(summary) {
  return `${REPO}

The simplify workflow has just edited this repository, which was clean before. ${input.checkCmd ? 'Delete the untracked files the check command below wrote, then commit' : 'Commit'} everything else \`git status\` lists, in one commit following the project's commit convention (see \`git log\` and its agent docs), with no attribution lines or trailers. The subject says the code was simplified. The body may list:
${summary || '- (no change was recorded; check failures may have been repaired)'}${input.checkCmd ? `\n\nThe check command:\n${input.checkCmd}` : ''}`
}

function assignNewFile(path) {
  const dir = topDir(path)
  const target = batches.find(b => b.group === dir && b.status !== 'abandoned' && b.files.length < BATCH_SIZE)
  if (target) {
    target.files.push(path)
    if (target.status === 'settled') target.status = 'active'
    log(`new file ${path} joins batch ${target.name}`)
  } else {
    const existing = batches.filter(b => b.group === dir).length
    const name = existing ? `${dir}#${existing + 1}` : dir
    batches.push(newBatch(name, dir, [path]))
    log(`new file ${path} opens new batch ${name}`)
  }
}

function serialQueue() {
  let tail = Promise.resolve()
  return (task) => {
    const done = tail.then(task)
    tail = done.catch(() => undefined)
    return done
  }
}

function fileQueue() {
  const tails = new Map()
  return (files, task) => {
    const keys = [...new Set(files)]
    const done = Promise.all(keys.map(f => tails.get(f))).then(task)
    const settled = done.catch(() => undefined)
    for (const f of keys) tails.set(f, settled)
    return done
  }
}

const seedChanges = []
const seedRejected = []
const seedFailed = []
let seedsApproved = 0
let seedFiles = []

// Fails the seeds reported done that left no file they name among the changed ones.
function dropUndone(changedFiles) {
  for (const c of seedChanges.splice(0)) {
    if (c.files.some((f) => changedFiles.includes(f))) seedChanges.push(c)
    else seedFailed.push({ ...c, description: c.seed, reason: 'reported done, but no file it names stayed changed' })
  }
}

if (seeds.length) {
  phase('Seeds')
  const groups = new Map()
  for (const [index, seed] of seeds.entries()) {
    const owner = batches.find(b => b.files.includes(seed.file))
    const key = owner ? owner.name : '(outside the scope)'
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push({ index, ...seed })
  }
  log(`seed stage: ${seeds.length} seed(s) in ${groups.size} group(s)`)
  const applySerially = serialQueue()
  let seedDispatched = false
  await pipeline(
    [...groups.entries()],
    ([name, list]) => run(seedJudgePrompt(list), { label: `judge:seeds ${name}`, phase: 'Seeds', schema: judgeSchema(list.length), ...judgeOpts })
      .then(j => ({ name, list, verdicts: j })),
    (prev) => {
      if (!prev.verdicts) return null
      const approved = []
      prev.list.forEach((seed, i) => {
        const v = prev.verdicts.verdicts.find(x => x.index === i)
        if (v?.approved) approved.push(seed)
        else seedRejected.push({ ...seed, reason: v?.reason ?? 'no verdict returned' })
      })
      if (!approved.length) return null
      seedsApproved += approved.length
      treeEdited = true
      seedDispatched = true
      return applySerially(() => run(seedApplyPrompt(approved), { label: `apply:seeds ${prev.name}`, phase: 'Seeds', schema: SEED_APPLY_SCHEMA, ...seedApplyOpts })).then((r) => {
        if (!r) return
        for (const a of r.applied) {
          const seed = approved.find(x => x.index === a.index)
          if (!seed) continue
          if (seed.kind === 'constraint' && (a.kind === 'reshape' || !a.where.trim())) {
            seedFailed.push({ ...seed, reason: `the applier named nothing that enforces it: ${a.description}` })
            continue
          }
          seedChanges.push({ index: seed.index, kind: seed.kind, file: seed.file, symbol: seed.symbol, seed: seed.description, description: a.description, files: a.files, enforcedBy: seed.kind === 'constraint' ? { kind: a.kind, where: a.where } : null })
        }
        for (const f of r.failed) {
          const seed = approved.find(x => x.index === f.index)
          if (seed) seedFailed.push({ ...seed, reason: f.reason })
        }
        const created = (r.createdFiles ?? []).filter(f => !known.has(f))
        for (const f of created.filter(f => !EXCLUDE_RE.test(f))) {
          known.add(f)
          wholeFile.add(f)
          assignNewFile(f)
        }
        filesCreatedDuringRun.push(...created)
      })
    },
  )
  const answered = new Set([...seedChanges, ...seedRejected, ...seedFailed].map(s => s.index))
  for (const [index, seed] of seeds.entries()) {
    if (!answered.has(index)) seedFailed.push({ ...seed, reason: 'its judge or applier died, or never reported it' })
  }
  if (seedDispatched) {
    seedFiles = await shLines(`${GIT} diff --name-only --no-renames ${startHead}\n${GIT} ls-files -o --exclude-standard`, 'list seed changes', 'Seeds')
    if (seedFiles) dropUndone(seedFiles)
    const hash = await runHash('hash:tree@seeds')
    if (hash) {
      globalSeen.set(hash, 0)
      lastTreeHash = hash
    } else {
      lastTreeHash = null
      log('the tree could not be hashed after the seed stage; the first round hashes it again')
    }
  }
  log(`seed stage: ${seedsApproved} approved, ${seedChanges.length} applied, ${seedRejected.length} rejected, ${seedFailed.length} failed`)
}

const changedSinceSweep = new Set(seedChanges.flatMap(c => c.files).filter(f => known.has(f)))
let sweepBatches = []

// Every change reported was read again by its own batch, so only changes that span
// several batches leave something no finder has seen together.
function nextSweep() {
  const retrying = sweepBatches.filter(b => b.status === 'retrying')
  if (retrying.length) return retrying
  const owners = new Set(batches.filter(b => b.status !== 'abandoned' && b.files.some(f => changedSinceSweep.has(f))))
  const files = [...changedSinceSweep].sort()
  changedSinceSweep.clear()
  sweepBatches = []
  if (owners.size > 1) {
    for (let i = 0; i < files.length; i += BATCH_SIZE) sweepBatches.push({ ...newBatch(`sweep#${i / BATCH_SIZE + 1}`, null, files.slice(i, i + BATCH_SIZE)), progress: 'read' })
  }
  return sweepBatches
}

while (true) {
  if (iterations >= MAX_ROUNDS) {
    stopReason = 'max-iterations'
    break
  }
  let targets = batches.filter(isPending)
  const isSweep = targets.length === 0
  if (isSweep) targets = nextSweep()
  if (targets.length === 0 && batches.some(b => b.status !== 'abandoned')) {
    log(`converged after ${iterations} round(s)`)
    break
  }
  if (targets.length === 0) {
    const anyRead = batches.some(b => b.progress !== 'unread')
    stopReason = anyRead || treeEdited ? 'all-batches-abandoned-after-progress' : 'all-batches-abandoned'
    if (!anyRead) {
      log(treeEdited
        ? 'every batch was abandoned before any round completed, so nothing was analysed; only the seed appliers were dispatched, so seeds.applied covers their work'
        : 'every batch was abandoned before any round completed, so nothing was analysed')
    } else {
      log(roundApplierDispatched
        ? 'every remaining batch was abandoned after repeated agent deaths; earlier rounds analysed part of the scope and an applier was dispatched, so the summary covers the work done so far'
        : treeEdited
          ? 'every remaining batch was abandoned after repeated agent deaths; earlier rounds analysed part of the scope without dispatching an applier; only the seed appliers were dispatched, so seeds.applied covers their work'
          : 'every remaining batch was abandoned after repeated agent deaths; earlier rounds analysed part of the scope without recording any change')
    }
    break
  }
  iterations++
  if (isSweep) {
    sweeps++
    log(`round ${iterations}: sweep ${sweeps} over the changed files, in ${targets.length} batch(es)`)
  } else {
    log(`round ${iterations}: ${targets.length}/${batches.length} batches active`)
  }

  let roundDispatched = false
  const applyExclusively = fileQueue()
  const results = await pipeline(
    targets,
    batch =>
      run(finderPrompt(batch, isSweep), {
        label: `find:${batch.name}@${iterations}`,
        phase: 'Find',
        schema: FINDINGS_SCHEMA,
        ...simplifyOpts,
      }),
    (found, batch) => {
      if (!found) return { status: 'finder-dead' }
      if (batch.progress === 'unread') batch.progress = 'read'
      if (found.findings.length === 0) return { status: 'clean' }
      return run(judgePrompt(found.findings, isSweep), {
        label: `judge:${batch.name}@${iterations}`,
        phase: 'Judge',
        schema: judgeSchema(found.findings.length),
        ...judgeOpts,
      }).then(j => ({ status: 'judged', findings: found.findings, verdicts: j }))
    },
    (prev, batch) => {
      if (!prev || prev.status !== 'judged') return prev
      if (!prev.verdicts) return { status: 'judge-dead' }
      const approved = []
      const rejected = []
      prev.findings.forEach((finding, i) => {
        const verdict = prev.verdicts.verdicts.find(v => v.index === i)
        if (verdict?.approved) {
          approved.push(finding)
        } else {
          rejected.push({ ...finding, reason: verdict?.reason ?? 'no verdict returned' })
        }
      })
      if (approved.length === 0) return { status: 'all-rejected', proposed: prev.findings.length, rejected }
      treeEdited = true
      roundApplierDispatched = true
      roundDispatched = true
      batch.progress = 'edited'
      const approvedFiles = approved.flatMap(f => f.files ?? [])
      return applyExclusively(approvedFiles, () => run(applyPrompt(approved), {
        label: `apply:${batch.name}@${iterations}`,
        phase: 'Apply',
        schema: APPLY_SCHEMA,
        ...applyOpts,
      })).then(r => {
        if (!r) for (const f of approvedFiles) unreportedEdits.add(f)
        return { status: 'applied', proposed: prev.findings.length, approved: approved.length, rejected, report: r, files: approvedFiles }
      })
    },
  )

  const newFiles = []
  const revived = new Set()
  const roundFiles = new Set()
  let roundApplied = 0
  const changesBefore = allChanges.length
  for (let i = 0; i < targets.length; i++) {
    const batch = targets[i]
    const r = results[i]
    if (!r || r.status === 'finder-dead' || r.status === 'judge-dead' || (r.status === 'applied' && !r.report)) {
      batch.status = batch.status === 'retrying' ? 'abandoned' : 'retrying'
      if (batch.status === 'abandoned') {
        if (batch.progress === 'unread') {
          unanalyzedFiles.push(...batch.files)
          log(`batch ${batch.name} abandoned after 2 dead agents; its files were never analysed`)
        } else if (batch.progress === 'edited') {
          abandonedAfterProgress.push(...batch.files)
          log(`batch ${batch.name} abandoned after 2 dead agents; an applier was dispatched to it, so its files may have been edited without being reported`)
        } else {
          abandonedAfterProgress.push(...batch.files)
          log(`batch ${batch.name} abandoned after 2 dead agents; a finder did read its files, so they are not listed as unanalysed`)
        }
      }
      if (r?.proposed) proposedTotal += r.proposed
      if (r?.approved) approvedTotal += r.approved
      if (r?.rejected) allRejected.push(...r.rejected)
      continue
    }
    if (!isSweep) batch.visits++
    if (r.status === 'clean') {
      batch.status = 'settled'
      continue
    }
    if (r.status === 'all-rejected') {
      proposedTotal += r.proposed
      allRejected.push(...r.rejected)
      batch.status = 'settled'
      continue
    }
    proposedTotal += r.proposed
    approvedTotal += r.approved
    allRejected.push(...(r.rejected ?? []))
    const report = r.report
    const applied = report.applied ?? []
    roundApplied += applied.length
    batch.status = applied.length > 0 ? 'active' : 'settled'
    if ((report.failed ?? []).length) {
      log(`batch ${batch.name}: ${report.failed.length} approved finding(s) could not be applied`)
    }
    const created = (report.createdFiles ?? []).filter(f => !known.has(f))
    for (const f of created.filter(f => !EXCLUDE_RE.test(f))) {
      known.add(f)
      wholeFile.add(f)
      newFiles.push(f)
    }
    filesCreatedDuringRun.push(...created)
    for (const change of applied) {
      for (const f of change.files ?? []) {
        if (!known.has(f)) {
          if (EXCLUDE_RE.test(f)) continue
          known.add(f)
          newFiles.push(f)
        }
        roundFiles.add(f)
        const owner = batches.find(b => b !== batch && b.status !== 'abandoned' && b.files.includes(f))
        if (owner) revived.add(owner)
      }
    }
    allChanges.push(...applied)
  }
  for (const b of revived) if (b.status === 'settled') b.status = 'active'
  for (const f of newFiles) assignNewFile(f)

  const treeHash = roundDispatched || !lastTreeHash ? await runHash(`hash:tree@${iterations}`) : lastTreeHash
  if (!treeHash) {
    stopReason = 'hash-unavailable'
    log(`round ${iterations}: the tree could not be hashed, so convergence cannot be confirmed; stopping and reporting the work done so far`)
    break
  }
  if (treeHash !== lastTreeHash) {
    const reported = new Set(allChanges.slice(changesBefore).flatMap(c => c.files ?? []))
    for (const f of results.flatMap(r => r?.files ?? [])) if (!reported.has(f)) unreportedEdits.add(f)
  }
  lastTreeHash = treeHash
  if (globalSeen.has(treeHash)) {
    log(`round ${iterations}: no new tree state`)
    allChanges.length = globalSeen.get(treeHash)
    for (const b of batches) if (b.status === 'active') b.status = 'settled'
  } else {
    globalSeen.set(treeHash, allChanges.length)
    for (const f of roundFiles) changedSinceSweep.add(f)
    log(`round ${iterations}: tree changed (${roundApplied} changes applied)`)
    const unreported = targets.filter((b, i) => results[i]?.status === 'applied' && !results[i].report?.applied?.length).flatMap(b => b.files)
    for (const b of batches) if (b.status === 'settled' && b.files.some(f => unreported.includes(f))) b.status = 'active'
  }
}

const openingFiles = openingComments?.commit?.committed ? openingComments.commit.files : []
const treeMoved = globalSeen.size > 1 || openingFiles.length > 0 || (treeEdited && stopReason === 'hash-unavailable')

let simplifyVerification = input.checkCmd ? 'no-changes' : 'not-configured'
let preexistingFailures = []
const settledTree = treeMoved ? await snapshot('snapshot the rounds', 'Verify') : null
if (input.checkCmd && treeMoved) {
  phase('Verify')
  simplifyVerification = 'ran'
  const check = await runCheck(input.checkCmd, 'check', 'Verify')
  if (!check?.passed) {
    log(`the check ${check ? 'fails' : 'could not run'} after the run; a fix-up looks at it`)
    const fix = await run(fixPrompt(check?.output), { label: 'fix:simplify', phase: 'Verify', schema: FIX_SCHEMA, ...fixOpts })
    if (!fix) {
      simplifyVerification = 'fixup-died'
      log('fix-up agent died; project state unverified')
    } else {
      outstandingFailures = fix.remaining
      preexistingFailures = fix.preexisting
      if (!fix.remaining.length && !fix.preexisting.length) {
        const recheck = await runCheck(input.checkCmd, 'check after fix-up', 'Verify')
        if (!recheck) simplifyVerification = 'unverified'
        else if (!recheck.passed) outstandingFailures = [{ file: null, message: 'the check still fails after the fix-up, which named no failure' }]
      }
      log(`fix-up: ${fix.fixed.length} repaired, ${outstandingFailures.length} left, ${fix.preexisting.length} there before the run`)
    }
  }
}

phase('Commit')
const commitSummary = [
  ...seedChanges.map(c => `- ${c.description}`),
  ...allChanges.map(c => `- ${firstSentence(c.description)}`),
].slice(0, 40).join('\n')
const { commit, head: committedHead } = await commitTree(commitPrompt(commitSummary), 'commit simplify', startHead)
let head = committedHead
log(commit.committed ? `simplify committed as ${commit.commitSha} (${commit.files.length} file(s))` : `simplify committed nothing: ${commit.reason}`)
const lateEdits = await changedAfter(settledTree, commit, 'list late edits')
if (commit.clean) {
  dropUndone(commit.files)
  allChanges.splice(0, Infinity, ...allChanges.filter(c => c.files?.some(f => commit.files.includes(f))))
}
const accountedFiles = new Set([...[...allChanges, ...seedChanges].flatMap(c => c.files ?? []), ...filesCreatedDuringRun])
const unaccountedFiles = commit.files.filter(f => unreportedEdits.has(f) || lateEdits.includes(f) || !accountedFiles.has(f))

const sourceTouched = commit.files.filter(f => !EXCLUDE_RE.test(f))
const commentFiles = sourceTouched.filter(f => PRUNE_EXTS.some((e) => f.endsWith(e)))
let closingComments = null
let closingSkipped = null
let closingError = null
if (input.skipComments) {
  closingSkipped = 'run by the caller'
} else if (stopReason !== 'converged') {
  closingSkipped = 'simplification never converged'
} else if (!commit.clean) {
  closingSkipped = `the run's commit is incomplete or could not be read (${commit.reason})`
} else if (commentFiles.length) {
  phase('Comments')
  const closingBase = openingComments?.head || BASE
  const lines = await scanComments(commentFiles, closingBase, 'scan closing comments', 'Comments')
  const files = lines ? Object.keys(lines) : commentFiles
  if (files.length) {
    const { result, error } = await runChild(input.noCommentsScript, { mode: 'delete-only', root: ROOT, files, ...(lines ? { lines } : {}), ...(closingBase ? { base: closingBase } : {}), tag: 'closing' }, 'closing comment pass')
    closingComments = result
    closingError = error
    if (error) log(`closing comment pass failed: ${error}`)
    if (result?.head) head = result.head
  }
}

const edited = allChanges.length > 0 || seedChanges.length > 0 || globalSeen.size > 1
const editedSinceStart = edited || openingFiles.length > 0
const editPossible = stopReason === 'hash-unavailable'
const unverified = ['fixup-died', 'unverified'].includes(simplifyVerification)
const noCheck = simplifyVerification === 'not-configured' && (editedSinceStart || editPossible)

const reportLines = []
const say = (text, prominent = false) => reportLines.push({ text, prominent })
const paths = (files) => files.map(f => `\`${f}\``).join(', ')

if (stopReason === 'all-batches-abandoned') {
  say('Every batch was abandoned because its agents kept dying or were skipped, so the scope was never analysed at all: nothing converged, and nothing is known about the shape of the code.', true)
}
if (stopReason === 'all-batches-abandoned-after-progress') {
  say('The loop stopped because every remaining batch\'s agents kept dying or were skipped, so convergence was never confirmed.')
  const anyRead = batches.some(b => b.progress !== 'unread')
  if (!anyRead) say('No round analysed the scope; only the seed appliers ran.')
  if (globalSeen.size > 1) say('The tree was left edited.')
  else if (anyRead) say('Earlier rounds analysed part of the scope without recording any change.')
}
function unsettled(phaseName, reason, changed) {
  if (reason === 'max-iterations') say(`The ${phaseName} phase did not settle within ${MAX_ROUNDS} rounds; the summary covers the work done so far.`)
  else if (reason === 'hash-unavailable') say(`The tree could not be hashed during the ${phaseName} phase, so its convergence could not be confirmed; the summary covers the work done so far.`)
  else return
  if (changed) say('The tree was edited.')
  else if (reason === 'max-iterations') say('Nothing was recorded as changed, and the final state could not be confirmed.')
  else say('Nothing was recorded as changed, an edit could not be ruled out, and the final state could not be confirmed.')
}
unsettled('simplify', stopReason, edited)
if (!input.skipComments && closingSkipped && commentFiles.length) say(`The closing comment pass did not run: ${closingSkipped}, so the comments the appliers wrote are still in the tree.`)
if (closingError) say(`The closing comment pass failed (${closingError}), so the comments the appliers wrote may still be in the tree.`)
if (closingComments?.commit && !closingComments.commit.clean) say(`The closing comment pass's commit is incomplete or could not be read: ${closingComments.commit.reason}.`, true)
if (seedFailed.length) say(`${seedFailed.length} seed(s) were not applied, or only in part: \`seeds.failed\` gives each reason.`)
if (unaccountedFiles.length) say(`The commit changes these files beyond what any applier reported (one died or reported too little, or the check, its fix-up or a commit hook edited them), so read their diff: ${paths(unaccountedFiles)}.`, true)
if (!commit.clean) say(`The run's commit is incomplete or could not be read, so some of its changes may sit uncommitted in the working tree: ${commit.reason}.`, true)
if (unanalyzedFiles.length) {
  say(`These files were never analysed because their batch's agents kept dying or were skipped${stopReason.startsWith('all-batches-abandoned') ? '' : ', so the rest of the scope could still converge'}: ${paths(unanalyzedFiles)}.`)
}
if (abandonedAfterProgress.length) {
  say(`These files' batch was dropped after repeated agent deaths, so the loop never confirmed they had settled and the scope as a whole cannot be said to have converged: ${paths(abandonedAfterProgress)}.`)
}
if (unverified) {
  say(`The project was never verified: run the check command manually; an empty list of check failures proves nothing.`, true)
}
if (preexistingFailures.length) {
  say(`The project's check already failed before the run, and still does; the run left those failures alone: ${preexistingFailures.map(f => `${f.file}: ${f.message}`).join('; ')}.`)
}
if (noCheck) {
  say('No check command could be found for this project, so the absence of check failures means nothing: verify every change the run made, including any it already committed, before relying on or pushing them.', true)
}

const summary = {}
for (const group of GROUPS) summary[group] = []
for (const change of allChanges) {
  const group = GROUPS.includes(change.group) ? change.group : 'Code simplifications'
  summary[group].push({ description: firstSentence(change.description), files: change.files })
}

const REJECTED_SHOWN = 10

function firstSentence(text) {
  const s = String(text || '')
  const end = s.search(/(?<!\b(?:[eE]\.g|[iI]\.e|[vV]s|[eE]tc|[cC]f))[.!?](?=\s+[A-Z`]|\s*$)/)
  const first = end >= 0 ? s.slice(0, end + 1) : s
  return first.length > 300 ? `${first.slice(0, 300)}…` : first
}

return {
  iterations,
  sweeps,
  stopReason,
  findingsProposed: proposedTotal,
  findingsApproved: approvedTotal,
  changesApplied: allChanges.length,
  rejectedTotal: allRejected.length,
  rejectedFindings: allRejected.slice(0, REJECTED_SHOWN).map(({ description, files, reason }) => ({ description: firstSentence(description), files, reason })),
  verification: simplifyVerification,
  unresolvedCheckFailures: outstandingFailures,
  seeds: {
    proposed: seeds.length,
    approved: seedsApproved,
    applied: seedChanges,
    files: seedFiles ? commit.files.filter(f => seedFiles.includes(f)) : commit.files,
    rejected: seedRejected.map(({ kind, file, symbol, description, reason }) => ({ kind, file, symbol, description, reason })),
    failed: seedFailed.map(({ kind, file, symbol, description, reason }) => ({ kind, file, symbol, description, reason })),
  },
  comments: { opening: openingComments, closing: closingComments },
  commit,
  head,
  touchedFiles: sourceTouched,
  unaccountedFiles,
  reportLines,
  summary,
}
