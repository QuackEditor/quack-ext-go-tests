import { commands, documents, project, QuackError, ui, views } from 'quack'
import type { CommandContext, Problem, ProgramTarget, ViewItem } from 'quack'

export function duration(ms: number): string {
  if (ms < 1000) return Math.round(ms * 100) / 100 + 'ms'
  const tenths = Math.round(ms / 100)
  if (tenths < 600) return tenths / 10 + 's'
  const seconds = Math.round(ms / 1000)
  const rest = seconds % 60
  return Math.floor(seconds / 60) + 'm' + (rest ? ' ' + rest + 's' : '')
}

export type Job = { program: string; label: string; target?: ProgramTarget; file?: string }
export type Case = {
  group: string
  file?: string
  name: string
  state: 'pass' | 'fail' | 'skip'
  time: string
  log: string
  problem?: Problem
  job?: Job
  fallback?: Job
}
export interface Progress {
  running(name: string): void
  finished(test: Case): void
}
export interface Adapter {
  title: string
  special: string
  separator: string
  locate?(ctx: CommandContext, cases: Case[]): Promise<void>
  details?(test: Case): string
  empty?(job: Job, output: string): string
  fromFile(ctx: CommandContext, path: string, text: string, line?: number): Promise<Job | undefined>
  parser(job: Job, progress: Progress): Promise<{
    push(text: string): Promise<string>
    finish(output: string): { list: Case[]; limited: boolean }
  }>
}

export async function expand(ctx: CommandContext, reason: string, job: Job): Promise<Job | undefined> {
  const ok = await ctx.pick([{ label: 'Cancel', value: false }, { label: 'Run ' + job.label, value: true }], {
    title: reason,
  })
  return ok ? job : undefined
}

// Skip comments and literals when matching nested test bodies. Preserve
// offsets so the original text still supplies each test's name.
export function mask(text: string): string {
  return text.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g,
    value => value.replace(/[^\n]/g, ' '))
}

export function endsAt(masked: string, start: number, left: string, right: string): number {
  let depth = 1
  for (let i = start + 1; i < masked.length; i++) {
    if (masked[i] === left) depth++
    if (masked[i] === right && --depth === 0) return i
  }
  return masked.length
}

export function lineSpan(text: string, line: number): [number, number] {
  let start = 0
  for (let i = 0; i < line; i++) {
    start = text.indexOf('\n', start) + 1
    if (!start) throw new Error('Save the test file before running this line')
  }
  const end = text.indexOf('\n', start)
  return [start, end < 0 ? text.length : end]
}

const order = { fail: 0, pass: 1, skip: 2 }

