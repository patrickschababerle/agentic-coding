// Pure logic: turns a workflow run's journal (+ script phases + args) into a
// progress snapshot. No `$` here, so it is easy to test.
import type { ModelView, PhaseView, RunView, TaskView, Tokens } from '../types'

type AgentRec = {
  agentId: string
  label: string | null
  phase: string | null
  done: boolean
  result: unknown
  order: number
}

export type MetaLabels = Record<string, { label: string | null; phase: string | null }>

/** Phase titles from the script's `export const meta = { phases: [...] }`. */
export function phasesFromScript(script: string | null): string[] {
  if (!script) return []
  const meta = script.match(/export\s+const\s+meta\s*=\s*\{([\s\S]*?)\n\}/)
  const body = meta?.[1] ?? script.slice(0, 4000)
  const list = body.match(/phases\s*:\s*\[([\s\S]*?)\]/)
  if (!list) return []
  const titles: string[] = []
  const re = /title\s*:\s*(['"`])((?:\\.|(?!\1).)*)\1/g
  let m: RegExpExecArray | null
  while ((m = re.exec(list[1] ?? ''))) titles.push(m[2] ?? '')
  return titles
}

/** Task key of an agent label: the part before the first ':' (`auth#6:impl:sonnet` → `auth#6`). */
export function taskKey(label: string | null): string | null {
  if (!label) return null
  const i = label.indexOf(':')
  return i > 0 ? label.slice(0, i) : null
}

/** A verdict a result carries (`pass`, `ok`, `passed`, `approved`), or undefined. */
function verdict(result: unknown): boolean | undefined {
  if (!result || typeof result !== 'object') return undefined
  const r = result as Record<string, unknown>
  for (const k of ['pass', 'passed', 'ok', 'approved']) {
    if (typeof r[k] === 'boolean') return r[k] as boolean
  }
  return undefined
}

/** The phase title an args item names (first string in it equal to a phase). */
function phaseOfItem(item: unknown, phases: string[]): string | null {
  const values: unknown[] = Array.isArray(item)
    ? item
    : item && typeof item === 'object'
      ? Object.values(item as object)
      : [item]
  for (const v of values) {
    if (typeof v === 'string' && phases.includes(v)) return v
  }
  return null
}

/**
 * Journal rows → agents, keyed by the journal's stable `key` (what the script
 * asked), so a resumed run's rerun replaces the attempt that was cut off.
 */
export function parseJournal(text: string, metaLabels: MetaLabels = {}): AgentRec[] {
  const byKey = new Map<string, AgentRec>()
  const keyOfAgent = new Map<string, string>()
  let order = 0
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let row: any
    try {
      row = JSON.parse(line)
    } catch {
      continue // a line cut or still being written
    }
    if (!row || typeof row.agentId !== 'string') continue
    const key: string = typeof row.key === 'string' ? row.key : row.agentId
    if (row.type === 'started') {
      keyOfAgent.set(row.agentId, key)
      byKey.set(key, {
        agentId: row.agentId,
        label: typeof row.label === 'string' ? row.label : null,
        phase: typeof row.phase === 'string' ? row.phase : null,
        done: false,
        result: undefined,
        order: order++,
      })
    } else if (row.type === 'result') {
      const k = keyOfAgent.get(row.agentId) ?? key
      const a = byKey.get(k)
      if (a) {
        a.done = true
        a.result = row.result
      } else {
        // replayed from cache on resume: label/phase from the agent's meta.json
        const meta = metaLabels[row.agentId]
        byKey.set(k, {
          agentId: row.agentId,
          label: meta?.label ?? null,
          phase: meta?.phase ?? null,
          done: true,
          result: row.result,
          order: order++,
        })
      }
    }
  }
  return [...byKey.values()]
}

/** Agent ids of result rows with no started row: their labels come from meta.json. */
export function unlabelledAgents(text: string): string[] {
  const started = new Set<string>()
  const out: string[] = []
  for (const line of text.split('\n')) {
    if (!line.includes('"agentId"')) continue
    try {
      const row = JSON.parse(line)
      if (row?.type === 'started') started.add(row.agentId)
      else if (row?.type === 'result' && !started.has(row.agentId)) out.push(row.agentId)
    } catch {
      /* skip */
    }
  }
  return out
}

export type ComputeInput = {
  runId: string
  name: string
  project: string
  journal: string
  script: string | null
  args: unknown
  status: RunView['status']
  now: number
  metaLabels?: MetaLabels
  startedAt?: number | null
  endedAt?: number | null
  agentStats?: Record<string, AgentStats>
  taskInfo?: Record<string, TaskInfo | null>
}

/** Laufzeit und Restzeit-Schätzung: Durchsatz bisher (Parallelität inklusive) × offene Tasks. */
export function timing(
  input: { startedAt?: number | null; endedAt?: number | null; now: number; status: RunView["status"] },
  done: number,
  open: number,
  isTaskMode: boolean,
): { startedAt: number | null; elapsedMs: number | null; etaMs: number | null } {
  const startedAt = input.startedAt ?? null
  if (startedAt === null) return { startedAt, elapsedMs: null, etaMs: null }
  const end = input.status === "running" ? input.now : input.endedAt ?? input.now
  const elapsedMs = Math.max(0, end - startedAt)
  const canEstimate = input.status === "running" && isTaskMode && done >= 1 && elapsedMs >= 60_000 && open > 0
  return { startedAt, elapsedMs, etaMs: canEstimate ? (elapsedMs / done) * open : null }
}

/** Task view of a group of agents (one task, or one agent in agents mode). */
function taskView(key: string, agents: AgentRec[], state: TaskView['state'], stats: Record<string, AgentStats>): TaskView {
  const sorted = [...agents].sort((a, b) => a.order - b.order)
  const last = sorted[sorted.length - 1]
  const lbl = last?.label ?? ''
  const step = lbl.startsWith(key + ':') ? lbl.slice(key.length + 1) : lbl === key ? '' : lbl
  const models: string[] = []
  let tokens = 0
  for (const a of sorted) {
    const s = stats[a.agentId]
    if (!s) continue
    tokens += s.tokens.input + s.tokens.cacheWrite + s.tokens.output
    if (!s.model) continue
    const m = `${modelName(s.model)}${s.effort ? ` · ${s.effort}` : ''}`
    if (models[models.length - 1] !== m) models.push(m)
  }
  return { key, state, step, models, agents: agents.length, tokens }
}

const withInfo = (v: TaskView, info: Record<string, TaskInfo | null> | undefined): TaskView => {
  const i = info?.[v.key]
  return i ? { ...v, subject: i.subject, description: i.description } : v
}

export function computeRun(input: ComputeInput): RunView {
  const list = parseJournal(input.journal, input.metaLabels)
  const phaseTitles = phasesFromScript(input.script)
  const isOver = input.status !== 'running'
  const usage = () =>
    summarizeModels(input.agentStats ?? {}, new Set(isOver ? [] : list.filter(a => !a.done).map(a => a.agentId)))

  const agentsDone = list.filter(a => a.done).length
  const labelled = list.filter(a => a.label !== null)
  const keyed = labelled.filter(a => taskKey(a.label) !== null)
  const argItems = Array.isArray(input.args) ? input.args : null

  // Tasks mode: work items passed as args, agents labelled `<task>:<step>`.
  const isTaskMode =
    argItems !== null && argItems.length > 0 && labelled.length > 0 && keyed.length / labelled.length >= 0.8

  // Phase order: script's meta first, then any phase only the journal names.
  const phaseOrder = [...phaseTitles]
  for (const a of list) if (a.phase && !phaseOrder.includes(a.phase)) phaseOrder.push(a.phase)

  if (!isTaskMode) {
    const runningOf = (of: AgentRec[]) => (isOver ? 0 : of.filter(a => !a.done).length)
    const stats = input.agentStats ?? {}
    const phases: PhaseView[] = phaseOrder.map(title => {
      const of = list.filter(a => a.phase === title)
      const done = of.filter(a => a.done).length
      return {
        title,
        done,
        total: of.length,
        running: runningOf(of),
        failed: isOver ? of.length - done : 0,
        notStarted: 0,
        agentsStarted: of.length,
        agentsDone: done,
        tasks: of.map(a =>
          withInfo(taskView(a.label ?? a.agentId, [a], a.done ? 'done' : isOver ? 'failed' : 'running', stats), input.taskInfo),
        ),
      }
    })
    return {
      runId: input.runId,
      name: input.name,
      project: input.project,
      mode: 'agents',
      status: input.status,
      tasksDone: agentsDone,
      tasksFailed: isOver ? list.length - agentsDone : 0,
      tasksRunning: runningOf(list),
      tasksTotal: list.length,
      tasksNotStarted: 0,
      agentsDone,
      agentsStarted: list.length,
      phases,
      ...timing(input, agentsDone, 0, false),
      ...usage(),
      updatedAt: input.now,
    }
  }

  type TaskRec = { phase: string | null; agents: AgentRec[] }
  const tasks = new Map<string, TaskRec>()
  for (const a of list) {
    const key = taskKey(a.label)
    if (!key) continue
    const t = tasks.get(key) ?? { phase: null, agents: [] }
    t.agents.push(a)
    if (a.phase) t.phase = a.phase
    tasks.set(key, t)
  }

  type TaskState = 'done' | 'failed' | 'running'
  const stateOf = (t: TaskRec): TaskState => {
    if (t.agents.some(a => !a.done)) return isOver ? 'failed' : 'running'
    const last = [...t.agents].sort((x, y) => y.order - x.order)[0]
    // A dead agent (null result) or a failing verdict: failed until a new
    // agent of the task starts (a fix round), which makes it running again.
    if (last?.result === null || last?.result === undefined) return 'failed'
    if (verdict(last.result) === false) return 'failed'
    return 'done'
  }

  const stats = input.agentStats ?? {}
  const states: { phase: string | null; state: TaskState; view: TaskView }[] = []
  for (const [key, t] of tasks) {
    const state = stateOf(t)
    states.push({ phase: t.phase, state, view: withInfo(taskView(key, t.agents, state, stats), input.taskInfo) })
  }

  const tasksTotal = Math.max(argItems!.length, tasks.size)
  const count = (s: TaskState, phase?: string) =>
    states.filter(x => x.state === s && (phase === undefined || x.phase === phase)).length

  // Planned tasks per phase from args (an item naming a phase title), else what was seen.
  const plannedPerPhase = new Map<string, number>()
  let mapped = 0
  for (const item of argItems!) {
    const p = phaseOfItem(item, phaseOrder)
    if (p) {
      plannedPerPhase.set(p, (plannedPerPhase.get(p) ?? 0) + 1)
      mapped++
    }
  }
  const usePlanned = mapped === argItems!.length

  const phases: PhaseView[] = phaseOrder.map(title => {
    const mine = states.filter(x => x.phase === title)
    const seen = mine.length
    const total = usePlanned ? Math.max(plannedPerPhase.get(title) ?? 0, seen) : seen
    const agentsOf = list.filter(a => a.phase === title)
    const order = { running: 0, failed: 1, done: 2 }
    return {
      title,
      done: count('done', title),
      total,
      running: count('running', title),
      failed: count('failed', title),
      notStarted: Math.max(0, total - seen),
      agentsStarted: agentsOf.length,
      agentsDone: agentsOf.filter(a => a.done).length,
      tasks: mine
        .map(x => x.view)
        .sort((a, b) => order[a.state] - order[b.state] || a.key.localeCompare(b.key, 'de', { numeric: true })),
    }
  })

  return {
    runId: input.runId,
    name: input.name,
    project: input.project,
    mode: 'tasks',
    status: input.status,
    tasksDone: count('done'),
    tasksFailed: count('failed'),
    tasksRunning: count('running'),
    tasksTotal,
    tasksNotStarted: Math.max(0, tasksTotal - tasks.size),
    agentsDone,
    agentsStarted: list.length,
    phases,
    ...timing(input, count("done"), Math.max(0, tasksTotal - count("done") - count("failed")), true),
    ...usage(),
    updatedAt: input.now,
  }
}

/** `-Users-me-code-my-app` → `my-app` (best effort: last two segments). */
export function projectLabel(dirName: string, home: string): string {
  const homeKey = home.replace(/[^A-Za-z0-9]/g, '-')
  let rest = dirName.startsWith(homeKey) ? dirName.slice(homeKey.length) : dirName
  rest = rest.replace(/^-+/, '')
  const parts = rest.split('-').filter(Boolean)
  return parts.slice(-2).join('-') || dirName
}

/** A text bar: `▓▓▓▓░░░░`. */
export function bar(done: number, total: number, width = 12): string {
  if (total <= 0) return '░'.repeat(width)
  const fill = Math.max(0, Math.min(width, Math.round((done / total) * width)))
  return '▓'.repeat(fill) + '░'.repeat(width - fill)
}

/** Args of a Workflow tool_use: the array, or a JSON string of one (api-request-blob rows). */
function argsOf(input: any): { ok: boolean; args: unknown } {
  const a = input?.args
  if (a === undefined) return { ok: true, args: null }
  if (typeof a === 'string') {
    try {
      return { ok: true, args: JSON.parse(a) }
    } catch {
      return { ok: false, args: undefined }
    }
  }
  return { ok: true, args: a }
}

/** The tool_use id of the Workflow call whose result names `runId`, from transcript lines. */
export function findLaunchId(lines: string[], runId: string): string | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i] ?? ''
    if (l.includes(runId) && l.includes('"tool_result"') && l.includes('Workflow launched')) {
      const m = l.match(/"tool_use_id":"(toolu_[A-Za-z0-9_]+)"/)
      if (m) return m[1] ?? null
    }
  }
  return null
}

