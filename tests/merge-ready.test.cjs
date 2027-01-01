const { test } = require('node:test')
const assert = require('node:assert/strict')
const { chmodSync } = require('node:fs')
const { join } = require('node:path')
const { SCRIPTS, repo, runWorkflow } = require('./harness.cjs')

const FILES = ['a.ts', 'b.ts', 'c.ts']

function setUp(t, extra = {}) {
  const r = repo(Object.fromEntries(FILES.map((f) => [f, 'let v = 0\n'])))
  t.after(r.remove)
  for (const f of FILES) r.write(f, 'let v = 1\n')
  const loopStart = r.commit('author')
  return { r, loopStart, args: { scope: 'branch', root: r.root, base: r.base, loopStart, context: 'A project.', pruneExts: ['.ts'], reviewScript: SCRIPTS.review, simplifyScript: SCRIPTS.simplify, noCommentsScript: SCRIPTS.noComments, ...extra } }
}

// `rounds[n]` lists the findings the finders of round n+1 report, one finder per file.
function agents(r, rounds, { fixText = (n) => `let v = ${n}\n`, design, debt = { refactors: [], decisions: [] }, extra = () => undefined } = {}) {
  let round = 0
  let n = 1
  const severities = []
  return (label, prompt, opts) => {
    const custom = extra(label, prompt, opts)
    if (custom !== undefined) return custom
    if (label.startsWith('scout')) {
      if (label !== 'scout @closing') round = Number(label.slice(7))
      const files = [...prompt.matchAll(/^- (\S+\.ts)$/gm)].map((m) => m[1])
      return { dimensions: files.map((f) => ({ key: f, title: f, focus: f, files: [f], production: true })) }
    }
    if (label.startsWith('find: ')) {
      const key = label.slice(6)
      const mine = key === 'loop-changes' ? rounds.confirm?.splice(0) || [] : (rounds[round - 1] || []).filter((f) => f.file === key)
      for (const f of mine) severities.push(f.severity)
      return { findings: mine.map((f) => ({ title: 'T', line: 1, description: 'D.', evidence: 'E', suggestedFix: 'F', ...f })) }
    }
    if (label.startsWith('materiality')) return { verdict: 'confirm', ground: 'none', severity: 'low', reason: '' }
    if (label.startsWith('technical')) return { verdict: 'confirm', reason: '' }
    if (label === 'root-cause clustering') return { clusters: [] }
    if (label.startsWith('implement')) {
      return { results: [...prompt.matchAll(/Finding #(\d+) .*\nLocation: (\S+?):/g)].map(([, id, file]) => {
        r.write(file, fixText(++n))
        return { id: Number(id), outcome: 'applied', commitSha: r.commit(`fix ${id}`), reason: '', excludedKind: null, plan: '', notes: '' }
      }) }
    }
    if (label.startsWith('triage')) return { verdicts: [...prompt.matchAll(/Finding #(\d+)/g)].map((m) => ({ id: Number(m[1]), kinds: ['logic'], reason: '' })) }
    if (label.startsWith('design')) return design
    if (label === 'debt review') return debt
    if (label.startsWith('sicko')) return { touchedFiles: [], deletions: 0, mustKills: [], skips: [] }
    if (label.startsWith('find:')) return { findings: [] }
    throw new Error(`unexpected agent ${label}`)
  }
}

test('a quiet first round converges with no confirmation, and nothing is committed', async (t) => {
  const { r, args, loopStart } = setUp(t)
  const { result, labelled } = await runWorkflow('mergeReady', args, agents(r, [[]]))
  assert.deepEqual([result.stopReason, result.rounds.length], ['converged', 1])
  assert.equal(labelled(/^find: loop-changes/).length, 0)
  assert.equal(result.simplify.ran, true)
  assert.equal(r.git('rev-parse', 'HEAD'), loopStart)
})

for (const direct of [true, false]) {
  test(`once quiet, one finder reads what the loop changed instead of the whole scope (${direct ? 'own shell' : 'relayed'})`, async (t) => {
    const { r, args, loopStart } = setUp(t)
    const high = (file) => ({ file, severity: 'high' })
    const { result, labelled } = await runWorkflow('mergeReady', args, agents(r, [[high('a.ts'), high('b.ts')], [high('a.ts'), high('b.ts')], []]), { direct })
    assert.equal(result.stopReason, 'converged')
    assert.deepEqual(result.rounds.map((x) => [x.round, Boolean(x.confirmation), x.setAside ?? 0]), [[1, false, 0], [2, false, 0], [3, false, 1], [4, true, 1]])
    const [finder] = labelled(/^find: loop-changes/)
    assert.ok(finder.prompt.includes(`git diff ${loopStart} HEAD`))
    assert.ok(finder.prompt.includes('- a.ts\n- b.ts') && !finder.prompt.includes('- c.ts'))
    assert.deepEqual(labelled(/^scout/).map((c) => c.label), ['scout @1', 'scout @2', 'scout @3'])
  })
}

test('a high fix found by the confirmation reopens the loop, a medium one does not', async (t) => {
  for (const [severity, count] of [['high', 6], ['medium', 4]]) {
    const { r, args } = setUp(t)
    const both = [{ file: 'a.ts', severity: 'high' }, { file: 'b.ts', severity: 'high' }]
    const rounds = [both, both]
    rounds.confirm = [{ file: 'a.ts', severity }]
    const { result } = await runWorkflow('mergeReady', args, agents(r, rounds))
    assert.equal(result.stopReason, 'converged')
    assert.equal(result.rounds.length, count, severity)
  }
})

test('a file whose finding lost its skeptic, or whose finder died, is never set aside as clean', async (t) => {
  const { r, args } = setUp(t)
  const always = Array.from({ length: 50 }, () => [{ file: 'a.ts', severity: 'high' }])
  const { result, labelled } = await runWorkflow('mergeReady', args, agents(r, always, {
    extra: (label) => (label.startsWith('technical') || label === 'find: b.ts' ? null : undefined),
  }))
  assert.equal(result.stopReason, 'max-rounds')
  const lastScout = labelled(/^scout/).at(-1).prompt
  assert.ok(lastScout.includes('- a.ts\n- b.ts') && !lastScout.includes('- c.ts'))
})

test('the confirmation finder also reads the files the loop deleted', async (t) => {
  const { r, args } = setUp(t)
  const fix = (severity) => [{ file: 'a.ts', severity }]
  const play = agents(r, [fix('high'), fix('high'), fix('low')])
  let fixes = 0
  const { labelled } = await runWorkflow('mergeReady', args, (label, prompt, opts) => {
    if (!label.startsWith('implement') || ++fixes < 3) return play(label, prompt, opts)
    r.git('rm', '-q', 'a.ts')
    return { results: [{ id: Number(/Finding #(\d+)/.exec(prompt)[1]), outcome: 'applied', commitSha: r.commit('fix: drop a'), reason: '', excludedKind: null, plan: '', notes: '' }] }
  })
  assert.match(labelled(/^find: loop-changes/)[0]?.prompt || '', /^- a\.ts$/m)
})

test('three rounds of production fixes in one file bring a design review, whose costs stop the loop', async (t) => {
  const { r, args } = setUp(t, { checkCmd: 'true' })
  const again = [{ file: 'a.ts', severity: 'high' }]
  const design = { verdict: 'redesign', reason: 'Shared.', design: 'Better.', replaces: [], revalidate: '', cons: ['slower'], files: ['a.ts'] }
  const { result } = await runWorkflow('mergeReady', args, agents(r, [again, again, again], { design }))
  assert.equal(result.stopReason, 'redesign-suggested')
  assert.match(result.designReviews[0].auto.why, /slower/)
})

test('a redesign without cost lands, and one the check rejects is undone', async (t) => {
  for (const lands of [true, false]) {
    const { r, args } = setUp(t, { checkCmd: 'grep -q redesigned a.ts && test ! -f broken || ! grep -q redesigned a.ts' })
    const again = [{ file: 'a.ts', severity: 'high' }]
    const design = { verdict: 'redesign', reason: 'Shared.', design: 'Better.', replaces: [], revalidate: '', cons: [], files: ['a.ts', 'broken'] }
    const { result } = await runWorkflow('mergeReady', args, agents(r, [again, again, again], {
      design,
      fixText: (n) => `let v = ${n}\nlet w = 1\nlet x = 1\n`,
      extra: (label) => {
        if (label.startsWith('redesign skeptic')) return { cons: [] }
        if (label.startsWith('redesign a.ts')) {
          r.write('a.ts', 'redesigned\n')
          if (!lands) r.write('broken', '')
          return { done: true, reason: '' }
        }
        if (label.startsWith('commit redesign')) { r.commit('redesign'); return { problem: '' } }
      },
    }))
    const { auto } = result.designReviews[0]
    assert.equal(auto.applied, lands)
    if (lands) assert.deepEqual([auto.files, auto.netLines, result.stopReason], [['a.ts'], -2, 'converged'])
    else assert.deepEqual([result.stopReason, r.git('status', '--porcelain'), r.read('a.ts').includes('redesigned')], ['redesign-suggested', '', false])
  }
})

test('debt refactors and flags over the fixes reach simplify as seeds, and the refactors get a closing review', async (t) => {
  const { r, args, loopStart } = setUp(t)
  const { result, labelled } = await runWorkflow('mergeReady', args, agents(r, [[]], {
    debt: { refactors: [{ file: 'b.ts', symbol: 'v', description: 'Twice.' }], decisions: [] },
    extra: (label, prompt) => {
      if (label.startsWith('judge:seeds')) return { verdicts: [{ index: 0, approved: true, reason: '' }] }
      if (label.startsWith('apply:seeds')) { r.write('b.ts', 'let once = 1 // why\n'); return { applied: [{ index: 0, description: 'Merged.', files: ['b.ts'], kind: 'reshape', where: '' }], failed: [] } }
      if (label === 'commit simplify') { r.commit('simplify'); return { discarded: [], problem: '' } }
    },
  }))
  assert.equal(result.simplify.result.seeds.applied.length, 1)
  assert.deepEqual(result.closingReview.files, ['b.ts'])
  assert.equal(result.closingReview.ran, true)
  assert.ok(labelled(/^scout @closing/)[0].prompt.includes(loopStart), 'the closing review starts where simplify did')
  assert.deepEqual(labelled(/^sicko/).map((c) => c.label), ['sicko:b.ts@after simplify'])
  assert.deepEqual(result.possiblyDirty, [])
})

test('what an applier that died half way left in the commit gets a closing review', async (t) => {
  const { r, args } = setUp(t)
  const { result } = await runWorkflow('mergeReady', args, agents(r, [[]], {
    debt: { refactors: [{ file: 'b.ts', symbol: 'v', description: 'Twice.' }], decisions: [] },
    extra: (label) => {
      if (label.startsWith('judge:seeds')) return { verdicts: [{ index: 0, approved: true, reason: '' }] }
      if (label.startsWith('apply:seeds')) { r.write('c.ts', 'let half = 1\n'); return null }
      if (label === 'commit simplify') { r.commit('simplify'); return { discarded: [], problem: '' } }
    },
  }))
  assert.deepEqual(result.closingReview.files, ['c.ts'])
})

test('the closing review reads every file the seeds changed, whatever their applier reported', async (t) => {
  const { r, args } = setUp(t)
  const seed = (file) => ({ file, symbol: 'v', description: `Rework ${file}.` })
  const ordinary = { group: 'Code simplifications', files: ['a.ts'], description: 'Simplify it.' }
  let proposed = false
  const { result } = await runWorkflow('mergeReady', args, agents(r, [[]], {
    debt: { refactors: [seed('a.ts'), seed('b.ts'), seed('c.ts')], decisions: [] },
    extra: (label, prompt) => {
      if (label.startsWith('judge:')) return { verdicts: [0, 1, 2].map((index) => ({ index, approved: true, reason: '' })) }
      if (label.startsWith('apply:seeds')) {
        for (const f of ['a.ts', 'b.ts', 'new.ts']) r.write(f, 'let seeded = 1\n')
        const applied = (index, file) => ({ index, description: 'Did it.', files: [file], kind: 'reshape', where: '' })
        return { applied: [applied(1, 'b.ts'), applied(2, 'c.ts')], failed: [{ index: 0, reason: 'Unsafe.' }] }
      }
      if (/^find:\S/.test(label)) { const first = !proposed; proposed = true; return { findings: first ? [ordinary] : [] } }
      if (label.startsWith('apply:')) { r.write('a.ts', 'let simpler = 1\n'); return { applied: [ordinary], failed: [] } }
      if (label === 'commit simplify') { r.commit('simplify'); return { discarded: [], problem: '' } }
    },
  }))
  const { seeds } = result.simplify.result
  assert.deepEqual([seeds.applied.map((s) => s.file), seeds.failed.map((s) => s.file).sort()], [['b.ts'], ['a.ts', 'c.ts']])
  assert.deepEqual(result.closingReview.files, ['a.ts', 'b.ts', 'new.ts'])
})

test('a redesign its implementer committed is still gated and undone, and what the check writes is never committed', async (t) => {
  for (const strays of [true, false]) {
    const { r, args } = setUp(t, { checkCmd: 'echo out > "out-$(date +%N).txt"' })
    const again = [{ file: 'a.ts', severity: 'high' }]
    const { result } = await runWorkflow('mergeReady', args, agents(r, [again, again, again], {
      design: { verdict: 'redesign', reason: 'Shared.', design: 'Better.', replaces: [], revalidate: '', cons: [], files: ['a.ts'] },
      fixText: (n) => `let v = ${n}\nlet w = 1\nlet x = 1\n`,
      extra: (label) => {
        if (label.startsWith('redesign skeptic')) return { cons: [] }
        if (label.startsWith('redesign a.ts')) {
          assert.equal(r.git('status', '--porcelain'), '')
          r.write('a.ts', 'redesigned\n')
          if (strays) r.write('b.ts', 'stray\n')
          r.commit('mine')
          return { done: true, reason: '' }
        }
        if (label.startsWith('commit redesign')) { r.commit('redesign'); return { problem: '' } }
      },
    }))
    const { auto } = result.designReviews[0]
    assert.deepEqual([auto.applied, result.stopReason], strays ? [false, 'redesign-suggested'] : [true, 'converged'])
    assert.equal(r.read('a.ts').includes('redesigned'), !strays)
    assert.equal(r.read('b.ts'), 'let v = 1\n')
    assert.ok(!r.git('ls-files').includes('out-'))
  }
})

test('a file a fix touched gets a finder even when the list of its files came back cut', async (t) => {
  const { r, args } = setUp(t)
  const { labelled } = await runWorkflow('mergeReady', args, agents(r, [[{ file: 'a.ts', severity: 'high' }], []], {
    extra: (label) => { if (label.startsWith('implement')) r.write('extra.ts', 'let extra = 1 // why\n') },
  }), { direct: false, relayed: (label, output) => (label.startsWith('cleanup after') ? output.replace(/^file extra\.ts\n/m, '') : output) })
  assert.ok(labelled(/^find: extra\.ts/).length > 0)
  assert.ok(labelled(/^sicko:.*@seeds/).some((c) => c.prompt.includes('- extra.ts')))
})

test('what the check wrote before a redesign its skeptic refuses is not left in the tree', async (t) => {
  const { r, args } = setUp(t, { checkCmd: 'echo written > b.ts; echo out > out.txt' })
  const again = [{ file: 'a.ts', severity: 'high' }]
  const { result } = await runWorkflow('mergeReady', args, agents(r, [again, again, again], {
    design: { verdict: 'redesign', reason: 'Shared.', design: 'Better.', replaces: [], revalidate: '', cons: [], files: ['a.ts'] },
    extra: (label) => (label.startsWith('redesign skeptic') ? { cons: ['Slower.'] } : undefined),
  }))
  assert.deepEqual([result.stopReason, r.git('status', '--porcelain')], ['redesign-suggested', ''])
})

test('a check failure the review introduced is not taken for an old one by the stages after it', async (t) => {
  const { r, args, loopStart } = setUp(t, { checkCmd: 'false' })
  const proposal = { group: 'Code simplifications', files: ['b.ts'], description: 'Simplify it.' }
  let proposed = false
  const { labelled } = await runWorkflow('mergeReady', args, agents(r, [[{ file: 'a.ts', severity: 'low' }]], {
    extra: (label) => {
      if (/^find:\S/.test(label)) { const first = !proposed; proposed = true; return { findings: first ? [proposal] : [] } }
      if (label.startsWith('judge:')) return { verdicts: [{ index: 0, approved: true, reason: '' }] }
      if (label.startsWith('apply:')) { r.write('b.ts', 'let simpler = 1\n'); return { applied: [proposal], failed: [] } }
      if (label === 'fix:simplify') return null
      if (label === 'commit simplify') { r.commit('simplify'); return { discarded: [], problem: '' } }
    },
  }))
  assert.ok(labelled(/^fix:simplify/)[0].prompt.includes(`A failure ${loopStart} already has`))
})

test('a tree whose dirty file the relay leaves out is not taken for clean', async (t) => {
  const { r, args } = setUp(t)
  r.write('mine.ts', 'let mine = 1\n')
  const { result } = await runWorkflow('mergeReady', args, agents(r, [[]]), { direct: false, relayed: (label, output) => (label.startsWith('read tree') ? output.replace(/^\?\? .*\n/m, '') : output) })
  assert.equal(result.stopReason, 'prepare-failed')
})

test('simplify does not run when where it starts from cannot be read', async (t) => {
  const { r, args } = setUp(t)
  const { result } = await runWorkflow('mergeReady', args, agents(r, [[{ file: 'a.ts', severity: 'low' }]]), { direct: false, relayed: (label, output) => (label.startsWith('read HEAD') ? '' : output) })
  assert.deepEqual([result.stopReason, result.simplify.skipped, result.failedStages[0]], ['converged', 'prepare-failed', 'HEAD could not be read before simplify'])
})

test('a line with no newline at its end counts in a redesign', async (t) => {
  const { r, args } = setUp(t, { checkCmd: 'true' })
  const again = [{ file: 'a.ts', severity: 'high' }]
  const { result } = await runWorkflow('mergeReady', args, agents(r, [again, again, again], {
    design: { verdict: 'redesign', reason: 'Shared.', design: 'Better.', replaces: [], revalidate: '', cons: [], files: ['a.ts', 'new.ts'] },
    fixText: (n) => `let v = ${n}\nlet w = 1\n`,
    extra: (label) => {
      if (label.startsWith('redesign skeptic')) return { cons: [] }
      if (label.startsWith('redesign a.ts')) { r.write('a.ts', 'redesigned\n'); r.write('new.ts', 'let moved = 1'); return { done: true, reason: '' } }
    },
  }))
  const { auto } = result.designReviews[0]
  assert.equal(auto.applied, false)
  assert.match(auto.why, /it adds 0 net line/)
})

test('a file a commit hook adds to a redesign gets a finder', async (t) => {
  const { r, args } = setUp(t, { checkCmd: 'true' })
  r.write('.git/hooks/pre-commit', '#!/bin/sh\n! grep -q redesigned a.ts || { echo "let side = 1" > side.ts; git add side.ts; }\n')
  chmodSync(join(r.root, '.git/hooks/pre-commit'), 0o755)
  const again = [{ file: 'a.ts', severity: 'high' }]
  const { result, labelled } = await runWorkflow('mergeReady', args, agents(r, [again, again, again], {
    design: { verdict: 'redesign', reason: 'Shared.', design: 'Better.', replaces: [], revalidate: '', cons: [], files: ['a.ts'] },
    fixText: (n) => `let v = ${n}\nlet w = 1\nlet x = 1\n`,
    extra: (label) => {
      if (label.startsWith('redesign skeptic')) return { cons: [] }
      if (label.startsWith('redesign a.ts')) { r.write('a.ts', 'redesigned\n'); return { done: true, reason: '' } }
      if (label.startsWith('commit redesign')) { r.commit('redesign'); return {} }
    },
  }))
  assert.deepEqual(result.designReviews[0].auto.files, ['a.ts', 'side.ts'])
  assert.ok(labelled(/^find: side\.ts/).length > 0)
})

test('a comment scan relayed without one of its rows sends every candidate to Comment Sicko', async (t) => {
  const { r, args } = setUp(t)
  for (const f of ['a.ts', 'b.ts']) r.write(f, 'let v = 2 // why\n')
  args.loopStart = r.commit('comments')
  const { labelled } = await runWorkflow('mergeReady', args, agents(r, [[]]), { direct: false, relayed: (label, output) => (label.startsWith('scan opening.') ? output.replace(/^1 \d+\n/m, '') : output) })
  const { prompt } = labelled(/^sicko/)[0]
  assert.ok(['a.ts', 'b.ts', 'c.ts'].every((f) => prompt.includes(f)))
})

test('a folder the scout names does not bring back the files set aside', async (t) => {
  const { r, args } = setUp(t)
  for (const f of ['d/x.ts', 'd/y.ts']) r.write(f, 'let v = 1\n')
  args.loopStart = r.commit('folder')
  let round = 0
  const { labelled } = await runWorkflow('mergeReady', args, agents(r, [], {
    design: { verdict: 'local', reason: '', design: '', replaces: [], revalidate: '', cons: [], files: [] },
    extra: (label) => {
      if (/^scout @\d/.test(label)) { round++; return { dimensions: [{ key: 'folder', title: 'D', focus: 'D', files: ['d/'], production: true }] } }
      if (label === 'find: folder') return { findings: round > 3 ? [] : [{ title: 'T', file: 'd/x.ts', line: 1, severity: 'high', description: 'D.', evidence: 'E', suggestedFix: 'F' }] }
    },
  }))
  const scopes = labelled(/^find: folder/).map((c) => [/^- d\/$/m, /^- d\/x\.ts$/m, /^- d\/y\.ts$/m].map((p) => p.test(c.prompt)))
  assert.deepEqual(scopes.slice(0, 3), [[true, false, false], [true, false, false], [false, true, false]])
})

test('a stage that failed after the loop converged is listed in failedStages', async (t) => {
  for (const [dead, expected] of [[/^debt review$/, /debt reviewer died/], [/^commit simplify$/, /could not be read/], [/^scout @closing$/, /scout of the closing review died/], [/^nobody$/, null]]) {
    const { r, args } = setUp(t)
    const { result } = await runWorkflow('mergeReady', args, agents(r, [[]], {
      debt: { refactors: [{ file: 'b.ts', symbol: 'v', description: 'Twice.' }], decisions: [] },
      extra: (label) => {
        if (dead.test(label)) return null
        if (label.startsWith('judge:seeds')) return { verdicts: [{ index: 0, approved: true, reason: '' }] }
        if (label.startsWith('apply:seeds')) { r.write('b.ts', 'let once = 1\n'); return { applied: [{ index: 0, description: 'Merged.', files: ['b.ts'], kind: 'reshape', where: '' }], failed: [] } }
        if (label === 'commit simplify') { r.commit('simplify'); return { discarded: [], problem: '' } }
      },
    }))
    assert.equal(result.stopReason, 'converged')
    assert.equal(result.failedStages.length, expected ? 1 : 0, String(dead))
    if (expected) assert.match(result.failedStages[0], expected)
  }
})

test('a closing finding an agent died on is listed in failedStages', async (t) => {
  const { r, args } = setUp(t)
  let closing = false
  const { result } = await runWorkflow('mergeReady', args, agents(r, [[]], {
    debt: { refactors: [{ file: 'b.ts', symbol: 'v', description: 'Twice.' }], decisions: [] },
    extra: (label) => {
      if (label.startsWith('judge:seeds')) return { verdicts: [{ index: 0, approved: true, reason: '' }] }
      if (label.startsWith('apply:seeds')) { r.write('b.ts', 'let once = 1\n'); return { applied: [{ index: 0, description: 'Merged.', files: ['b.ts'], kind: 'reshape', where: '' }], failed: [] } }
      if (label === 'commit simplify') { r.commit('simplify'); return { discarded: [], problem: '' } }
      if (label === 'scout @closing') closing = true
      if (closing && label === 'find: b.ts') return { findings: [{ title: 'T', file: 'b.ts', line: 1, severity: 'high', description: 'D.', evidence: 'E', suggestedFix: 'F' }] }
      if (label.startsWith('technical')) return null
    },
  }))
  assert.equal(result.stopReason, 'converged')
  assert.equal(result.failedStages.length, 1)
  assert.match(result.failedStages[0], /closing review died/)
})

test('a triage verdict that names no kind counts as a production change', async (t) => {
  const { r, args } = setUp(t)
  const { result } = await runWorkflow('mergeReady', args, agents(r, [[{ file: 'a.ts', severity: 'medium' }], []], {
    extra: (label, prompt) => (label.startsWith('triage') ? { verdicts: [...prompt.matchAll(/Finding #(\d+)/g)].map((m) => ({ id: Number(m[1]), kinds: [], reason: '' })) } : undefined),
  }))
  assert.ok(result.rounds.length > 1)
})

test('what simplify failed at without dying is listed in failedStages too', async (t) => {
  const { r, args } = setUp(t, { checkCmd: '! grep -rq simpler .' })
  const abandoned = await runWorkflow('mergeReady', args, agents(r, [[]], { extra: (label) => (label.startsWith('find:') && !label.startsWith('find: ') ? null : undefined) }))
  assert.deepEqual(abandoned.result.failedStages, ['simplify ended on all-batches-abandoned'])
  const proposal = { group: 'Code simplifications', files: ['a.ts'], description: 'Simplify it.' }
  let proposed = false
  const unverified = await runWorkflow('mergeReady', args, agents(r, [[]], {
    extra: (label) => {
      if (/^find:\S/.test(label)) { const first = !proposed; proposed = true; return { findings: first ? [proposal] : [] } }
      if (label.startsWith('judge:')) return { verdicts: [{ index: 0, approved: true, reason: '' }] }
      if (label.startsWith('apply:')) { r.write('a.ts', 'let simpler = 1\n'); return { applied: [proposal], failed: [] } }
      if (label === 'fix:simplify') return null
      if (label === 'commit simplify') { r.commit('simplify'); return { discarded: [], problem: '' } }
    },
  }))
  assert.deepEqual(unverified.result.failedStages, ['nothing verified simplify (fixup-died)'])
})

test('simplify keeps its own default exclusions under merge-ready', async (t) => {
  const { r, args } = setUp(t)
  r.write('README.MD', 'text\n')
  r.commit('docs')
  const { labelled } = await runWorkflow('mergeReady', args, agents(r, [[]]))
  assert.ok(labelled(/^find:\S/).every((c) => !c.prompt.includes('README.MD')))
})

for (const [name, cut] of [['a part', (lines) => lines.filter((_, i) => i !== 2)], ['its end', (lines) => lines.slice(0, 3)]]) {
  test(`a file list relayed without ${name} is refused`, async (t) => {
    const { r, args } = setUp(t)
    for (let i = 0; i < 400; i++) r.write(`many/file-${i}.ts`, 'let v = 1\n')
    r.commit('more')
    const { result } = await runWorkflow('mergeReady', args, () => { throw new Error('no agent expected') }, {
      direct: false,
      relayed: (label, output) => (label.startsWith('list files.') ? cut(output.split('\n')).join('\n') + (name === 'its end' ? '\n::exit:: 0\n' : '') : output),
    })
    assert.equal(result.stopReason, 'prepare-failed')
  })
}

test('a file only moved keeps its comments and gets no finder, one moved and edited is reviewed', async (t) => {
  const { r, args } = setUp(t)
  const text = (name) => Array.from({ length: 20 }, (_, i) => `let ${name}${i} = ${i} // why\n`).join('')
  for (const name of ['moved', 'edited']) r.write(`old/${name}.ts`, text(name))
  args.base = r.commit('before')
  r.git('mv', 'old', 'new')
  r.write('new/edited.ts', text('edited').split('\n').reverse().join('\n').trimStart() + '\n')
  args.loopStart = r.commit('move')
  assert.match(r.git('diff', '-M', '--raw', args.base), /R100\told\/edited\.ts/)
  const { result, calls } = await runWorkflow('mergeReady', args, agents(r, [[]]))
  assert.equal(result.stopReason, 'converged')
  const listed = calls.flatMap((c) => c.prompt.match(/^- \S+\.ts$/gm) || [])
  assert.deepEqual([...new Set(listed)], ['- new/edited.ts'])
})

test('a diff git cannot make fails the launch instead of emptying the scope', async (t) => {
  const none = () => { throw new Error('no agent expected') }
  const { r, args } = setUp(t)
  r.git('config', 'diff.orderFile', '/nowhere')
  assert.equal((await runWorkflow('mergeReady', args, none)).result.stopReason, 'prepare-failed')
  const unknown = setUp(t, { base: 'a'.repeat(40) })
  assert.equal((await runWorkflow('mergeReady', unknown.args, none)).result.stopReason, 'prepare-failed')
})

test('a comment in a file whose diff the attributes turn off reaches Comment Sicko', async (t) => {
  const { r, args } = setUp(t)
  r.write('.gitattributes', '*.ts -diff\n')
  r.write('a.ts', 'let v = 2 // why\n')
  args.loopStart = r.commit('comment')
  const { labelled } = await runWorkflow('mergeReady', args, agents(r, [[]]))
  assert.deepEqual(labelled(/^sicko/).map((c) => c.label), ['sicko:a.ts@opening'])
})

test('a file a hook adds to a comment-only pass holds the run', async (t) => {
  const { r, args } = setUp(t)
  r.write('.git/hooks/pre-commit', '#!/bin/sh\n! git diff --cached --name-only | grep -qx b.ts || { echo "let side = 1" > side.ts; git add side.ts; }\n')
  let stripped = false
  const { result } = await runWorkflow('mergeReady', args, agents(r, [[{ file: 'b.ts', severity: 'low' }]], {
    fixText: () => 'let fixed = 1 // why\n',
    extra: (label) => {
      if (label === 'sicko:b.ts@seeds') {
        chmodSync(join(r.root, '.git/hooks/pre-commit'), 0o755)
        stripped = true
        r.write('b.ts', 'let fixed = 1\n')
        return { touchedFiles: ['b.ts'], deletions: 1, mustKills: [], skips: [] }
      }
      if (label.startsWith('audit')) return { verdict: 'accept', failure: '', restored: [], deletedKeeps: 0, mustKills: [], constraints: [] }
      if (label === 'commit@seeds') { r.commit('strip'); return { discarded: [], problem: '' } }
    },
  }))
  assert.ok(stripped)
  assert.deepEqual(result.failedStages, ['the seeds comment pass committed more than deleted comments, unreviewed: side.ts'])
})

test('a redesign keeps the tracked file its check regenerates, for the next round to read', async (t) => {
  const { r, args } = setUp(t, { checkCmd: '! grep -q redesigned a.ts || echo "let generated = 1" > b.ts' })
  const again = [{ file: 'a.ts', severity: 'high' }]
  const { result } = await runWorkflow('mergeReady', args, agents(r, [again, again, again], {
    design: { verdict: 'redesign', reason: 'Shared.', design: 'Better.', replaces: [], revalidate: '', cons: [], files: ['a.ts'] },
    fixText: (n) => `let v = ${n}\nlet w = 1\nlet x = 1\n`,
    extra: (label) => {
      if (label.startsWith('redesign skeptic')) return { cons: [] }
      if (label.startsWith('redesign a.ts')) { r.write('a.ts', 'redesigned\n'); return { done: true, reason: '' } }
      if (label.startsWith('commit redesign')) { r.commit('redesign'); return {} }
    },
  }))
  assert.deepEqual([result.designReviews[0].auto.files, r.read('b.ts')], [['a.ts', 'b.ts'], 'let generated = 1\n'])
})

test('a design reviewer that died is listed in failedStages', async (t) => {
  const { r, args } = setUp(t)
  const again = [{ file: 'a.ts', severity: 'high' }]
  const { result } = await runWorkflow('mergeReady', args, agents(r, [again, again, again], { design: null }))
  assert.deepEqual([result.stopReason, result.failedStages], ['converged', ['the design reviewer of a.ts died']])
})

test('uncommitted changes stop the launch untouched', async (t) => {
  const { r, args } = setUp(t)
  r.write('mine.js', 'work in progress\n')
  const { result: out, calls } = await runWorkflow('mergeReady', args, () => { throw new Error('no agent expected') })
  assert.equal(out.stopReason, 'prepare-failed')
  assert.match(out.stopDetail, /mine\.js/)
  assert.equal(r.read('mine.js'), 'work in progress\n')
  assert.equal(calls.length, 0)
})
