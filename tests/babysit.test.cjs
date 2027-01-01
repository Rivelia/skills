const { test } = require('node:test')
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { chmodSync, readFileSync } = require('node:fs')
const { join } = require('node:path')
const { repo } = require('./harness.cjs')

const COMPARISON = /```bash\n(own\(\)[\s\S]*?)\n```/.exec(readFileSync(join(__dirname, '../babysit/SKILL.md'), 'utf8'))[1]
const LINES = '1\n2\n3\n4\n5\n6\n7\n8\n9\n'

// Rebases what `change` commits on a branch onto what `target` commits, and lists
// the files whose changes the rebase altered. `resolve` settles its conflict.
function altered(t, change, target, resolve) {
  const r = repo({ 'a.ts': LINES, 'b c.ts': LINES, 'run.sh': 'echo hi\n', 'img.bin': '\0old' })
  t.after(r.remove)
  const main = r.git('branch', '--show-current')
  r.git('checkout', '-q', '-b', 'mr')
  change(r, main)
  const values = { 'old base': r.git('merge-base', main, 'HEAD'), 'old HEAD': r.git('rev-parse', 'HEAD') }
  r.git('checkout', '-q', main)
  target(r)
  r.commit('target')
  r.git('checkout', '-q', 'mr')
  if (resolve) {
    assert.throws(() => r.git('rebase', '-q', main))
    resolve(r)
    r.git('add', '-A')
    r.git('-c', 'core.editor=true', 'rebase', '--continue')
  } else {
    r.git('rebase', '-q', main)
  }
  values.base = main
  const command = COMPARISON.replace(/<(old base|old HEAD|base)>/g, (_, name) => values[name])
  return execFileSync('bash', ['-c', command], { cwd: r.root, encoding: 'utf8' }).split('\n').filter(Boolean)
}

const everyKind = (r) => {
  r.write('b c.ts', LINES.replace('5', 'mine'))
  r.write('img.bin', '\0new')
  chmodSync(join(r.root, 'run.sh'), 0o755)
}

test('a rebase that only moves the changes of the MR alters no file', (t) => {
  assert.deepEqual(altered(t, (r) => { everyKind(r); r.commit('mine') }, (r) => r.write('b c.ts', `0\n${LINES}`)), [])
})

test('a change a conflict resolution puts in another function is listed', (t) => {
  const fn = (name, sign = '+') => `function ${name}() {\n  const x = 1\n  return x ${sign} 1\n}\n`
  const source = (text) => (r) => r.write('a.ts', text)
  const files = (sign, other) => altered(t, (r, main) => {
    r.git('checkout', '-q', main)
    source(fn('a') + fn('b'))(r)
    r.commit('functions')
    r.git('checkout', '-q', '-B', 'mr')
    source(fn('a', '-') + fn('b'))(r)
    r.commit('mine')
  }, source(fn('b') + fn('a')), source(fn('b', other) + fn('a', sign)))
  assert.deepEqual([files('-', '+'), files('+', '-')], [[], ['a.ts']])
})

test('the files are named whole whatever their letters and the prefixes git is set to', (t) => {
  const change = (r) => {
    r.git('config', 'diff.noprefix', 'true')
    r.write('src/café.ts', 'mine\n')
    r.commit('mine')
  }
  const target = (r) => {
    r.git('cherry-pick', 'mr')
    r.git('revert', '--no-edit', 'HEAD')
  }
  assert.deepEqual(altered(t, change, target), ['src/café.ts'])
})

test('what a rebase drops of a merge commit is listed, text, binary and mode', (t) => {
  const change = (r, main) => {
    r.write('a.ts', LINES.replace('5', 'mine'))
    r.commit('mine')
    r.git('checkout', '-q', main)
    r.write('c.ts', 'c\n')
    r.commit('theirs')
    r.git('checkout', '-q', 'mr')
    r.git('merge', '-q', '--no-commit', main)
    everyKind(r)
    r.commit('merge')
  }
  assert.deepEqual(altered(t, change, (r) => r.write('d.ts', 'd\n')), ['b c.ts', 'img.bin', 'run.sh'])
})
