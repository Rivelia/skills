const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { SCRIPTS, repo, shell } = require('./harness.cjs')

const source = readFileSync(SCRIPTS.simplify, 'utf8')
const block = source.slice(source.indexOf('const COMMENT_SYNTAX'), source.indexOf('\nasync function runCheck'))

function scanner(root) {
  const sh = async (cmd) => ({ code: 0, out: shell(`cd '${root}'\n${cmd}`).replace(/\n$/, '') })
  const parallel = (thunks) => Promise.all(thunks.map((f) => f()))
  const shellQuote = (s) => `'${s.replace(/'/g, `'\\''`)}'`
  return Function('sh', 'parallel', 'shellQuote', `${block}\nreturn scanComments`)(sh, parallel, shellQuote)
}

const CASES = {
  'ts imports, private names, URLs and strings hold no comment': ['a.ts', false, "import x from '#lib/x.js';\nclass A { #n = 1; }\nconst u = 'https://a.b/c'; i--;\nconst v = `a // b`;\nconst g = 'src/**/*.ts';\nconst r = /https?:\\/\\//;\n"],
  'a line comment after a string': ['a.ts', true, "const a = \"it's\"; // don't\n"],
  'a comment after a URL': ['a.ts', true, "const a = 'https://x'; // see\n"],
  'a label before a comment': ['a.ts', true, 'default:// fall through\n'],
  'a block comment without stars': ['a.ts', true, '/*\nplain\n*/\n'],
  'a suppression': ['a.ts', true, '// eslint-disable-next-line\n'],
  'svelte blocks and colours hold no comment': ['a.svelte', false, "{#if a}<p style=\"color: #fff\">Don't -- x</p>{/if}\n<style>p { --gap: 1px; }</style>\n"],
  'a markup comment next to apostrophes': ['a.svelte', true, "<p>Don't</p><!-- it's -->\n"],
  'a python comment': ['a.py', true, 'x = 1  # why\n'],
  'a docstring': ['a.py', true, 'def f():\n    """Doc."""\n'],
  'a python hash inside a string': ['a.py', false, 'x = "#1"\n'],
  'an sql comment': ['a.sql', true, 'select 1 -- why\n'],
  'an sql string': ['a.sql', false, "select '--'\n"],
  'a lisp comment': ['a.clj', true, '; why\n(f)\n'],
  'a c statement in an unknown language': ['a.xyz', false, 'f();\n'],
}

for (const [name, [file, expected, text]] of Object.entries(CASES)) {
  test(`comment scan: ${name}`, async (t) => {
    const r = repo({ [file]: text })
    t.after(r.remove)
    assert.deepEqual(await scanner(r.root)([file], null, 'scan', 'x'), expected ? { [file]: text.split('\n').length - 1 } : {})
  })
}

test('comment scan: only comments on changed lines count, a line inside an older block comment included', async (t) => {
  const r = repo({ 'old.ts': '// old\nlet a = 1\n', 'block.ts': '/*\none\n*/\nlet a = 1\n', "[id]/it's.ts": 'let a = 1\n' })
  t.after(r.remove)
  r.write('old.ts', '// old\nlet a = 2\n')
  r.write('block.ts', '/*\none\ntwo\n*/\nlet a = 1\n')
  r.write("[id]/it's.ts", 'let a = 1 // new\n')
  r.write('new.ts', 'let b = 1\n\n// c\n')
  r.commit('change')
  assert.deepEqual(await scanner(r.root)(['old.ts', 'block.ts', "[id]/it's.ts", 'new.ts', 'gone.ts'], r.base, 'scan', 'x'), { 'block.ts': 5, "[id]/it's.ts": 1, 'new.ts': 3 })
})
