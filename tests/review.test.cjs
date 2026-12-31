const { test } = require('node:test')
const assert = require('node:assert/strict')
const { repo, runWorkflow } = require('./harness.cjs')

const finding = (title, severity, file = 'a.js') => ({ title, file, line: 1, severity, description: `${title}.`, evidence: 'read', suggestedFix: 'fix it' })
const result = (id, outcome, commitSha = null) => ({ id, outcome, commitSha, reason: `${outcome} it`, excludedKind: null, plan: '', notes: '' })
const ids = (prompt) => [...prompt.matchAll(/Finding #(\d+)/g)].map((m) => Number(m[1]))

function reviewer({ findings, implement, materiality = {}, clusters = [], covered = false }) {
  return (label, prompt) => {
    if (label.startsWith('find:')) return { findings }
    if (label.startsWith('dedup:')) return { duplicateOf: null }
    if (label.startsWith('materiality')) return { verdict: 'confirm', ground: 'none', severity: 'low', reason: 'ok', ...materiality[ids(prompt)[0]] }
    if (label.startsWith('technical')) return { verdict: 'confirm', reason: 'ok' }
    if (label === 'root-cause clustering') return { clusters }
    if (label.startsWith('sibling')) return { covered, reason: 'ok' }
    if (label.startsWith('implement')) return implement(ids(prompt), prompt)
    throw new Error(`unexpected agent ${label}`)
  }
}

function setUp(t) {
  const r = repo({ 'a.js': '1\n', 'b.js': '1\n', 'old.js': '1\n' })
  t.after(r.remove)
  r.write('a.js', '2\n')
  const head = r.commit('author')
  let n = 0
  const fix = (file) => { r.write(file, `fixed ${++n}\n`); return r.commit(`fix ${file}`) }
  const args = { scope: 'branch', root: r.root, base: r.base, authorEnd: head, context: 'A project.', checks: 'true', dimensions: [{ key: 'all', title: 'All', focus: 'All.', files: ['a.js'] }] }
  return { r, fix, args }
}

for (const direct of [true, false]) {
  test(`low and nit findings skip the technical skeptic and share an implementer (${direct ? 'own shell' : 'relayed'})`, async (t) => {
    const { r, fix, args } = setUp(t)
    const findings = [...'ABCDEFG'].map((x) => finding(x, 'low'))
    const { result: out, labelled } = await runWorkflow('review', args, reviewer({
      findings,
      implement: (found) => ({ results: found.map((id) => result(id, id === 2 ? 'refuted' : id === 3 ? 'covered' : 'applied', id === 2 || id === 3 ? null : fix('a.js').slice(0, 9))) }),
    }), { direct })
    assert.equal(labelled(/^technical/).length, 0)
    assert.equal(labelled(/clustering/).length, 0)
    assert.deepEqual(labelled(/^implement/).map((c) => ids(c.prompt).length), [6, 1])
    assert.equal(labelled(/^implement/)[0].opts.effort, 'medium')
    const by = Object.fromEntries(out.findings.map((f) => [f.id, f]))
    assert.equal(by[1].outcome, 'fixed')
    assert.deepEqual(by[1].files, ['a.js'])
    assert.equal(by[1].commitSha.length, 40)
    assert.deepEqual([by[2].status, by[2].refutedBy, by[2].outcome], ['refuted', 'implementer', undefined])
    assert.deepEqual([by[3].outcome, by[3].coveredBy], ['covered', null])
    assert.equal(new Set(out.findings.filter((f) => f.outcome === 'fixed').map((f) => f.commitSha)).size, 5)
    assert.equal(r.git('status', '--porcelain'), '')
    if (direct) assert.equal(labelled(/^(cleanup|read HEAD)/).length, 0)
  })
}

test('a medium finding meets the technical skeptic, has its own implementer and leaves its low sibling to the shared one', async (t) => {
  const { fix, args } = setUp(t)
  const { result: out, labelled } = await runWorkflow('review', args, reviewer({
    findings: [finding('A', 'medium'), finding('B', 'low'), finding('C', 'medium'), finding('D', 'high')],
    materiality: { 1: { severity: 'medium' }, 3: { severity: 'medium' }, 4: { verdict: 'downgrade', severity: 'low' } },
    clusters: [{ leadId: 1, memberIds: [1, 2, 3], rootCause: 'x' }],
    covered: true,
    implement: (found, prompt) => ({ results: prompt.includes('should also close') ? [result(1, 'applied', fix('a.js'))] : found.map((id) => result(id, id === 2 ? 'covered' : 'applied', id === 2 ? null : fix('b.js'))) }),
  }))
  assert.deepEqual(labelled(/^technical/).map((c) => c.label), ['technical #1', 'technical #3'])
  assert.deepEqual(labelled(/^implement/).map((c) => c.label), ['implement #1', 'implement #4 #2'])
  assert.deepEqual(labelled(/^implement/).map((c) => c.opts.effort), ['high', 'medium'])
  assert.deepEqual(labelled(/^sibling/).map((c) => c.label), ['sibling #3 vs fix #1'])
  const by = Object.fromEntries(out.findings.map((f) => [f.id, f]))
  assert.deepEqual([by[2].outcome, by[2].coveredBy, by[3].coveredBy, by[4].outcome], ['covered', 1, 1, 'fixed'])
})

test('an implementer that dies keeps its commits, has its hunks discarded and its other findings retried alone', async (t) => {
  const { r, fix, args } = setUp(t)
  let died = false
  const { result: out, labelled } = await runWorkflow('review', args, reviewer({
    findings: [finding('A', 'low'), finding('B', 'low', 'b.js')],
    implement: (found) => {
      if (!died) {
        died = true
        fix('a.js')
        r.write('b.js', 'half done\n')
        r.write('stray file.js', 'stray\n')
        return null
      }
      assert.equal(r.read('b.js'), '1\n')
      return { results: found.map((id) => result(id, 'applied', fix('b.js'))) }
    },
  }))
  assert.deepEqual(labelled(/^implement/).map((c) => c.label), ['implement #1 #2', 'implement #2'])
  const by = Object.fromEntries(out.findings.map((f) => [f.id, f]))
  assert.equal(by[1].outcome, 'fixed')
  assert.match(by[1].notes, /died after committing/)
  assert.deepEqual(by[2].files, ['b.js'])
  assert.equal(r.git('status', '--porcelain'), '')
  assert.deepEqual(out.possiblyDirty, [])
})

test('a fix that was never committed is discarded and reported as reverted', async (t) => {
  const { r, args } = setUp(t)
  const { result: out } = await runWorkflow('review', args, reviewer({
    findings: [finding('A', 'low')],
    implement: () => { r.write('a.js', 'uncommitted\n'); return { results: [result(1, 'applied')] } },
  }))
  assert.equal(out.findings[0].outcome, 'reverted')
  assert.match(out.findings[0].reason, /committed nothing/)
  assert.equal(r.read('a.js'), '2\n')
})

test('a commit its implementer does not report as a fix is reported as one', async (t) => {
  const { fix, args } = setUp(t)
  const { result: out } = await runWorkflow('review', args, reviewer({
    findings: [finding('A', 'low')],
    implement: () => { fix('a.js'); return { results: [result(1, 'covered')] } },
  }))
  assert.equal(out.findings[0].outcome, 'fixed')
  assert.match(out.findings[0].notes, /answered covered/)
})

test('one commit that closes two findings is credited to both', async (t) => {
  const { fix, args } = setUp(t)
  const { result: out } = await runWorkflow('review', args, reviewer({
    findings: [finding('A', 'low'), finding('B', 'low')],
    implement: () => { const sha = fix('a.js'); return { results: [result(1, 'applied', sha), result(2, 'applied', sha)] } },
  }))
  assert.deepEqual(out.findings.map((f) => f.outcome), ['fixed', 'fixed'])
})

test('a second commit goes to the fix it belongs to, not to a finding answered without one', async (t) => {
  const { fix, args } = setUp(t)
  const { result: out } = await runWorkflow('review', args, reviewer({
    findings: [finding('A', 'low'), finding('B', 'low')],
    implement: () => { fix('a.js'); return { results: [{ ...result(1, 'not_applied'), excludedKind: 'schema', plan: 'by hand' }, result(2, 'applied', fix('a.js'))] } },
  }))
  const by = Object.fromEntries(out.findings.map((f) => [f.id, f]))
  assert.deepEqual([by[1].outcome, by[1].plan, by[2].outcome], ['not_fixed', 'by hand', 'fixed'])
  assert.match(by[2].notes, /did not report \w+ as a fix/)
})
