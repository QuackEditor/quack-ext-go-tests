import { assert, buttons, editor, items, openItem, run, runAction, test } from 'quack/test'
import { duration } from './runner'

test('durations use compact units and carry rounded seconds into minutes', () => {
  assert.equal(duration(35), '35ms')
  assert.equal(duration(1000), '1s')
  assert.equal(duration(11320), '11.3s')
  assert.equal(duration(59949), '59.9s')
  assert.equal(duration(59950), '1m')
  assert.equal(duration(72000), '1m 12s')
  assert.equal(duration(113547), '1m 54s')
  assert.equal(duration(119999), '2m')
})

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

async function leaves(parent?: string): Promise<import('quack').ViewItem[]> {
  const rows = await items('results', parent)
  const list = rows.filter(r => !r.expandable)
  for (const r of rows) if (r.expandable) list.push(...await leaves(r.id))
  return list
}

test('failure is first, opens details and clears after a successful retry', async () => {
  open(3)
  editor.setProgram('all', { code: 1, output: fail })
  await run('all')
  const rows = await leaves()
  const report = editor.output(editor.shownOutput!)
  assert.ok(report.includes('1 failed') && report.includes('wrong') && report.includes(':4'))
  const tools = await buttons('results')
  assert.ok(tools.some(t => t.command === 'failed' && !t.disabled))
  assert.ok(tools.some(t => t.command === 'file' && t.icon === 'file-play'))
  const row = rows.find(v => v.color === 'red' && v.menu?.length)!
  assert.equal(row.color, 'red')
  assert.ok((await items('results')).some(v => v.expandable && v.expanded))
  assert.equal(editor.problems[0]?.path, file)
  assert.equal(editor.problems[0]?.position.line, 3)
  await openItem('results', row.id)
  assert.equal(editor.opened, [{ path: file, position: { symbol: 'TestCart' } }])
  await runAction('results', row.id, 'details')
  assert.ok(editor.output(editor.shownOutput!).includes('wrong'))
  await run('output')
  assert.equal(editor.shownOutput, 'Log')
  assert.ok(editor.output('Log').includes('wrong'))
  assert.equal(editor.pages, [])
  editor.setProgram('one', { output: pass })
  await run('failed')
  assert.equal(editor.targets[1], target)
  assert.equal(editor.problems, [])
  assert.equal((await leaves()).find(r => r.menu?.length)?.id, row.id)
  const retry = (await leaves()).find(v => v.menu?.length)!
  await runAction('results', retry.id, 'run')
  assert.equal(editor.targets[2], target)
  await run('resultsView')
  await run('clear')
  await run('reset')
  assert.equal(editor.status, null)
  assert.equal(editor.output('Log'), '')
  assert.ok((await buttons('results')).some(v => v.command === 'again' && v.disabled))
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
  await run('all')
  editor.answer('Cancel')
  await run('failed')
  assert.equal(editor.executed, ['all'])
  assert.ok(editor.status?.text.includes('1 failed'))
})

test('files and suites expand independently', async () => {
  open(3)
  editor.setFile('cart/fee_test.go', 'func TestFee(t *testing.T) {}')
  editor.setProgram('all', { output: pass + event('pass', 'TestFee') })
  await run('all')
  const pkg = (await items('results')).find(v => v.expandable)!
  const files = await items('results', pkg.id)
  assert.equal(files.map(v => v.label), ['price_test.go', 'fee_test.go'])
  const suite = (await items('results', files[0]!.id))[0]!
  assert.ok(suite.expandable && suite.openOnClick)
  assert.ok(!pkg.openOnClick && !files[0]!.openOnClick)
  await openItem('results', suite.id)
  const fee = (await items('results', files[1]!.id))[0]!
  await openItem('results', fee.id)
  assert.equal(editor.opened, [
    { path: file, position: { symbol: 'TestCart' } },
    { path: 'cart/fee_test.go', position: { symbol: 'TestFee' } },
  ])
  const children = await items('results', suite.id)
  assert.equal(children.length, 1)
  assert.equal(children[0]?.color, 'green')
  assert.equal((await items('results', files[1]!.id)).length, 1)
})

test('All Tests retains failures and subtests across streamed batches', async () => {
  open(3)
  const log = event('output', 'TestTax', 'x'.repeat(1024) + '\n')
  editor.setProgram('all', { code: 1, output:
    event('run', name) + event('output', name, '    price_test.go:4: wrong\n')
    + log.repeat(1050) + event('pass', 'TestTax') + event('fail', name)
    + event('fail', 'TestCart') + event('fail', '') })
  await run('all')
  assert.ok(editor.status?.text.includes('1 failed · 1 passed'))
  assert.equal(editor.problems[0]?.path, file)
  assert.equal(editor.problems[0]?.position.line, 3)
})

test('individual test durations use the same units as the summary', async () => {
  open(3)
  editor.setProgram('all', { output: JSON.stringify({ Package: 'shop/cart', Action: 'pass', Test: 'TestSlow', Elapsed: 72 }) + '\n' })
  await run('all')
  const rows = await leaves()
  assert.ok(rows.some(row => row.note === '1m 12s'))
})

test('group icons summarize descendants before expansion', async () => {
  open(3)
  editor.setFile('cart/fee_test.go', 'func TestFee(t *testing.T) {}')
  editor.setProgram('all', { output: pass + event('skip', 'TestFee') })
  await run('all')
  const pkg = (await items('results')).find(v => v.expandable)!
  assert.equal([pkg.icon, pkg.color, pkg.note], ['folder', 'green', '1 passed · 1 skipped'])
  const files = await items('results', pkg.id)
  assert.equal(files.map(v => [v.icon, v.color, v.note, !!v.expanded]), [
    ['file', 'green', '1 passed', false],
    ['file', 'dim', '1 skipped', false],
  ])
  const suite = (await items('results', files[0]!.id))[0]!
  assert.equal([suite.icon, suite.color, suite.note], ['branch', 'green', '1 passed'])
})

test('failures override passes and incomplete results never turn green', async () => {
  open(3)
  editor.setProgram('all', { code: 1, output: fail })
  await run('all')
  const pkg = (await items('results')).find(v => v.expandable)!
  assert.equal([pkg.color, pkg.note], ['red', '1 failed'])
  editor.setProgram('all', { truncated: true, output: pass })
  await run('all')
  const partial = (await items('results')).find(v => v.expandable)!
  assert.equal([partial.color, partial.note], ['yellow', 'Incomplete'])
})

test('file runs open the exact test in the selected file', async () => {
  open(0)
  editor.setProgram('file', { output: event('pass', 'TestTax') })
  await run('file')
  const row = (await leaves()).find(v => v.label === 'TestTax')!
  await openItem('results', row.id)
  assert.equal(editor.opened, [{ path: file, position: { symbol: 'TestTax' } }])
})

test('unlocated tests still show details', async () => {
  editor.setProgram('all', { output: event('pass', 'TestUnknown') })
  await run('all')
  const row = (await leaves()).find(v => v.label === 'TestUnknown')!
  await openItem('results', row.id)
  assert.equal(editor.opened, [])
  assert.ok(editor.output(editor.shownOutput!).includes('TestUnknown'))
})
