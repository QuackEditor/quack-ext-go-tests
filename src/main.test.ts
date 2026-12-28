import { assert, editor, items, openItem, run, runAction, test } from 'quack/test'

const file = 'cart/price_test.go'
const source = `package cart
// func TestIgnored() {}
func TestCart(t *testing.T) {
  t.Run("price (zero)", func(t *testing.T) { t.Error("wrong") })
}
func TestTax(t *testing.T) {}
`
const target = { path: 'cart', names: ['TestCart', 'price_(zero)'] }
const fileTarget = { path: 'cart', names: ['TestCart', 'TestTax'] }
const event = (Action: string, Test: string, Output?: string) =>
  JSON.stringify({ Package: 'shop/cart', Action, Test, Output, Elapsed: 0.035 }) + '\n'
const name = target.names.join('/')
const pass = event('pass', name) + event('pass', 'TestCart')
const fail = event('pass', 'TestTax') + event('output', name, '    price_test.go:4: wrong')
  + event('fail', name) + event('fail', 'TestCart') + event('fail', '')

for (const kind of ['tab', 'file'] as const) {
  test('Run Test File uses the clicked ' + kind, async () => {
    if (kind === 'tab') editor.setDocument('other.txt', 'unrelated')
    editor.setFile(file, source)
    editor.setProgram('file', { output: pass })
    await run('file', { kind, path: file })
    assert.equal(editor.targets, [fileTarget])
  })
}

test('a renamed subtest cannot pass from a parent-only event', async () => {
  open(3)
  editor.setProgram('one', { output: event('pass', 'TestCart') })
  await run('cursor')
  assert.ok(editor.status?.text.includes('No results'))
})

test('a computed subtest offers its parent', async () => {
  open(3, source.replace('"price (zero)"', 'row.name'))
  editor.answer('Run TestCart')
  editor.setProgram('one', { output: pass })
  await run('cursor')
  assert.equal(editor.targets, [{ path: 'cart', names: ['TestCart'] }])
})

function open(line: number, text = source) {
  const pos = { line, character: 2 }
  editor.setDocument(file, text, { selection: { start: pos, end: pos } })
  editor.setFile(file, text)
  editor.setFile('go.mod', 'module shop\n')
}

test('cursor isolates the nested literal and Run Again repeats its target', async () => {
  open(3)
  editor.setProgram('one', { output: pass })
  await run('cursor')
  await run('again')
  assert.equal(editor.executed, ['one', 'one'])
  assert.equal(editor.targets, [target, target])
  assert.equal(editor.view, 'results')
  assert.ok(editor.status?.text.includes('1 passed'))
})

test('file runs only this file, uncertain cursor needs separate consent', async () => {
  open(0)
  editor.setProgram('file', { output: pass })
  editor.answer('Cancel')
  await run('cursor')
  assert.equal(editor.executed, [])
  editor.answer('Run ' + file)
  await run('cursor')
  await run('file')
  assert.equal(editor.targets, [fileTarget, fileTarget])
})

test('failure is first, opens details and clears after a successful retry', async () => {
  open(3)
  editor.setProgram('all', { code: 1, output: fail })
  await run('all')
  const rows = await items('results')
  const row = rows.find(v => v.id === 'c0')!
  assert.equal(row.color, 'red')
  assert.ok(rows.some(v => v.id === 'failed'))
  assert.equal(editor.problems[0]?.path, file)
  assert.equal(editor.problems[0]?.position.line, 3)
  await openItem('results', row.id)
  assert.ok(editor.pages[0]?.markdown.includes('wrong'))
  await runAction('results', row.id, 'details')
  await run('output')
  assert.ok(editor.pages[2]?.markdown.includes('wrong'))
  editor.setProgram('one', { output: pass })
  await run('failed')
  assert.equal(editor.targets[1], target)
  assert.equal(editor.problems, [])
  await runAction('results', 'c0', 'run')
  assert.equal(editor.targets[2], target)
  await run('resultsView')
  await run('clear')
  await run('reset')
  assert.equal(editor.status, null)
  assert.ok(!(await items('results')).some(v => v.id === 'again'))
})

test('truncation and empty runs cannot be mistaken for success', async () => {
  editor.setProgram('special', { truncated: true, output: pass })
  await run('special')
  assert.ok(editor.status?.text.includes('Incomplete'))
  editor.answer('Cancel')
  await run('failed')
  assert.equal(editor.executed, ['special'])
  editor.setProgram('special', { output: '' })
  await run('special')
  assert.ok(editor.status?.text.includes('No results'))
})

test('command failure without test names requires consent for the whole suite', async () => {
  editor.setProgram('all', { code: 2, output: 'could not compile' })
  await openItem('results', 'all')
  editor.answer('Cancel')
  await run('failed')
  assert.equal(editor.executed, ['all'])
  assert.ok(editor.status?.text.includes('1 failed'))
})