export function register(runner: Adapter): void {
  const all: Job = { program: 'all', label: 'All Tests' }
  const special: Job = { program: 'special', label: runner.special }
  let previous: Job[] = []
  let cases: Case[] = []
  let output = ''
  let summary = ''
  let scope = ''
  let busy = false
  let current = ''
  const recent: Case[] = []
  let incomplete = false
  const channel = runner.title + ' Tests'
  let elapsed = ''
  const tree = new Map<string, ViewItem[]>()
  const results = new Map<string, Case>()
  const suites = new Map<string, Case>()

  function line(c: Case): string {
    const status = c.state === 'pass' ? '32m✓' : c.state === 'skip' ? '33m–' : '31m×'
    return '\x1b[' + status + '\x1b[0m ' + c.name + '  \x1b[2m' + c.time + '\x1b[0m'
  }

  async function details(ctx: CommandContext, c: Case) {
    const out = ctx.output(channel)
    await out.replace(line(c).slice(0, 1000) + '\n')
    if (c.problem) {
      const { path, position } = c.problem
      const file = path.split(/[\\/]/).pop()
      await out.append(file + ':' + (position.line + 1) + '\n', { path, position })
    }
    const log = (runner.details?.(c) ?? c.log).trim() || c.problem?.message
    if (log) await out.append(log.slice(0, 60000) + (log.length > 60000 ? '\nOutput shortened.' : ''))
    await out.show()
  }

  async function writeReport(ctx: CommandContext) {
    const out = ctx.output(channel)
    const color = incomplete || !cases.length ? '33' : cases[0]?.state === 'fail' ? '31' : '32'
    const title = '\x1b[1;' + color + 'm' + summary + '\x1b[0m  \x1b[2m' + elapsed + '\x1b[0m'
      + '\n\x1b[3m' + scope + '\x1b[0m'
    const report: string[] = []
    // Lead with the actionable failure. Log has the recent transcript.
    const groups = new Map<string, { count: number; failed: number }>()
    for (const c of cases) {
      const name = c.file || c.group
      const group = groups.get(name) ?? { count: 0, failed: 0 }
      group.count++
      if (c.state === 'fail') group.failed++
      groups.set(name, group)
    }
    const first = cases[0]
    const failure = first?.state === 'fail' ? first.problem : undefined
    if (failure && first) {
      const { path, position, message } = failure
      await out.replace(title + '\n' + line(first).slice(0, 1000) + '\n')
      const file = path.split(/[\\/]/).pop()
      await out.append(file + ':' + (position.line + 1) + '\n', { path, position })
      report.push(message.slice(0, 500))
    }
    if (groups.size > 1) {
      for (const [name, group] of groups) {
        const status = group.failed ? '\x1b[31m×' : '\x1b[32m✓'
        report.push(status + '\x1b[0m ' + name + '  \x1b[2m' + group.count + (group.count === 1 ? ' test' : ' tests') + '\x1b[0m')
        if (report.length >= 200) break
      }
    }
    else if (!first?.problem) {
      for (const c of cases.slice(0, 200)) report.push(line(c))
    }
    if (report.length >= 200) report.push('More results in the sidebar.')
    if (!cases.length || cases[0]?.name === 'Command failed') report.push(output.slice(0, 8000))
    if (!failure) report.unshift(title)
    if (report.length) {
      const text = report.join('\n').slice(0, 60000)
      if (failure) await out.append(text)
      else await out.replace(text)
    }
  }

  function reset() {
    summary = scope = output = current = ''
    recent.length = 0
    cases = []
    tree.clear()
    results.clear()
    suites.clear()
    elapsed = ''
    incomplete = false
  }

  async function update() {
    const text = busy ? 'Running…' + (summary ? ' ' + summary : '') : summary
    await ui.setStatus(text ? { text: (runner.title + ' · ' + text).slice(0, 40), command: 'resultsView' } : null)
    await views.refresh('results')
  }

  async function jobs(ctx: CommandContext, action: string, disk: boolean): Promise<Job[]> {
    if (action === 'again') return previous
    if (action === 'all') return [all]
    if (action === 'special') return [special]
    if (action === 'failed') {
      const failed = cases.filter(c => c.state === 'fail')
      if (!failed.length && !incomplete) {
        await ui.notify('No failed tests to rerun')
        return []
      }
      if (incomplete || failed.some(c => !c.job)) {
        const fallback = failed.find(c => !c.job)?.fallback
        const broader = !incomplete && fallback && failed.every(c => c.group === failed[0]!.group) ? fallback : all
        const job = await expand(ctx, incomplete ? 'Results were incomplete' : 'Cannot isolate every failure', broader)
        return job ? [job] : []
      }
      return failed.map(c => c.job!)
    }
    const target = action === 'file' ? ctx.target : undefined
    const doc = target ? undefined : await documents.active()
    const path = target?.path ?? doc?.path
    if (!path) throw new Error('Open a test file first')
    const text = await project.readFile(path, { signal: ctx.signal })
    if (action === 'cursor' && disk && text !== (await documents.read(path)).text) {
      const file = await runner.fromFile(ctx, path, text)
      if (!file) return []
      const job = await expand(ctx, 'The saved file may have a different test at this line', file)
      return job ? [job] : []
    }
    const job = await runner.fromFile(ctx, path, text, action === 'cursor' ? doc?.selection.start.line : undefined)
    return job ? [job] : []
  }

  async function execute(ctx: CommandContext, action: string, row?: Case) {
    if (busy) return ui.notify('A test run is already in progress')
    if (action === 'again' && !previous.length) return ui.notify('Run a test first')
    busy = true
    let started = false
    try {
      const source = await ctx.prepareRun()
      const batch = row
        ? [row.job ?? await expand(ctx, 'Cannot isolate this test', row.fallback ?? all)]
        : await jobs(ctx, action, source === 'disk')
      if (!batch.length || !batch[0]) return
      const plan = Array.from(new Map(batch.map(job => [JSON.stringify(job), job!])).values())
      await ctx.showView('results')
      started = true
      reset()
      previous = plan
      scope = (plan.length === 1 ? plan[0]!.label : plan.length + ' failed tests')
        + (source === 'disk' ? ' · saved files' : '')
      const out = ctx.output(channel)
      await out.replace('\x1b[3mRunning ' + scope + '…\x1b[0m')
      await out.show()
      await ctx.output('Log').clear()
      await ui.setProblems([])
      await update()
      const start = Date.now()
      let failed = false
      const totals = { pass: 0, fail: 0, skip: 0 }
      const progress: Progress = {
        running(name) { current = name },
        finished(test) {
          totals[test.state]++
          if (current === test.name) current = ''
          recent.unshift(test)
          if (recent.length > 50) recent.pop()
        },
      }
      const log = ctx.output('Log')
      for (const job of plan) {
        ctx.signal.throwIfAborted()
        const parser = await runner.parser(job, progress)
        let fallback = ''
        let changed = false
        async function onLines(batch: string) {
          const text = await parser.push(batch)
          changed = true
          if (fallback.length < 8000) fallback += text.slice(0, 8000 - fallback.length)
          for (let i = 0; i < text.length;) {
            let end = Math.min(text.length, i + 60000)
            if (end < text.length && /[\uDC00-\uDFFF]/.test(text[end]!)) end--
            await log.append(text.slice(i, end))
            i = end
          }
        }
        // Keep elapsed time visible during compilation and quiet tests.
        // Finish any pending paint before replacing it with the final report.
        let timer: number | undefined
        let painting: Promise<void> | undefined
        let lastSecond = -1
        async function paint() {
          const ms = Date.now() - start
          const seconds = Math.floor(ms / 1000)
          if (!changed && seconds === lastSecond) return
          lastSecond = seconds
          const refresh = changed
          changed = false
          summary = totals.pass + ' passed · ' + totals.fail + ' failed · ' + totals.skip + ' skipped'
          const title = 'Running ' + scope + '…  ' + duration(ms)
          await out.replace([title, summary, current, ...recent.map(line)].join('\n').slice(0, 60000))
          if (refresh) await update()
        }
        function schedule() {
          timer = setTimeout(() => {
            painting = paint().catch(() => { /* Keep consuming output if the view closes. */ }).then(schedule)
          }, 250)
        }
        schedule()
        let res
        try {
          res = await ctx.exec(job.program, job.target, { onLines })
          // Older API 11 hosts return the captured text in one piece.
          if (res.output) await onLines(res.output)
        }
        finally {
          await painting
          clearTimeout(timer)
        }
        if (output.length < 8000) output += fallback.slice(0, 8000 - output.length)
        failed ||= res.code !== 0
        const { list: parsed, limited } = parser.finish(fallback)
        incomplete ||= res.truncated || limited || (plan.length > 1 && !parsed.length)
        if (res.code && !parsed.some(c => c.state === 'fail')) {
          parsed.push({ name: 'Command failed', group: job.label, log: fallback, state: 'fail', time: '' })
        }
        cases.push(...parsed)
        if (cases.length > 10000) {
          cases.length = 10000
          incomplete = true
          break
        }
      }
      cases.sort((a, b) => order[a.state] - order[b.state])
      elapsed = duration(Date.now() - start)
      if (runner.locate && cases.length && plan.some(j => !j.target)) await runner.locate(ctx, cases)
      await indexResults()
      const bad = cases.filter(c => c.state === 'fail').length
      const good = cases.filter(c => c.state === 'pass').length
      const skipped = cases.length - bad - good
      summary = incomplete ? 'Incomplete results' : !cases.length
        ? (runner.empty?.(plan[0]!, output) ?? 'No results')
        : (bad ? bad + ' failed · ' : '') + good + ' passed' + (skipped ? ' · ' + skipped + ' skipped' : '')
      await writeReport(ctx)
      await ui.setProblems(cases.flatMap(c => c.problem ? [c.problem] : []).slice(0, 2000))
      await ui.notify(summary, bad || failed || incomplete ? 'warning' : 'info')
    }
    catch (e) {
      if (started) {
        reset()
        summary = e instanceof QuackError && e.code === 'Cancelled' ? 'Cancelled' : 'Run failed'
        output = String(e)
        if (!ctx.signal.aborted) await ctx.output(channel).replace(summary + '\n' + output)
      }
      throw e
    }
    finally {
      busy = false
      if (started) await update()
    }
  }

  // Index once per run. Expanding a node returns only its immediate children.
  async function indexResults() {
    type Branch = { id: string; label: string; icon: 'folder' | 'file' | 'branch'; count: number; failures: number; skipped: number; children: Branch[]; test?: Case }
    const nodes = new Map<string, Branch>()
    const root: Branch = { id: '', label: '', icon: 'folder', count: 0, failures: 0, skipped: 0, children: [] }
    nodes.set('', root)
    let serial = 0
    function add(parent: Branch, name: string, c: Case, icon: Branch['icon'], leaf = false) {
      // Keep expansion and selection attached to the same name when failures reorder the tree.
      const key = parent.id + (leaf ? 'test' : icon) + JSON.stringify(name)
      let node = leaf ? undefined : nodes.get(key)
      if (!node) {
        const id = key.length <= 200 && !results.has(key) ? key : '#' + serial++
        node = { id, label: name, icon, count: 0, failures: 0, skipped: 0, children: [] }
        parent.children.push(node)
        if (parent.children.length > 990) incomplete = true
        if (leaf) {
          node.test = c
          results.set(id, c)
        }
        else {
          nodes.set(key, node)
          if (icon === 'branch' && c.file) suites.set(id, c)
        }
      }
      node.count++
      if (c.state === 'fail') node.failures++
      if (c.state === 'skip') node.skipped++
      return node
    }
    for (let i = 0; i < cases.length; i++) {
      if (i && i % 400 === 0) await new Promise<void>(resolve => setTimeout(resolve, 0))
      const c = cases[i]!
      let parent = add(root, c.group, c, c.file === c.group ? 'file' : 'folder')
      if (c.file && c.file !== c.group) parent = add(parent, c.file.split('/').pop()!, c, 'file')
      const parts = c.name.split(runner.separator)
      for (let depth = 0; parts.length > 1 && depth < 7; depth++) {
        parent = add(parent, parts.shift()!, c, 'branch')
      }
      add(parent, parts.join(runner.separator), c, 'branch', true)
    }
    let count = 0
    for (const parent of nodes.values()) {
      if (++count % 400 === 0) await new Promise<void>(resolve => setTimeout(resolve, 0))
      tree.set(parent.id, parent.children.slice(0, 990).map(n => {
        const c = n.test
        const base = { id: n.id, label: n.label.slice(0, 180) }
        if (!c) {
          const passed = n.count - n.failures - n.skipped
          const note = n.failures ? n.failures + ' failed' : incomplete ? 'Incomplete'
            : !passed ? n.skipped + ' skipped'
            : passed + ' passed' + (n.skipped ? ' · ' + n.skipped + ' skipped' : '')
          return { ...base, expandable: true, openOnClick: suites.has(n.id), expanded: n.failures > 0 || parent.children.length === 1,
            note, icon: n.icon, color: n.failures ? 'red' : incomplete ? 'yellow' : passed ? 'green' : 'dim' }
        }
        return { ...base, note: c.time,
          icon: c.state === 'pass' ? 'check' : c.state === 'fail' ? 'close' : 'clock',
          color: c.state === 'pass' ? 'green' : c.state === 'fail' ? 'red' : 'dim',
          menu: [{ id: 'run', label: 'Run This Test' }, { id: 'details', label: 'Show Details' }] }
      }))
    }
  }

  function items(parent?: string): ViewItem[] {
    if (busy) {
      if (parent) return []
      const rows: ViewItem[] = [{ id: 'progress', label: 'Running…', note: scope, icon: 'clock', color: 'blue' }]
      if (summary) rows.push({ id: 'counts', label: summary, icon: 'flask' })
      if (current) rows.push({ id: 'current', label: current.slice(0, 180), icon: 'clock' })
      recent.forEach((c, i) => rows.push({ id: 'recent' + i, label: c.name.slice(0, 180), note: c.time,
        icon: c.state === 'pass' ? 'check' : c.state === 'fail' ? 'close' : 'clock',
        color: c.state === 'pass' ? 'green' : c.state === 'fail' ? 'red' : 'dim' }))
      return rows
    }
    if (parent) return tree.get(parent) ?? []
    if (!summary) return [{ id: 'empty', label: 'No results yet', icon: 'info', color: 'dim' }]
    const failed = cases[0]?.state === 'fail' || summary === 'Run failed'
    return [{ id: 'summary', label: summary, note: elapsed, icon: failed ? 'close' : incomplete ? 'warning' : cases.length ? 'check' : 'info',
      color: failed ? 'red' : incomplete ? 'yellow' : cases.length ? 'green' : 'dim' }, ...(tree.get('') ?? [])]
  }

  for (const command of ['all', 'file', 'cursor', 'again', 'failed', 'special']) {
    commands.register(command, { run: ctx => execute(ctx, command) })
  }
  commands.register('resultsView', { run: ctx => ctx.showView('results') })
  commands.register('output', {
    async run(ctx) {
      const log = ctx.output('Log')
      if (!previous.length) await log.replace('Run tests to see output.')
      await log.show()
    },
  })
  commands.register('reset', { async run(ctx) {
    await ctx.prepareRun(true)
    await ui.notify('Save preference reset')
  } })
  commands.register('clear', { async run(ctx) {
    if (busy) return ui.notify('A test run is in progress')
    reset()
    previous = []
    await ctx.output(channel).clear()
    await ctx.output('Log').clear()
    await ui.setProblems([])
    await update()
  } })
  views.register('results', {
    buttons: () => [
      { command: 'all', icon: 'play', disabled: busy },
      { command: 'file', icon: 'file-play', disabled: busy },
      { command: 'cursor', icon: 'cursor', disabled: busy },
      { command: 'again', icon: 'refresh', disabled: busy || !previous.length },
      { command: 'failed', icon: 'warning', disabled: busy || (!incomplete && cases[0]?.state !== 'fail') },
      { command: 'output', icon: 'output' },
      { command: 'clear', icon: 'trash', disabled: busy || !summary },
    ],
    items: (_, parent) => items(parent),
    async open(ctx, id) {
      if (busy) return
      const c = results.get(id) ?? suites.get(id)
      if (c?.file) {
        try {
          await ctx.open(c.file, { symbol: c.name.split(runner.separator, 1)[0]! })
          return
        }
        catch (error) {
          if (!(error instanceof QuackError) || error.code !== 'NotFound') throw error
        }
      }
      if (c) return details(ctx, c)
      if (id === 'summary') {
        await writeReport(ctx)
        await ctx.output(channel).show()
      }
    },
    async action(ctx, id, action) {
      const c = results.get(id)
      if (!c || busy) return
      if (action === 'run') return execute(ctx, 'one', c)
      await details(ctx, c)
    },
  })
}