/** The `args` of tool_use `toolUseId` in transcript lines; prefers a real array. */
export function findArgsOfUse(lines: string[], toolUseId: string): { found: boolean; args: unknown } {
  let fallback: { found: boolean; args: unknown } = { found: false, args: undefined }
  for (const l of lines) {
    if (!l.includes(`"id":"${toolUseId}"`)) continue
    try {
      const row = JSON.parse(l)
      const content = row?.message?.content
      if (!Array.isArray(content)) continue
      const use = content.find((c: any) => c?.type === 'tool_use' && c.id === toolUseId)
      if (!use) continue
      const got = argsOf(use.input)
      if (!got.ok) continue
      if (Array.isArray(got.args)) return { found: true, args: got.args }
      fallback = { found: true, args: got.args }
    } catch {
      /* not this line */
    }
  }
  return fallback
}

/** Both steps on one text (used by tests). */
export function findArgsInTranscript(text: string, runId: string): { found: boolean; args: unknown } {
  const lines = text.split('\n')
  const id = findLaunchId(lines, runId)
  return id ? findArgsOfUse(lines, id) : { found: false, args: undefined }
}

/** 75_000 → "1 min", 4_380_000 → "1 h 13 min". */
export function fmtDuration(ms: number): string {
  const min = Math.round(ms / 60_000)
  if (min < 1) return '< 1 min'
  if (min < 60) return `${min} min`
  const h = Math.floor(min / 60)
  const m = min % 60
  return m === 0 ? `${h} h` : `${h} h ${m} min`
}

