const { test } = require('node:test')
const assert = require('node:assert/strict')
const { chmodSync } = require('node:fs')
const { join } = require('node:path')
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
        ? { applied: approved.map((a) => ({ index: a.index, description: 'Did it.', files: [a.file], kind: 'reshape', where: '' })), failed: [] }
        : { applied: approved, failed: [] }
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

for (const commits of [false, true]) {
  test(`an edit no applier accounted for is committed under its name, even when the retry finds nothing (${commits ? 'committed by the applier' : 'left in the tree'})`, async (t) => {
    const { r, args } = setUp(t)
    const play = agents(r, { a: [[['a/x.ts']]] })
    const { result } = await runWorkflow('simplify', args, (label, prompt) => {
      if (!label.startsWith('apply')) return play(label, prompt)
      r.write('a/x.ts', 'let half = 1\n')
      r.write('b/y.ts', 'let half = 2\n')
      if (commits) r.commit('mine')
      return null
    })
    assert.deepEqual([result.stopReason, result.changesApplied], ['converged', 0])
    assert.deepEqual([result.commit.committed, result.commit.clean, result.commit.commitSha], [true, true, r.git('rev-parse', 'HEAD')])
    assert.deepEqual([result.commit.files, result.touchedFiles, result.unaccountedFiles], Array(3).fill(['a/x.ts', 'b/y.ts']))
    assert.ok(result.reportLines.some((l) => l.prominent && l.text.includes('`b/y.ts`')))
  })
}

test('an applier that reports changes it never made neither loops nor counts', async (t) => {
  const { r, args } = setUp(t)
  const { result } = await runWorkflow('simplify', args, agents(r, { a: Array.from({ length: 200 }, () => [['a/x.ts']]) }, { edit: false }))
  assert.deepEqual([result.stopReason, result.iterations, result.changesApplied, result.commit.committed], ['converged', 1, 0, false])
})

test('what the fix-up edits is listed as unaccounted for, even in a file an applier reported', async (t) => {
  const { r, args } = setUp(t, { checkCmd: 'grep -q repaired a/x.ts' })
  const play = agents(r, { a: [[['a/x.ts']]] })
  const { result } = await runWorkflow('simplify', args, (label, prompt) => {
    if (label !== 'fix:simplify') return play(label, prompt)
    r.write('a/x.ts', 'let repaired = 1\n')
    return { fixed: ['It.'], remaining: [], preexisting: [] }
  })
  assert.deepEqual([result.verification, result.unresolvedCheckFailures, result.unaccountedFiles], ['ran', [], ['a/x.ts']])
})

test('a tracked file the check rewrites is listed as unaccounted for, even when it passes', async (t) => {
  const { r, args } = setUp(t, { checkCmd: 'echo "let written = 1" > a/x.ts' })
  const { result } = await runWorkflow('simplify', args, agents(r, { a: [[['a/x.ts']]], b: [[['b/y.ts']]] }))
  assert.deepEqual([result.commit.files, result.unaccountedFiles], [['a/x.ts', 'b/y.ts'], ['a/x.ts']])
})

test('an edit left by an applier that reported failure is unaccounted for, even in a file reported before', async (t) => {
  const { r, args } = setUp(t)
  const play = agents(r, { a: [[['a/x.ts']], [['a/x.ts']]] })
  const { result } = await runWorkflow('simplify', args, (label, prompt) => {
    const answer = play(label, prompt)
    return label === 'apply:a@2' ? { applied: [], failed: [{ description: 'Simplify.', reason: 'Unsafe.' }] } : answer
  })
  assert.deepEqual([result.stopReason, result.changesApplied, result.unaccountedFiles], ['converged', 1, ['a/x.ts']])
})

