import { project } from 'quack'
import type { CommandContext, Problem } from 'quack'
import { duration, endsAt, expand, lineSpan, mask, register } from './runner'
import type { Case, Job, Progress } from './runner'

function single(path: string, name: string, file?: string): Job {
  return { program: 'one', label: name, file, target: { path, names: name.split('/') } }
}

// Keep the entire package in the build. Passing only the _test.go file
// would omit the code under test and helpers from neighboring files.
export async function fromFile(ctx: CommandContext, file: string, text: string,
  line?: number): Promise<Job | undefined>
{
  if (!file.endsWith('_test.go')) throw new Error('Open a Go _test.go file')
  const path = file.slice(0, file.lastIndexOf('/') + 1).replace(/\/$/, '') || '.'
  const code = mask(text)
  const declarations = Array.from(
    code.matchAll(/^\s*func\s+((?:Test|Fuzz)(?:[^\sa-z(][^\s(]*)?|Example[^\s(]*)\s*\([^)]*\)\s*\{/gm),
  )
    .filter(m => m[1] !== 'TestMain')
  if (!declarations.length) throw new Error('No tests found in ' + file)
  const job = { program: 'file', label: file, target: { path, names: declarations.map(m => m[1]!) } }
  if (line === undefined) return job
  const [start, end] = lineSpan(text, line)
  const current = declarations.find(m => {
    const brace = m.index! + m[0].length - 1
    return m.index! + m[0].indexOf('func') <= end && endsAt(code, brace, '{', '}') >= start
  })
  if (!current) return expand(ctx, 'The cursor is outside a test', job)
  let name = current[1]!
  const body = current.index! + current[0].length
  const seen = new Set<string>()
  let parentEnd = code.length
  for (const match of code.slice(body, endsAt(code, body - 1, '{', '}')).matchAll(/\.Run\s*\(/g)) {
    const open = body + match.index! + match[0].length - 1
    const literal = /^\s*"([^"\\]+)"\s*,/.exec(text.slice(open + 1))?.[1]?.replace(/\s/g, '_')
    const duplicate = literal && seen.has(literal)
    if (literal) seen.add(literal)
    if (open > end || endsAt(code, open, '(', ')') < start) continue
    if (open >= parentEnd) return expand(ctx, 'Several subtests share this line', single(path, current[1]!, file))
    parentEnd = endsAt(code, open, '(', ')')
    if (!literal || duplicate || literal.includes('/')) {
      return expand(ctx, 'Cannot isolate this subtest', single(path, name, file))
    }
    name += '/' + literal
  }
  return single(path, name, file)
}

function diagnostic(log: string, dir?: string): Problem | undefined {
  for (const line of log.split('\n')) {
    const m = /^\s*(.+?\.go):(\d+):(?:(\d+):)?\s*(.+)/.exec(line)
    if (!m) continue
    let path = m[1]!
    if (dir && dir !== '.' && !/[\\/]/.test(path)) path = dir + '/' + path
    return { path, message: m[4]!,
      position: { line: Math.max(0, Number(m[2]) - 1), character: Math.max(0, Number(m[3] || 1) - 1) } }
  }
}

type Event = { Action: string; Package?: string; ImportPath?: string; Test?: string; Elapsed?: number; Output?: string }
async function parser(job: Job, progress: Progress) {
  const tests = new Map<string, Case>()
  const parents = new Set<string>()
  const logs = new Map<string, string>()
  const packages = new Set<string>()
  let module = ''
  try {
    module = /^\s*module\s+"?([^"\s]+)/m.exec(await project.readFile('go.mod'))?.[1] ?? ''
  }
  catch { /* A file-scoped run can still use its explicit package directory. */ }
  const directory = (pkg: string) =>
    job.target?.path ?? (pkg === module
      ? '.'
      : module && pkg.startsWith(module + '/')
      ? pkg.slice(module.length + 1)
      : undefined)
  // The output channel keeps the live log. Bound the text retained for details.
  let remaining = 4 << 20
  let limited = false
  function keep(log: string, text: string) {
    const part = text.slice(0, Math.min(remaining, 65536 - log.length))
    remaining -= part.length
    return log + part
  }
  async function push(text: string) {
    const transcript: string[] = []
    let count = 0
    for (const line of text.split('\n')) {
      if (++count % 600 === 0) await new Promise<void>(resolve => setTimeout(resolve, 0))
      if (!line.startsWith('{')) {
        if (line) transcript.push(line + '\n')
        continue
      }
      let e: Event
      try {
        e = JSON.parse(line) as Event
      }
      catch {
        transcript.push(line + '\n')
        continue
      }
      if (e.Output) transcript.push(e.Output)
      const group = e.Package || e.ImportPath?.split(' ')[0] || ''
      if (!group) continue
      if (e.Action === 'run' || e.Action === 'start') progress.running(e.Test || group)
      if (!e.Test) {
        if (!logs.has(group) && logs.size >= 10000) { limited = true; continue }
        logs.set(group, keep(logs.get(group) ?? '', e.Output ?? ''))
        if (e.Action === 'fail' || e.Action === 'build-fail') packages.add(group)
        continue
      }
      const key = group + '\n' + e.Test
      if (!tests.has(key) && tests.size >= 10000) { limited = true; continue }
      if (e.Test.includes('/')) parents.add(key.slice(0, key.lastIndexOf('/')))
      const item: Case = tests.get(key) ?? { group, name: e.Test, state: 'skip', time: '', log: '' }
      if (e.Output) item.log = keep(item.log, e.Output)
      if (e.Action === 'pass' || e.Action === 'skip' || e.Action === 'fail') {
        item.state = e.Action
        if (e.Elapsed !== undefined) item.time = duration(Math.round(e.Elapsed * 1000))
        const path = directory(group)
        if (path) item.job = single(path, e.Test)
        if (e.Action === 'fail') item.problem = diagnostic(item.log, path)
        if (!parents.has(key) || item.problem) progress.finished(item)
      }
      tests.set(key, item)
    }
    return transcript.join('')
  }
  function finish(output: string) {
    const list: Case[] = []
    for (const [key, c] of tests) {
      // Go may pass the parent even if a selected child has been renamed.
      if (job.program === 'one' && c.state === 'pass' && job.label.startsWith(c.name + '/')) continue
      if (parents.has(key) && !c.problem) continue
      if (c.state === 'fail') packages.delete(c.group)
      c.file = job.program === 'file' ? job.label : job.file
      if (c.job) c.job.file = c.file
      list.push(c)
    }
    for (const group of packages) {
      const log = logs.get(group) || output
      list.push({ group, name: 'Package failed', state: 'fail', time: '', log,
        problem: diagnostic(log, directory(group)) })
    }
    return { list, limited }
  }
  return { push, finish }
}