/** Uhrzeit HH:MM in der lokalen Zeit des Rechners. */
export function fmtClock(ms: number): string {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

// ------------------------------------------------------------ models & tokens

export type AgentStats = {
  model: string | null
  effort: string | null
  lastMsgId: string | null
  tokens: Tokens
}

export const noTokens = (): Tokens => ({ input: 0, cacheWrite: 0, cacheRead: 0, output: 0 })

/** Adds an agent transcript's new lines to its stats; a message's usage counts once. */
export function scanAgentLines(text: string, s: AgentStats): void {
  for (const line of text.split('\n')) {
    if (!line.includes('"type":"assistant"')) continue
    let row: any
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    if (row?.type !== 'assistant') continue
    const msg = row.message
    if (typeof msg?.model === 'string' && msg.model !== '<synthetic>') s.model = msg.model
    if (typeof row.effort === 'string') s.effort = row.effort
    const id = typeof msg?.id === 'string' ? msg.id : null
    if (id !== null && id === s.lastMsgId) continue // same message, another content block
    s.lastMsgId = id
    const u = msg?.usage
    if (!u) continue
    s.tokens.input += Number(u.input_tokens) || 0
    s.tokens.cacheWrite += Number(u.cache_creation_input_tokens) || 0
    s.tokens.cacheRead += Number(u.cache_read_input_tokens) || 0
    s.tokens.output += Number(u.output_tokens) || 0
  }
}

/** `claude-sonnet-5-5` → `Sonnet 5.5`; `claude-opus-5-5[1m]` → `Opus 5.5`. */
export function modelName(id: string): string {
  const m = id.replace(/\[.*\]$/, '').replace(/^claude-/, '').match(/^([a-z]+)-(\d+)(?:-(\d+))?/)
  if (!m) return id
  const fam = (m[1] ?? '').charAt(0).toUpperCase() + (m[1] ?? '').slice(1)
  return m[3] && m[3].length <= 2 ? `${fam} ${m[2]}.${m[3]}` : `${fam} ${m[2]}`
}

/** Groups agents by model + effort; `runningIds` are agents without a result yet. */
export function summarizeModels(
  stats: Record<string, AgentStats>,
  runningIds: Set<string>,
): { tokens: Tokens; models: ModelView[] } {
  const tokens = noTokens()
  const groups = new Map<string, ModelView>()
  for (const [agentId, s] of Object.entries(stats)) {
    tokens.input += s.tokens.input
    tokens.cacheWrite += s.tokens.cacheWrite
    tokens.cacheRead += s.tokens.cacheRead
    tokens.output += s.tokens.output
    if (!s.model) continue
    const model = modelName(s.model)
    const key = `${model}|${s.effort ?? ''}`
    const g = groups.get(key) ?? { model, effort: s.effort, agents: 0, running: 0, tokens: noTokens() }
    g.agents++
    if (runningIds.has(agentId)) g.running++
    g.tokens.input += s.tokens.input
    g.tokens.cacheWrite += s.tokens.cacheWrite
    g.tokens.cacheRead += s.tokens.cacheRead
    g.tokens.output += s.tokens.output
    groups.set(key, g)
  }
  const order = (m: string) => (/opus/i.test(m) ? 0 : /sonnet/i.test(m) ? 1 : /haiku/i.test(m) ? 2 : 3)
  const models = [...groups.values()].sort((a, b) => order(a.model) - order(b.model) || b.agents - a.agents)
  return { tokens, models }
}

/** Ids of agents the journal shows started without a result. */
export function runningAgentIds(journal: string, metaLabels: MetaLabels = {}): Set<string> {
  return new Set(parseJournal(journal, metaLabels).filter(a => !a.done).map(a => a.agentId))
}

/** 1_455_172 → "1,46 M", 171_696 → "172 k". */
export function fmtTokens(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2).replace('.', ',')} Mrd`
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e8 ? 0 : n >= 1e7 ? 1 : 2).replace('.', ',')} M`
  if (n >= 1e3) return `${Math.round(n / 1e3)} k`
  return String(n)
}