test('an edit a dying applier made outside its files is unaccounted for, even in a file reported before', async (t) => {
  const { r, args } = setUp(t)
  const play = agents(r, { a: [[['a/x.ts']]], b: [[['b/y.ts']], [['b/y.ts']]] })
  const { result } = await runWorkflow('simplify', args, (label, prompt) => {
    if (label !== 'apply:b@2') return play(label, prompt)
    r.write('a/x.ts', 'let half = 1\n')
    return null
  })
  assert.deepEqual([result.stopReason, result.unaccountedFiles], ['converged', ['a/x.ts']])
})

test('a file reported in a round where another applier died is unaccounted for', async (t) => {
  const { r, args } = setUp(t)
  const play = agents(r, { a: [[['a/x.ts']]], b: [[['a/x.ts', 'b/y.ts']]] })
  const { result } = await runWorkflow('simplify', args, (label, prompt) => {
    if (label !== 'apply:b@1') return play(label, prompt)
    r.write('a/x.ts', `${r.read('a/x.ts')}let half = 1\n`)
    return null
  })
  assert.deepEqual([result.stopReason, result.commit.files, result.unaccountedFiles], ['converged', ['a/x.ts'], ['a/x.ts']])
})

test('a reported file of a kind simplify does not read is unaccounted for', async (t) => {
  const { r, args } = setUp(t)
  const { result, labelled } = await runWorkflow('simplify', args, agents(r, { a: [[['a/x.ts', 'a/strings.json']]] }))
  assert.ok(labelled(/^find:/).every((c) => !c.prompt.includes('strings.json')))
  assert.deepEqual([result.commit.files, result.unaccountedFiles], [['a/strings.json', 'a/x.ts'], ['a/strings.json']])
})

test('a commit that leaves out a file git ignores is not clean', async (t) => {
  const { r, args } = setUp(t)
  r.write('.gitignore', 'helpers/\n')
  r.commit('ignore')
  const { result } = await runWorkflow('simplify', args, agents(r, { a: [[['a/x.ts', 'helpers/h.ts']]] }))
  assert.deepEqual([result.commit.files, result.commit.clean, result.complete], [['a/x.ts'], false, false])
  assert.match(result.commit.reason, /helpers\/h\.ts/)
})

test('a proposal its judge both approves and rejects is not applied', async (t) => {
  const { r, args } = setUp(t)
  const play = agents(r, { a: [[['a/x.ts']]] })
  const { result, labelled } = await runWorkflow('simplify', args, (label, prompt) => {
    const answer = play(label, prompt)
    return label.startsWith('judge') ? { verdicts: [...answer.verdicts, { index: 0, approved: false, reason: 'Unsafe.' }] } : answer
  })
  assert.deepEqual([labelled(/^apply:/).length, result.rejectedFindings.map((f) => f.reason)], [0, ['Unsafe.']])
})

test('a tree whose dirty file the relay leaves out is not taken for clean', async (t) => {
  const { r, args } = setUp(t)
  r.write('mine.ts', 'let mine = 1\n')
  const { result } = await runWorkflow('simplify', args, agents(r, {}), { direct: false, relayed: (label, output) => (label.startsWith('read tree') ? output.replace(/^dirty .*\n/m, '') : output) })
  assert.equal(result.skipped, 'prepare-failed')
})

test('a seed answered twice counts once, and as failed when either answer says so', async (t) => {
  const { r, args } = setUp(t, { seeds: [{ kind: 'must-kill', file: 'a/x.ts', symbol: 'x', description: 'odd' }, { kind: 'must-kill', file: 'b/y.ts', symbol: 'y', description: 'odd' }] })
  const play = agents(r, {})
  const { result } = await runWorkflow('simplify', args, (label, prompt) => {
    const answer = play(label, prompt)
    if (label.startsWith('apply:seeds a')) return { applied: [...answer.applied, ...answer.applied], failed: [] }
    if (label.startsWith('apply:seeds b')) return { applied: answer.applied, failed: [{ index: answer.applied[0].index, reason: 'Unsafe.' }] }
    return answer
  })
  assert.deepEqual([result.seeds.applied.map((s) => s.file), result.seeds.failed.map((s) => s.reason)], [['a/x.ts'], ['Unsafe.']])
})