// Go reports packages, not filenames. Match declarations by package directory
// and top-level name in one bounded disk scan. Keep unknown tests in the package.
async function locate(ctx: CommandContext, cases: Case[]) {
  const files = new Map<string, string>()
  try {
    const hits = await ctx.searchText('^func[ \\t]+(Test|Fuzz|Example)', { regex: true })
    for (const { path, excerpt } of hits.items) {
      if (!path.endsWith('_test.go')) continue
      const name = /^func\s+([^\s(]+)/.exec(excerpt)?.[1]
      if (!name) continue
      const key = path.slice(0, path.lastIndexOf('/') + 1) + name
      files.set(key, files.has(key) ? '' : path)
    }
  }
  catch {
    ctx.signal.throwIfAborted()
    return
  }
  for (const c of cases) {
    const dir = c.job?.target?.path
    if (!dir) continue
    const key = (dir === '.' ? '' : dir + '/') + c.name.split('/')[0]
    c.file = files.get(key) || undefined
    if (c.job) c.job.file = c.file
  }
}

function details(c: Case): string {
  // Keep Go's run markers and absolute paths in Log. The view already
  // labels the selected test and links the first diagnostic.
  return c.log.split('\n').filter(line => !/^(?:=== (?:RUN|PAUSE|CONT|NAME)|\s*--- (?:PASS|FAIL|SKIP):)/.test(line))
    .map(line => c.problem && line.includes(c.problem.path + ':') ? line.replace(/^\s*.+?\.go:\d+:(?:\d+:)?\s*/, '') : line)
    .join('\n')
}

export function activate(): void {
  register({ title: 'Go', locate, details, separator: '/',
    special: 'All Tests with Race Detector', fromFile, parser })
}
