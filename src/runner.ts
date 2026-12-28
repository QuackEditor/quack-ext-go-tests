import { commands, documents, project, QuackError, ui, views } from 'quack'
import type { CommandContext, ExecResult, Problem, ProgramTarget, ViewItem } from 'quack'

export type Job = { program: string; label: string; target?: ProgramTarget }
export type Case = {
  group: string
  name: string
  state: 'pass' | 'fail' | 'skip'
  time: string
  log: string
  problem?: Problem
  job?: Job
  fallback?: Job
}
export interface Adapter {
  title: string
  special: string
  separator: string
  output?(text: string): string
  empty?(job: Job, output: string): string
  fromFile(ctx: CommandContext, path: string, text: string, line?: number): Promise<Job | undefined>
  parse(result: ExecResult, job: Job): Promise<Case[]>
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
  let incomplete = false
  let groups: string[] = []

  const show = async (ctx: CommandContext, title: string, log: string) => {
    // Treat test output as text, even when it contains Markdown.
    const safe = log.slice(0, 48000).replace(/`/g, 'ˋ')
    await ctx.showPage({ title: title.slice(0, 95),
      markdown: '```text\n' + safe + '\n```' + (log.length > 48000 ? '\n\nOutput shortened.' : '') })
  }

  function reset() {
    summary = scope = output = ''
    cases = []
    groups = []
    incomplete = false
  }

  async function update() {
    const text = busy ? 'Running…' : summary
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
      await ui.setProblems([])
      await update()
      let failed = false
      for (const job of plan) {
        ctx.signal.throwIfAborted()
        const res = await ctx.exec(job.program, job.target)
        failed ||= res.code !== 0
        incomplete ||= res.truncated
        const parsed = await runner.parse(res, job)
        if (plan.length > 1 && !parsed.length) incomplete = true
        if (res.code && !parsed.some(c => c.state === 'fail')) {
          parsed.push({ name: 'Command failed', group: job.label, log: res.output, state: 'fail', time: '' })
        }
        cases.push(...parsed)
        output += (runner.output?.(res.output) ?? res.output) + '\n'
        if (output.length > 1 << 20) {
          output = output.slice(0, 1 << 20)
          incomplete = true
        }
        if (cases.length > 10000) {
          incomplete = true
          break
        }
      }
      cases.sort((a, b) => order[a.state] - order[b.state])
      groups = Array.from(new Set(cases.map(c => c.group)))
      const bad = cases.filter(c => c.state === 'fail').length
      const good = cases.filter(c => c.state === 'pass').length
      const skipped = cases.length - bad - good
      incomplete ||= cases.length > 990 || groups.length > 990
      summary = incomplete ? 'Incomplete results' : !cases.length
        ? (runner.empty?.(plan[0]!, output) ?? 'No results')
        : good + ' passed' + (bad ? ' · ' + bad + ' failed' : '') + (skipped ? ' · ' + skipped + ' skipped' : '')
      await ui.setProblems(cases.flatMap(c => c.problem ? [c.problem] : []).slice(0, 2000))
      await ui.notify(summary, bad || failed || incomplete ? 'warning' : 'info')
    }
    catch (e) {
      if (started) {
        reset()
        summary = e instanceof QuackError && e.code === 'Cancelled' ? 'Cancelled' : 'Run failed'
        output = String(e)
      }
      throw e
    }
    finally {
      busy = false
      if (started) await update()
    }
  }

  function result(i: number, label: string): ViewItem {
    const c = cases[i]!
    return { id: 'c' + i, label: label.slice(0, 160), note: c.time,
      icon: c.state === 'pass' ? 'check' : c.state === 'fail' ? 'close' : 'clock',
      color: c.state === 'pass' ? 'green' : c.state === 'fail' ? 'red' : 'dim',
      menu: [{ id: 'run', label: 'Run This Test' }, { id: 'details', label: 'Show Details' }] }
  }
  // Within a package or file, keep each suite together in failure-first order.
  function children(group: string): ViewItem[] {
    const suites = new Map<string, number[]>()
    cases.forEach((c, i) => {
      if (c.group !== group) return
      const end = c.name.lastIndexOf(runner.separator)
      const suite = end < 0 ? '' : c.name.slice(0, end)
      if (!suites.has(suite)) suites.set(suite, [])
      suites.get(suite)!.push(i)
    })
    const rows: ViewItem[] = []
    for (const [suite, ids] of suites) {
      const header = suite && suites.size + cases.length < 990
      if (header) rows.push({ id: 's' + ids[0], label: suite.slice(0, 160), icon: 'branch', color: 'dim' })
      for (const i of ids) {
        const name = cases[i]!.name
        rows.push(result(i, header ? name.slice(suite.length + runner.separator.length) : name))
      }
    }
    return rows.slice(0, 990)
  }
  function items(parent?: string): ViewItem[] {
    if (busy) return [{ id: 'progress', label: 'Running…', note: scope, icon: 'clock', color: 'blue' }]
    if (parent) {
      const group = groups[Number(parent.slice(1))]
      return group ? children(group) : []
    }
    const rows: ViewItem[] = [{ id: 'all', label: 'Run All Tests', icon: 'branch', color: 'blue' }]
    rows.push({ id: 'file', label: 'Run Test File', icon: 'file', color: 'blue' })
    rows.push({ id: 'cursor', label: 'Run Test at Cursor', icon: 'dot', color: 'blue' })
    if (previous.length) rows.push({ id: 'again', label: 'Run Again', icon: 'clock', color: 'blue' })
    if (cases.some(c => c.state === 'fail')) {
      rows.push({ id: 'failed', label: 'Rerun Failed Tests', icon: 'warning', color: 'yellow' })
    }
    if (summary) {
      rows.push({ id: 'output', label: summary, icon: 'info', color: 'blue' })
      rows.push({ id: 'scope', label: scope || 'Show Output', icon: 'dot', color: 'dim' })
    }
    const counts = new Map<string, number>()
    for (const c of cases) counts.set(c.group, (counts.get(c.group) ?? 0) + 1)
    for (const [i, group] of groups.entries()) {
      if (rows.length >= 998) break
      rows.push({ id: 'g' + i, label: group, note: String(counts.get(group)), expandable: groups.length > 1,
        icon: 'folder', color: 'purple' })
      if (groups.length === 1) {
        rows.push(...children(group))
      }
    }
    return rows
  }

  for (const command of ['all', 'file', 'cursor', 'again', 'failed', 'special']) {
    commands.register(command, { run: ctx => execute(ctx, command) })
  }
  commands.register('resultsView', { run: ctx => ctx.showView('results') })
  commands.register('output', {
    run: ctx => show(ctx, runner.title + ' · Output', output || 'Run tests to see output.'),
  })
  commands.register('reset', { async run(ctx) {
    await ctx.prepareRun(true)
    await ui.notify('Save preference reset')
  } })
  commands.register('clear', { async run() {
    if (busy) return ui.notify('A test run is in progress')
    reset()
    previous = []
    await ui.setProblems([])
    await update()
  } })
  views.register('results', {
    items: (_, parent) => items(parent),
    async open(ctx, id) {
      if (['again', 'all', 'file', 'cursor', 'failed'].includes(id)) return execute(ctx, id)
      const c = id.startsWith('c') ? cases[Number(id.slice(1))] : undefined
      if (c) return show(ctx, c.name, c.log || c.state + '  ' + c.time)
      if (id !== 'progress') await show(ctx, runner.title + ' · Output', output)
    },
    async action(ctx, id, action) {
      const c = cases[Number(id.slice(1))]
      if (!c) return
      if (action === 'run') return execute(ctx, 'one', c)
      await show(ctx, c.name, c.log || c.state + '  ' + c.time)
    },
  })
}
