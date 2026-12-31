const { test } = require('node:test')
const assert = require('node:assert/strict')
const { SCRIPTS, repo, runWorkflow } = require('./harness.cjs')

function setUp(t, extra = {}) {
  const r = repo({ 'a/x.ts': 'let x = 1\n', 'b/y.ts': 'let y = 1\n', 'c/z.ts': 'let z = 1\n' })
  t.after(r.remove)
  for (const f of ['a/x.ts', 'b/y.ts', 'c/z.ts']) r.write(f, `${r.read(f)}let more = 1\n`)
  r.commit('author')
  return { r, args: { scope: 'branch', root: r.root, base: r.base, pruneExts: ['.ts'], skipComments: true, ...extra } }
}

const change = (files) => ({ group: 'Code simplifications', files, description: `Simplify ${files.join(' and ')}.` })

// `proposals` maps a batch label to the file lists its finder proposes, one per visit.
function agents(r, proposals, { edit = true } = {}) {
  let n = 0
  return (label, prompt) => {
    const [stage, batch] = label.split('@')[0].split(':')
    if (stage === 'find') return { findings: (proposals[batch]?.shift() || []).map(change) }
    if (stage === 'judge') return { verdicts: [...prompt.matchAll(/"description"/g)].map((_, index) => ({ index, approved: true, reason: 'ok' })) }
    if (stage === 'apply') {
      const approved = JSON.parse(prompt.slice(prompt.indexOf('(JSON):') + 7))
      for (const f of approved.flatMap((a) => a.files || [a.file])) if (edit) r.write(f, `let simpler = ${++n}\n`)
      return batch.startsWith('seeds')
        ? { applied: approved.map((a) => ({ index: a.index, description: 'Did it.', files: [a.file], kind: 'reshape', where: '' })), createdFiles: [], failed: [] }
        : { applied: approved, createdFiles: [], failed: [] }
    }
    if (label === 'commit simplify') { r.commit('simplify'); return { discarded: [], problem: '' } }
    throw new Error(`unexpected agent ${label}`)
  }
}

const finds = (labelled) => labelled(/^find:/).map((c) => c.label)

for (const direct of [true, false]) {
  test(`a run that changes nothing sweeps, checks and commits nothing (${direct ? 'own shell' : 'relayed'})`, async (t) => {
    const { r, args } = setUp(t, { checkCmd: 'false' })
    const { result, labelled } = await runWorkflow('simplify', args, agents(r, {}), { direct })
    assert.deepEqual(finds(labelled).sort(), ['find:a@1', 'find:b@1', 'find:c@1'])
    assert.deepEqual([result.stopReason, result.sweeps, result.commit.committed, result.commit.clean], ['converged', 0, false, true])
    assert.equal(labelled(/check|fix|commit simplify$/).filter((c) => !/tree/.test(c.label)).length, 0)
  })
}

test('changes inside one batch are read again by that batch only', async (t) => {
  const { r, args } = setUp(t, { checkCmd: 'true' })
  const { result, labelled } = await runWorkflow('simplify', args, agents(r, { a: [[['a/x.ts']]] }))
  assert.deepEqual(finds(labelled).sort(), ['find:a@1', 'find:a@2', 'find:b@1', 'find:c@1'])
  assert.deepEqual([result.stopReason, result.sweeps, result.changesApplied], ['converged', 0, 1])
  assert.deepEqual(result.commit.files, ['a/x.ts'])
  assert.equal(result.head, r.git('rev-parse', 'HEAD'))
})

test('changes across batches get one sweep over the changed files, and what it changes is read again', async (t) => {
  const { r, args } = setUp(t)
  const { result, labelled } = await runWorkflow('simplify', args, agents(r, { a: [[['a/x.ts']]], b: [[['b/y.ts']]], 'sweep#1': [[['a/x.ts']]] }))
  assert.deepEqual(finds(labelled).slice(3).sort(), ['find:a@2', 'find:a@4', 'find:b@2', 'find:sweep#1@3'])
  const sweep = labelled(/^find:sweep/)[0].prompt
  assert.ok(sweep.includes('- a/x.ts\n- b/y.ts') && !sweep.includes('c/z.ts'))
  assert.deepEqual([result.stopReason, result.sweeps, result.changesApplied], ['converged', 1, 3])
})

test('a batch whose applier edits without reporting it is read again', async (t) => {
  const { r, args } = setUp(t)
  const play = agents(r, { a: [[['a/x.ts']]] })
  const { labelled } = await runWorkflow('simplify', args, (label, prompt) => {
    const answer = play(label, prompt)
    return label.startsWith('apply') ? { ...answer, applied: [] } : answer
  })
  assert.deepEqual(finds(labelled).slice(3), ['find:a@2'])
})

