const { test } = require('node:test')
const assert = require('node:assert/strict')
const { repo, runWorkflow } = require('./harness.cjs')

const FLAG = { file: 'a.js', symbol: 'x', reason: 'surprising' }

function setUp(t, checkCmd) {
  const r = repo({ 'a.js': '// why\nlet x = 1\n', 'b.js': '// b\nlet b = 1\n' })
  t.after(r.remove)
  return { r, args: { mode: 'full', root: r.root, files: ['a.js', 'b.js'], lines: { 'a.js': 2000, 'b.js': 2000 }, context: 'A project.', checkCmd } }
}

function agents(r, { verdicts = {}, onFix = () => {}, fixup }) {
  const seen = {}
  return (label, prompt) => {
    const file = prompt.includes('- a.js') ? 'a.js' : 'b.js'
    if (label.startsWith('sicko:')) {
      r.write(file, r.read(file).replace(/^\/\/.*\n/, ''))
      return { touchedFiles: [file], deletions: 1, mustKills: file === 'a.js' ? [FLAG] : [], skips: [] }
    }
    if (label.startsWith('audit:')) {
      seen[file] = (seen[file] || 0) + 1
      const reject = (verdicts[file] || 0) >= seen[file]
      return { verdict: reject ? 'reject' : 'accept', failure: reject ? 'it edited code' : '', restored: [], deletedKeeps: 0, mustKills: file === 'a.js' && !reject ? [FLAG] : [], constraints: [] }
    }
    if (label.startsWith('fix')  && !label.startsWith('fixup')) { onFix(); return { shapeSketch: '', fixes: [{ symbol: 'x', description: 'Renamed.' }], encodings: [], unenforced: [], open: [] } }
    if (label.startsWith('fixup')) return fixup(prompt)
    if (label.startsWith('commit')) { r.commit('strip comments'); return { discarded: [], problem: '' } }
    throw new Error(`unexpected agent ${label}`)
  }
}

for (const direct of [true, false]) {
  test(`a passing check starts no fix-up and runs only after the edits (${direct ? 'own shell' : 'relayed'})`, async (t) => {
    const { r, args } = setUp(t, 'grep -q "why" a.js && exit 1; true')
    const { result, labelled } = await runWorkflow('noComments', args, agents(r, {}), { direct })
    assert.equal(labelled(/fixup|baseline/).length, 0)
    assert.equal(result.verification, 'ran')
    assert.deepEqual(result.checkFailures, [])
    assert.equal(result.deletions, 2)
    assert.equal(result.commit.committed, true)
    assert.equal(result.commit.clean, true)
    assert.deepEqual(result.commit.files, ['a.js', 'b.js'])
    assert.equal(result.head, r.git('rev-parse', 'HEAD'))
    if (direct) assert.equal(labelled(/^check/).length, 0)
  })
}

test('a failing check goes to a fix-up with its output', async (t) => {
  const { r, args } = setUp(t, 'echo "a.js: broken"; exit 1')
  const old = { file: 'old.js', message: 'was red' }
  const { result, labelled } = await runWorkflow('noComments', args, agents(r, { fixup: () => ({ fixed: [], remaining: [], preexisting: [old] }) }))
  assert.match(labelled(/^fixup/)[0].prompt, /a\.js: broken/)
  assert.deepEqual(result.preexistingFailures, [old])
  assert.deepEqual(result.checkFailures, [])
})

test('what the fix stage, the check and its fix-up edit is told apart from the stripped comments', async (t) => {
  const edits = { fix: ['a.js', 'fixed.js'], fixup: ['repaired.js'], check: ['written.js'] }
  const { r, args } = setUp(t, 'test -e repaired.js || { echo 1 > written.js; exit 1; }')
  const edit = (files) => files.forEach((f) => r.write(f, 'let y = 2\n'))
  const { result } = await runWorkflow('noComments', args, agents(r, { onFix: () => edit(edits.fix), fixup: () => { edit(edits.fixup); return { fixed: [], remaining: [], preexisting: [] } } }))
  assert.deepEqual(result.fixFiles, Object.values(edits).flat().sort())
  assert.deepEqual(result.commit.files, ['a.js', 'b.js', 'fixed.js', 'repaired.js', 'written.js'])
})

test('a batch rejected twice is reverted and reported', async (t) => {
  const { r, args } = setUp(t, undefined)
  const { result, labelled } = await runWorkflow('noComments', args, agents(r, { verdicts: { 'b.js': 2 } }))
  assert.equal(labelled(/^sicko:b/).length, 2)
  assert.match(labelled(/^sicko:b.*rerun/)[0].prompt, /it edited code/)
  assert.deepEqual(result.revertedBatches, [{ files: ['b.js'], failure: 'it edited code', reverted: true }])
  assert.equal(r.read('b.js'), '// b\nlet b = 1\n')
  assert.deepEqual(result.commit.files, ['a.js'])
})

test('a pass that changes nothing starts no commit agent', async (t) => {
  const { r, args } = setUp(t, 'false')
  const { result, labelled } = await runWorkflow('noComments', args, (label) => {
    assert.match(label, /^sicko/)
    return { touchedFiles: [], deletions: 0, mustKills: [], skips: [] }
  })
  assert.equal(labelled(/^(commit|check|audit)/).length, 0)
  assert.deepEqual([result.commit.committed, result.commit.clean, result.verification], [false, true, 'no-changes'])
  assert.equal(result.head, r.base)
})

test('a dead commit agent leaves a pass that says so', async (t) => {
  const { r, args } = setUp(t, undefined)
  const play = agents(r, {})
  const { result } = await runWorkflow('noComments', args, (label, prompt) => (label.startsWith('commit') ? null : play(label, prompt)))
  assert.deepEqual([result.commit.reason, result.commit.clean, result.commit.committed], ['the commit agent died', false, false])
})

test('a check that exits with any code is read as passed only on zero', async (t) => {
  for (const [code, passed] of [[0, true], [99, false]]) {
    const { r, args } = setUp(t, `sleep 1; exit ${code}`)
    const { labelled } = await runWorkflow('noComments', args, agents(r, { fixup: () => ({ fixed: [], remaining: [], preexisting: [{ file: 'a.js', message: '' }] }) }))
    assert.equal(labelled(/^fixup/).length, passed ? 0 : 1)
  }
})