test('what a commit hook rewrites is unaccounted for, without a check command too', async (t) => {
  const { r, args } = setUp(t)
  r.write('.git/hooks/pre-commit', '#!/bin/sh\necho "let hooked = 1" >> a/x.ts\ngit add a/x.ts\n')
  chmodSync(join(r.root, '.git/hooks/pre-commit'), 0o755)
  const { result } = await runWorkflow('simplify', args, agents(r, { a: [[['a/x.ts']]], b: [[['b/y.ts']]] }))
  assert.deepEqual([result.commit.files, result.unaccountedFiles], [['a/x.ts', 'b/y.ts'], ['a/x.ts']])
})

test('a seed whose judge or applier never answers, or answers without it, is reported as failed', async (t) => {
  const limit = Object.assign(new Error('cap'), { name: 'WorkflowAgentCapError' })
  for (const [stage, act] of [['judge:seeds', () => null], ['judge:seeds', () => { throw limit }], ['apply:seeds', () => null], ['apply:seeds', () => ({ applied: [], failed: [] })]]) {
    const { r, args } = setUp(t, { seeds: [{ kind: 'constraint', file: 'a/x.ts', symbol: 'x', description: 'x stays odd' }] })
    const play = agents(r, {})
    const { result } = await runWorkflow('simplify', args, (label, prompt) => (label.startsWith(stage) ? act() : play(label, prompt)))
    assert.deepEqual([result.seeds.applied.length, result.seeds.rejected.length, result.seeds.failed.map((s) => s.description)], [0, 0, ['x stays odd']])
    assert.equal(result.complete, false)
  }
})

test('a file outside the scope that an applier changed is read by a finder too', async (t) => {
  const { r, args } = setUp(t)
  r.write('lib/caller.ts', 'let c = 1\n')
  args.base = r.commit('caller')
  r.write('a/x.ts', 'let x = 3\n')
  r.commit('mine')
  const { result, labelled } = await runWorkflow('simplify', args, agents(r, { a: [[['a/x.ts', 'lib/caller.ts']]] }))
  assert.deepEqual(result.commit.files, ['a/x.ts', 'lib/caller.ts'])
  assert.ok(labelled(/^find:/).some((c) => c.prompt.includes('- lib/caller.ts')))
})

test('a new file its applier does not list as created is open to the finder whole', async (t) => {
  const { r, args } = setUp(t)
  const play = agents(r, { a: [[['a/x.ts', 'a/new.ts']]] })
  const { labelled } = await runWorkflow('simplify', args, play)
  const { prompt } = labelled(/^find:a@2/)[0]
  assert.ok(prompt.includes('- a/new.ts') && prompt.includes('anywhere in a file git does not track'))
})

test('a file an applier left without naming it in a change is unaccounted for', async (t) => {
  for (const landed of [[], [change(['a/x.ts'])]]) {
    const { r, args } = setUp(t)
    const play = agents(r, { a: [[['a/x.ts']]] })
    const { result } = await runWorkflow('simplify', args, (label, prompt) => {
      if (!label.startsWith('apply')) return play(label, prompt)
      r.write('a/half.ts', 'let half = 1\n')
      if (landed.length) r.write('a/x.ts', 'let simpler = 1\n')
      return { applied: landed, createdFiles: ['a/half.ts'], failed: [{ description: 'Extract.', reason: 'Unsafe.' }] }
    })
    assert.deepEqual(result.unaccountedFiles, ['a/half.ts'])
  }
})

test('a mode change alone is seen, and checked', async (t) => {
  const { r, args } = setUp(t, { scope: 'codebase', base: undefined, checkCmd: 'test ! -x a/x.ts' })
  const play = agents(r, { a: [[['a/x.ts']]] }, { edit: false })
  const { result } = await runWorkflow('simplify', args, (label, prompt) => {
    if (label.startsWith('apply')) chmodSync(join(r.root, 'a/x.ts'), 0o755)
    return label === 'fix:simplify' ? null : play(label, prompt)
  })
  assert.deepEqual([result.changesApplied, result.verification], [1, 'fixup-died'])
})