/** Tokens the models processed fresh: input + cache writes + output (cache reads apart). */
export const billedTokens = (t: Tokens) => t.input + t.cacheWrite + t.output

// ------------------------------------------------------------ subject & description

export type TaskInfo = { subject: string; description: string }

/** First agent of each task (or each agent in agents mode), by key. */
export function firstAgents(journal: string, metaLabels: MetaLabels = {}): Record<string, string> {
  const out: Record<string, string> = {}
  for (const a of [...parseJournal(journal, metaLabels)].sort((x, y) => x.order - y.order)) {
    const key = taskKey(a.label) ?? a.label ?? a.agentId
    if (!(key in out)) out[key] = a.agentId
  }
  return out
}

/** The task text a workflow agent was given, from the head of its transcript. */
export function promptFromTranscript(head: string): string | null {
  for (const line of head.split('\n')) {
    if (!line.includes('"type":"user"')) continue
    let row: any
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    const c = row?.message?.content
    const text = typeof c === 'string' ? c : Array.isArray(c) ? c.map((x: any) => x?.text ?? '').join('\n') : ''
    const marker = text.indexOf('computed task text follows:')
    if (marker >= 0) return text.slice(text.indexOf('\n', marker) + 1).replace(/^ {2}/gm, '')
    if (text && !text.startsWith('[Workflow harness')) return text
  }
  return null
}