test('a failing check reaches the fix-up with its output, and what failed before is reported', async (t) => {
  const { r, args } = setUp(t, { checkCmd: 'echo "y.ts broke"; exit 1' })
  const play = agents(r, { a: [[['a/x.ts']]] })
  const { result, labelled } = await runWorkflow('simplify', args, (label, prompt) => (label === 'fix:simplify' ? { fixed: [], remaining: [], preexisting: [{ file: 'y.ts', message: 'red' }] } : play(label, prompt)))
  assert.match(labelled(/^fix:/)[0].prompt, /y\.ts broke/)
  assert.ok(result.reportLines.some((l) => /already failed before the run/.test(l.text)))
})

test('seeds are judged, applied and committed', async (t) => {
  const { r, args } = setUp(t, { seeds: [{ kind: 'must-kill', file: 'a/x.ts', symbol: 'x', description: 'odd' }] })
  const { result } = await runWorkflow('simplify', args, agents(r, {}))
  assert.equal(result.seeds.applied.length, 1)
  assert.deepEqual(result.commit.files, ['a/x.ts'])
  assert.deepEqual(result.touchedFiles, ['a/x.ts'])
})

test('an edit no applier accounted for is committed under its name, even when the retry finds nothing', async (t) => {
  const { r, args } = setUp(t)
  const play = agents(r, { a: [[['a/x.ts']]] })
  const { result } = await runWorkflow('simplify', args, (label, prompt) => {
    if (!label.startsWith('apply')) return play(label, prompt)
    r.write('a/x.ts', 'let half = 1\n')
    r.write('b/y.ts', 'let half = 2\n')
    return null
  })
  assert.deepEqual([result.stopReason, result.changesApplied], ['converged', 0])
  assert.deepEqual([result.commit.files, result.touchedFiles, result.unaccountedFiles], Array(3).fill(['a/x.ts', 'b/y.ts']))
  assert.ok(result.reportLines.some((l) => l.prominent && l.text.includes('`b/y.ts`')))
})

test('an applier that reports changes it never made neither loops nor counts', async (t) => {
  const { r, args } = setUp(t)
  const { result } = await runWorkflow('simplify', args, agents(r, { a: Array.from({ length: 200 }, () => [['a/x.ts']]) }, { edit: false }))
  assert.deepEqual([result.stopReason, result.iterations, result.changesApplied, result.commit.committed], ['converged', 1, 0, false])
})

test('a base git does not know fails the launch instead of emptying the scope', async (t) => {
  const { args } = setUp(t, { base: 'a'.repeat(40) })
  const { result } = await runWorkflow('simplify', args, () => { throw new Error('no agent expected') })
  assert.equal(result.skipped, 'prepare-failed')
})

test('a seed applied across batches gets the sweep over what it changed', async (t) => {
  const { r, args } = setUp(t, { seeds: [{ kind: 'debt', file: 'a/x.ts', symbol: 'x', description: 'Share it.' }] })
  const play = agents(r, {})
  const { result, labelled } = await runWorkflow('simplify', args, (label, prompt) => {
    if (!label.startsWith('apply:seeds')) return play(label, prompt)
    r.write('a/x.ts', 'let shared = 1\n')
    r.write('b/y.ts', 'let shared = 2\n')
    return { applied: [{ index: 0, description: 'Shared.', files: ['a/x.ts', 'b/y.ts'], kind: 'reshape', where: '' }], createdFiles: [], failed: [] }
  })
  assert.equal(result.sweeps, 1)
  assert.ok(labelled(/^find:sweep/)[0].prompt.includes('- a/x.ts\n- b/y.ts'))
})

test('standalone, only files with a comment in scope reach Comment Sicko', async (t) => {
  const { r, args } = setUp(t)
  r.write('b/y.ts', "import '#lib/y'\n// why\nlet y = 1\n")
  r.write('a/x.ts', "import '#lib/x'\nlet x = 1\n")
  r.commit('more')
  delete args.skipComments
  const { labelled } = await runWorkflow('simplify', { ...args, noCommentsScript: SCRIPTS.noComments }, (label, prompt) => {
    if (label.startsWith('sicko')) return { touchedFiles: [], deletions: 0, mustKills: [], skips: [] }
    return agents(r, {})(label, prompt)
  })
  assert.deepEqual(labelled(/^sicko/).map((c) => c.label), ['sicko:b/y.ts@opening'])
})