test('a change the fix-up undid is not reported as applied', async (t) => {
  const { r, args } = setUp(t, { checkCmd: 'grep -q "let x = 1" a/x.ts' })
  const before = r.read('a/x.ts')
  const play = agents(r, { a: [[['a/x.ts']]], b: [[['b/y.ts']]] })
  const { result } = await runWorkflow('simplify', args, (label, prompt) => {
    if (label !== 'fix:simplify') return play(label, prompt)
    r.write('a/x.ts', before)
    return { fixed: ['Undone.'], remaining: [], preexisting: [] }
  })
  assert.deepEqual([result.commit.files, result.changesApplied, result.summary['Code simplifications'].map((c) => c.files)], [['b/y.ts'], 1, [['b/y.ts']]])
})

test('no command moves the shell out of the folder it starts in', async (t) => {
  const { r, args } = setUp(t)
  const { commands } = await runWorkflow('simplify', args, agents(r, {}))
  assert.deepEqual(commands.filter((c) => !/^(\(|out=)/.test(c)), [])
})

test('an enforcement a later round removed is reported as failed, and undone edits are not counted', async (t) => {
  const { r, args } = setUp(t, { seeds: [{ kind: 'constraint', file: 'a/x.ts', symbol: 'x', description: 'x stays odd' }] })
  const before = r.read('a/x.ts')
  const play = agents(r, { a: [[['a/x.ts']]] })
  const { result } = await runWorkflow('simplify', args, (label, prompt) => {
    const answer = play(label, prompt)
    if (label.startsWith('apply:seeds')) return { ...answer, applied: [{ ...answer.applied[0], kind: 'type', where: 'Odd' }] }
    if (label.startsWith('apply:a')) r.write('a/x.ts', before)
    return answer
  })
  assert.deepEqual([result.commit.committed, result.changesApplied, result.seeds.applied, result.seeds.failed.length], [false, 0, [], 1])
})

test('a constraint its applier names no enforcement for is reported as failed', async (t) => {
  const { r, args } = setUp(t, { seeds: [{ kind: 'constraint', file: 'a/x.ts', symbol: 'x', description: 'x stays odd' }] })
  const { result } = await runWorkflow('simplify', args, agents(r, {}))
  assert.deepEqual([result.commit.files, result.seeds.applied, result.seeds.failed.length], [['a/x.ts'], [], 1])
})

for (const [name, relayed] of [
  ['the tree before it', (label, output) => (label.startsWith('commit simplify tree.') ? '' : output)],
  ['part of its files', (label, output) => (label.startsWith('commit simplify') ? output.replace(/^.*stray\.ts\n/gm, '') : output)],
]) {
  test(`a commit is not reported clean when ${name} could not be read`, async (t) => {
    const { r, args } = setUp(t)
    const play = agents(r, { a: [[['a/x.ts']]] })
    const { result } = await runWorkflow('simplify', args, (label, prompt) => {
      if (label.startsWith('apply')) r.write('stray.ts', 'let stray = 1\n')
      return play(label, prompt)
    }, { direct: false, relayed })
    assert.equal(result.commit.clean, false)
    assert.ok(result.reportLines.some((l) => l.prominent && l.text.includes('could not be read')))
  })
}

test('a file only moved is left out, one moved and edited is not', async (t) => {
  const { r, args } = setUp(t)
  const text = (name) => Array.from({ length: 20 }, (_, i) => `let ${name}${i} = ${i}\n`).join('')
  for (const name of ['moved', 'edited']) r.write(`old/${name}.ts`, text(name))
  args.base = r.commit('before')
  r.git('mv', 'old', 'new')
  r.write('new/edited.ts', `${text('edited')}let more = 1\n`)
  r.commit('move')
  const { labelled } = await runWorkflow('simplify', args, agents(r, {}))
  assert.deepEqual(labelled(/^find:/).map((c) => c.prompt.match(/^- \S+$/gm)), [['- new/edited.ts']])
})

test('a file moved with another mode stays in scope, and a pattern only JavaScript reads filters it', async (t) => {
  const { r, args } = setUp(t)
  r.write('old/run.ts', 'let run = 1\n')
  args.base = r.commit('before')
  r.git('mv', 'old', 'new')
  chmodSync(join(r.root, 'new/run.ts'), 0o755)
  r.commit('move')
  const scoped = await runWorkflow('simplify', args, agents(r, {}))
  assert.deepEqual(scoped.labelled(/^find:/).map((c) => c.prompt.match(/^- \S+$/gm)), [['- new/run.ts']])
  const filtered = await runWorkflow('simplify', { ...args, excludePattern: "^new/(?=run)|it's" }, agents(r, {}))
  assert.equal(filtered.result.skipped, 'nothing-to-simplify')
  await assert.rejects(runWorkflow('simplify', { ...args, excludePattern: '(' }, agents(r, {})), /regular expression/)
})

test('uncommitted changes stop the launch untouched', async (t) => {
  const { r, args } = setUp(t)
  const head = r.git('rev-parse', 'HEAD')
  r.write('mine.ts', 'work in progress\n')
  const { result } = await runWorkflow('simplify', args, () => { throw new Error('no agent expected') })
  assert.equal(result.skipped, 'prepare-failed')
  assert.match(result.error, /mine\.ts/)
  assert.deepEqual([r.git('rev-parse', 'HEAD'), r.read('mine.ts')], [head, 'work in progress\n'])
})

test('a seed reported done without any edit counts as failed, and its applier runs at the given effort', async (t) => {
  const { r, args } = setUp(t, { model: 'opus', effort: 'low', seeds: [{ kind: 'constraint', file: 'a/x.ts', symbol: 'x', description: 'x stays odd' }] })
  const { result, labelled } = await runWorkflow('simplify', args, agents(r, {}, { edit: false }))
  assert.deepEqual([result.seeds.applied, result.seeds.failed.map((f) => [f.file, f.description])], [[], [['a/x.ts', 'x stays odd']]])
  assert.equal(labelled(/^apply:seeds/)[0].opts.effort, 'low')
})

test('a change reported across batches but never made schedules no sweep', async (t) => {
  const { r, args } = setUp(t)
  const same = () => Array.from({ length: 200 }, () => [['a/x.ts', 'b/y.ts']])
  const { result } = await runWorkflow('simplify', args, agents(r, { a: same(), 'sweep#1': same() }, { edit: false }))
  assert.deepEqual([result.stopReason, result.iterations, result.sweeps], ['converged', 1, 0])
})

test('changes that brought the tree back to an earlier state are not reported', async (t) => {
  const { r, args } = setUp(t)
  const texts = ['let inlined = 1\n', 'let extracted = 1\n', 'let inlined = 1\n']
  const play = agents(r, { a: Array.from({ length: 9 }, () => [['a/x.ts']]) })
  const { result } = await runWorkflow('simplify', args, (label, prompt) => {
    const answer = play(label, prompt)
    if (label.startsWith('apply:a')) r.write('a/x.ts', texts.shift())
    return answer
  })
  assert.deepEqual([result.stopReason, result.iterations, result.changesApplied], ['converged', 3, 1])
})

test('a run whose edits all cancelled out runs no check', async (t) => {
  const { r, args } = setUp(t, { checkCmd: 'echo 1 > a/written.ts' })
  const texts = ['let other = 1\n', r.read('a/x.ts')]
  const play = agents(r, { a: Array.from({ length: 9 }, () => [['a/x.ts']]) })
  const { result } = await runWorkflow('simplify', args, (label, prompt) => {
    const answer = play(label, prompt)
    if (label.startsWith('apply:a')) r.write('a/x.ts', texts.shift())
    return answer
  })
  assert.deepEqual([result.verification, result.changesApplied, result.commit.committed], ['no-changes', 0, false])
})

test('a diff git cannot make fails the launch instead of emptying the scope', async (t) => {
  for (const scope of ['branch', 'codebase']) {
    const { r, args } = setUp(t, { scope, ...(scope === 'codebase' ? { base: undefined } : {}) })
    if (scope === 'codebase') r.write('.git/index', 'broken')
    else r.git('config', 'diff.orderFile', '/nowhere')
    const { result } = await runWorkflow('simplify', args, () => { throw new Error('no agent expected') })
    assert.equal(result.skipped, 'prepare-failed', scope)
  }
  const { args } = setUp(t, { base: 'a'.repeat(40) })
  const { result } = await runWorkflow('simplify', args, () => { throw new Error('no agent expected') })
  assert.equal(result.skipped, 'prepare-failed')
})

test('a run whose comment pass died is not complete', async (t) => {
  const { r, args } = setUp(t)
  r.write('b/y.ts', 'let y = 1 // why\n')
  r.commit('comment')
  delete args.skipComments
  const { result } = await runWorkflow('simplify', { ...args, noCommentsScript: SCRIPTS.noComments }, (label, prompt) => (label.startsWith('sicko') ? null : agents(r, {})(label, prompt)))
  assert.deepEqual([result.stopReason, result.commit.clean, result.complete], ['converged', true, false])
})

test('a run is complete only when its closing comment pass is too', async (t) => {
  for (const dies of [false, true]) {
    const { r, args } = setUp(t)
    delete args.skipComments
    const play = agents(r, { a: [[['a/x.ts']]] })
    const { result } = await runWorkflow('simplify', { ...args, noCommentsScript: SCRIPTS.noComments }, (label, prompt) => {
      if (label.startsWith('sicko')) { r.write('a/x.ts', 'let simpler = 1\n'); return { touchedFiles: ['a/x.ts'], deletions: 1, mustKills: [], skips: [] } }
      if (label.startsWith('audit')) return { verdict: 'accept', failure: '', restored: [], deletedKeeps: 0, mustKills: [], constraints: [] }
      if (label.startsWith('commit@')) { if (dies) return null; r.commit('strip'); return { discarded: [], problem: '' } }
      const answer = play(label, prompt)
      if (label.startsWith('apply:a')) r.write('a/x.ts', 'let simpler = 1 // why\n')
      return answer
    })
    assert.deepEqual([result.stopReason, result.commit.clean, result.complete], ['converged', true, !dies])
  }
})

test('a seed applied across batches gets the sweep over what it changed', async (t) => {
  const { r, args } = setUp(t, { seeds: [{ kind: 'debt', file: 'a/x.ts', symbol: 'x', description: 'Share it.' }] })
  const play = agents(r, {})
  const { result, labelled } = await runWorkflow('simplify', args, (label, prompt) => {
    if (!label.startsWith('apply:seeds')) return play(label, prompt)
    r.write('a/x.ts', 'let shared = 1\n')
    r.write('b/y.ts', 'let shared = 2\n')
    return { applied: [{ index: 0, description: 'Shared.', files: ['a/x.ts', 'b/y.ts'], kind: 'reshape', where: '' }], failed: [] }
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

test('standalone, the closing comment pass runs only over files where the run left a comment', async (t) => {
  for (const [text, expected] of [['let simpler = 1\n', []], ['let simpler = 1 // why\n', ['sicko:a/x.ts@closing']]]) {
    const { r, args } = setUp(t)
    delete args.skipComments
    const play = agents(r, { a: [[['a/x.ts']]], b: [[['b/y.ts']]] })
    const { labelled } = await runWorkflow('simplify', { ...args, noCommentsScript: SCRIPTS.noComments }, (label, prompt) => {
      if (label.startsWith('sicko')) return { touchedFiles: [], deletions: 0, mustKills: [], skips: [] }
      const answer = play(label, prompt)
      if (label.startsWith('apply:a')) r.write('a/x.ts', text)
      return answer
    })
    assert.deepEqual(labelled(/^sicko/).map((c) => c.label), expected)
  }
})