/** First absolute path to a Markdown file named in a prompt. */
export function briefPathOf(prompt: string): string | null {
  const m = prompt.match(/(\/[^\s'"`()<>]+\.md)\b/)
  return m?.[1] ?? null
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s)
const plain = (s: string) => s.replace(/\*\*|__|`/g, '').replace(/^#+\s*/, '').trim()

/** Subject from the first heading, description from a Goal line or the first paragraph. */
export function infoFromBrief(md: string): TaskInfo | null {
  const lines = md.split('\n')
  const h = lines.find(l => /^#\s+\S/.test(l)) ?? lines.find(l => /^#{2,3}\s+\S/.test(l))
  if (!h) return null
  let subject = plain(h)
  const dash = Math.max(subject.lastIndexOf(' – '), subject.lastIndexOf(' — '))
  if (dash > 0) subject = subject.slice(dash + 3)
  const goal = lines.find(l => /^\s*(\*\*)?(Goal|Ziel)\s*:?(\*\*)?\s*:?/i.test(l))
  let description = goal ? plain(goal).replace(/^(Goal|Ziel)\s*:\s*/i, '') : ''
  if (!description) {
    const start = lines.indexOf(h) + 1
    description = plain(lines.slice(start).find(l => l.trim() && !/^[#>|`-]/.test(l.trim())) ?? '')
  }
  return { subject: clip(subject, 90), description: clip(description, 260) }
}

/** Without a brief: first line as subject, the next sentence-ish line as description. */
export function infoFromPrompt(prompt: string): TaskInfo {
  const lines = prompt.split('\n').map(l => l.trim()).filter(Boolean)
  return { subject: clip(plain(lines[0] ?? ''), 90), description: clip(plain(lines[1] ?? ''), 260) }
}

/** An args item that says it itself: `{ subject|title|name, description|desc|goal }`. */
export function infoFromArgsItem(item: unknown): TaskInfo | null {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null
  const o = item as Record<string, unknown>
  const subject = [o.subject, o.title, o.name].find(x => typeof x === 'string') as string | undefined
  if (!subject) return null
  const description = ([o.description, o.desc, o.goal].find(x => typeof x === 'string') as string | undefined) ?? ''
  return { subject: clip(subject, 90), description: clip(description, 260) }
}
