const { execFileSync, spawn, spawnSync } = require('node:child_process')
const { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { dirname, join } = require('node:path')

const SCRIPTS = {
  review: join(__dirname, '../adversarial-review-workflow/review.mjs'),
  simplify: join(__dirname, '../simplify-workflow/simplify.mjs'),
  noComments: join(__dirname, '../no-comments/no-comments.mjs'),
  mergeReady: join(__dirname, '../merge-ready-workflow/merge-ready.mjs'),
}

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor

// Like the machine's own shell, it kills what a command leaves running.
function shell(command) {
  const r = spawnSync('setsid', ['sh', '-c', command], { encoding: 'utf8', maxBuffer: 1 << 26 })
  try { process.kill(-r.pid, 'SIGKILL') } catch {}
  return `${r.stdout}${r.stderr}`
}

function directShell(commands) {
  const jobs = new Map()
  return {
    OutpostExec: async ({ command, runInBackground }) => {
      commands.push(command)
      if (!runInBackground) return shell(command)
      const jobId = `job${jobs.size}`
      const child = spawn('sh', ['-c', command])
      let output = ''
      child.stdout.on('data', (d) => { output += d })
      const ended = new Promise((resolve) => child.on('close', resolve))
      jobs.set(jobId, { ended, read: () => output })
      return `Started in the background as job ${jobId}, with bash in /. It keeps running past this turn.`
    },
    JobOutput: async ({ jobId }) => {
      const job = jobs.get(jobId)
      const code = await Promise.race([job.ended, new Promise((resolve) => setTimeout(resolve, 200, null))])
      return code === null ? `Background job ${jobId} (check) is still running.\n` : `Background job ${jobId} (check) exited with code ${code}.\n${job.read()}`
    },
  }
}

function repo(files) {
  const root = mkdtempSync(join(tmpdir(), 'skills-test-'))
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim()
  const write = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  const commit = (message) => {
    git('add', '-A')
    git('commit', '-q', '--allow-empty', '-m', message)
    return git('rev-parse', 'HEAD')
  }
  git('init', '-q')
  git('config', 'user.name', 'Test')
  git('config', 'user.email', 'test@example.com')
  for (const [path, text] of Object.entries(files)) write(path, text)
  return { root, git, write, commit, read: (path) => readFileSync(join(root, path), 'utf8'), base: commit('base'), remove: () => rmSync(root, { recursive: true, force: true }) }
}

// Runs a workflow script against `answer(label, prompt, opts)`, which plays every
// agent. `direct` gives the script a shell of its own, as Vulcain does; without
// it the agents asked to relay a command run it, and `relayed` may alter what they
// hand back.
async function runWorkflow(name, args, answer, { direct = true, relayed = (_, output) => output } = {}) {
  const calls = []
  const logs = []
  const commands = []
  const codemode = direct ? directShell(commands) : undefined
  const agent = async (prompt, opts) => {
    const call = { label: opts.label, phase: opts.phase, prompt, opts }
    calls.push(call)
    const relay = /Run exactly this command, once, and do nothing else:\n\n([\s\S]*)$/.exec(prompt)
    if (relay) return { output: relayed(opts.label, shell(relay[1])) }
    return answer(opts.label, prompt, opts)
  }
  const parallel = (thunks) => Promise.all(thunks.map(async (t) => { try { return await t() } catch { return null } }))
  const pipeline = (items, ...stages) => Promise.all(items.map(async (item, i) => {
    let value = item
    for (const stage of stages) {
      try { value = await stage(value, item, i) } catch { return null }
    }
    return value
  }))
  const execute = async (path, scriptArgs) => {
    const source = readFileSync(path, 'utf8').replace('export const meta', 'const meta')
    const script = new AsyncFunction('args', 'agent', 'parallel', 'pipeline', 'phase', 'log', 'workflow', 'budget', 'codemode', source)
    return script(scriptArgs, agent, parallel, pipeline, () => {}, (l) => logs.push(l), ({ scriptPath }, childArgs) => execute(scriptPath, childArgs), { total: null, spent: () => 0, remaining: () => Infinity }, codemode)
  }
  const result = await execute(SCRIPTS[name], args)
  return { result, calls, logs, commands, labelled: (pattern) => calls.filter((c) => pattern.test(c.label)) }
}

module.exports = { SCRIPTS, repo, runWorkflow, shell }
