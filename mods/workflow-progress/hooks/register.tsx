import { atom, read, update } from 'claude-code'
import type { Register, Timer } from 'claude-code'

import type { PhaseView, RunView, TaskView } from '../types'
import type { IconName } from './icons'
import { C, icon, miniBar, modelColor, ring } from './icons'
import type { AgentStats, MetaLabels, TaskInfo } from './progress'
import { bar, billedTokens, briefPathOf, firstAgents, infoFromArgsItem, infoFromBrief, infoFromPrompt, promptFromTranscript, computeRun, fmtClock, fmtDuration, fmtTokens, noTokens, scanAgentLines, findArgsOfUse, findLaunchId, projectLabel, unlabelledAgents } from './progress'

const PANE = 'workflow-progress'
const runsAtom = atom({ plugin: 'workflow-progress', key: 'runs' } as const, [], { shape: 'runs-4' })
const expandedAtom = atom({ plugin: 'workflow-progress', key: 'expanded' } as const, [] as string[])

const CHUNK = 4 * 1024 * 1024
const ACTIVE_MS = 30 * 60 * 1000 // no file of the run touched this long, no result file: stale
const KEEP_DONE_MS = 5 * 60 * 1000 // finished runs stay visible this long
const SESSION_RECENT_MS = 12 * 60 * 60 * 1000
const DISCOVER_MS = 15_000
const ARGS_RETRY_MS = 10_000
const ARGS_MAX_TRIES = 30
const ARGS_MAX_CHUNKS = 8 // scan at most the last 32 MiB of a transcript for the launch
const BUSY_RESET_MS = 30_000
const TOKEN_BYTES_PER_TICK = 32 * 1024 * 1024 // agent transcripts read per tick (catch-up spreads)

type Tracked = {
  runId: string
  project: string
  runDir: string // .../<session>/subagents/workflows/<runId>
  sessionDir: string // .../<project>/<session>
  transcript: string // .../<project>/<session>.jsonl
  name: string
  script: string | null
  scriptTries: number
  args: unknown
  argsTries: number
  argsLastTry: number
  argsLastMtime: number
  journalOffset: number
  journal: string
  metaLabels: MetaLabels
  status: RunView["status"]
  finishedAt: number | null
  scriptMtime: number | null
  agentStats: Record<string, AgentStats>
  agentOffsets: Record<string, number>
  taskInfo: Record<string, TaskInfo | null>
  startedAt: number | null
  endedAt: number | null
}

/** Base64 → bytes, without relying on atob or Uint8Array.fromBase64. */
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const B64_INDEX = (() => {
  const t = new Int16Array(128).fill(-1)
  for (let i = 0; i < B64.length; i++) t[B64.charCodeAt(i)] = i
  return t
})()
function base64Bytes(s: string): Uint8Array {
  const clean = s.replace(/[^A-Za-z0-9+/]/g, '')
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4))
  let buf = 0
  let bits = 0
  let n = 0
  for (let i = 0; i < clean.length; i++) {
    buf = (buf << 6) | (B64_INDEX[clean.charCodeAt(i)] ?? 0)
    bits += 6
    if (bits >= 8) {
      bits -= 8
      out[n++] = (buf >> bits) & 0xff
    }
  }
  return out.subarray(0, n)
}

export const register: Register = on => {
  let tracked = new Map<string, Tracked>()
  let sessionScan = new Map<string, number>() // sessionDir → transcript mtime at last workflows scan
  let home = ''
  let busySince = 0
  let lastJson = ''
  let lastDiscover = 0
  let paneOpened = false
  let timer: Timer | null = null
  let tokenBudget = 0

  const join = (...p: string[]) => p.join('/').replace(/\/+/g, '/')

  on('session.end', async ($, e, next) => {
    timer?.cancel()
    timer = null
    return next(e)
  })

  on('session.start', async ($, e, next) => {
    timer?.cancel()
    tracked = new Map()
    sessionScan = new Map()
    lastJson = ''
    lastDiscover = 0
    paneOpened = false
    busySince = 0
    home = (await $.env.get('HOME')) ?? ''
    await $.command.register({
      name: 'workflow-progress',
      description: 'Workflow-Fortschritt (Tasks erledigt / gesamt) im Pane zeigen',
    })

    // fs helpers -------------------------------------------------------------
    const list = (p: string) => $.fs.list(p).catch(() => [])
    const stat = (p: string) => $.fs.stat(p).catch(() => undefined)
    const bytes = async (path: string, offset: number, length: number) => {
      const got = (await $.fs.read(path, { as: 'bytes', offset, length })) as { base64: string }
      return base64Bytes(got.base64)
    }
    const text = async (path: string, offset: number, length: number) =>
      (await $.fs.read(path, { offset, length })) as string

    /** Whole lines from `from` up to `size`, never cutting a character; `next` is where to go on. */
    const readLinesForward = async (path: string, from: number, size: number, maxBytes = Infinity) => {
      let out = ""
      let off = from
      while (off < size && off - from < maxBytes) {
        const len = Math.min(CHUNK, size - off)
        const b = await bytes(path, off, len)
        const nl = b.lastIndexOf(0x0a)
        if (nl < 0) {
          if (off + len >= size) break // last line still being written
          off += len // a single line over 4 MiB: skipped
          continue
        }
        out += await text(path, off, nl + 1)
        off += nl + 1
      }
      return { text: out, next: off }
    }

    /** Walks a transcript backwards in line-aligned chunks looking for the run's launch and its args. */
    const argsFromTranscript = async (path: string, size: number, runId: string) => {
      let end = size
      let launchId: string | null = null
      for (let i = 0; i < ARGS_MAX_CHUNKS && end > 0; i++) {
        const start = Math.max(0, end - CHUNK)
        let aligned = start
        if (start > 0) {
          const b = await bytes(path, start, end - start)
          const nl = b.indexOf(0x0a)
          if (nl < 0) {
            end = start
            continue
          }
          aligned = start + nl + 1
        }
        const lines = (await text(path, aligned, end - aligned)).split('\n')
        launchId ??= findLaunchId(lines, runId)
        if (launchId) {
          const res = findArgsOfUse(lines, launchId)
          if (res.found) return res
        }
        end = aligned
      }
      return { found: false, args: undefined }
    }

    /** Newest mtime of any file in the run's folder (journal and agent transcripts). */
    const activity = async (runDir: string) => {
      let newest = 0
      let firstAgent = Infinity
      const entries = await list(runDir)
      for (const f of entries) {
        if (f.mtimeMs > newest) newest = f.mtimeMs
        if (f.name.endsWith(".meta.json") && f.mtimeMs > 0 && f.mtimeMs < firstAgent) firstAgent = f.mtimeMs
      }
      return { newest, firstAgent: firstAgent === Infinity ? null : firstAgent, entries }
    }
    const lastActivity = async (runDir: string) => (await activity(runDir)).newest

    // discovery: workflow runs of any session with recent activity -----------
    const discover = async (now: number) => {
      const root = join(home, '.claude/projects')
      for (const proj of await list(root)) {
        if (proj.kind !== 'dir') continue
        const projDir = join(root, proj.name)
        for (const f of await list(projDir)) {
          if (f.kind !== 'file' || !f.name.endsWith('.jsonl')) continue
          if (now - f.mtimeMs > SESSION_RECENT_MS) continue
          const sid = f.name.slice(0, -'.jsonl'.length)
          const sessionDir = join(projDir, sid)
          // a launch or resume writes the transcript: rescan only when it changed
          if (sessionScan.get(sessionDir) === f.mtimeMs) continue
          sessionScan.set(sessionDir, f.mtimeMs)
          const wfDir = join(sessionDir, 'subagents/workflows')
          for (const run of await list(wfDir)) {
            if (run.kind !== 'dir' || !run.name.startsWith('wf_') || tracked.has(run.name)) continue
            const runDir = join(wfDir, run.name)
            const active = await lastActivity(runDir)
            if (active === 0) continue
            const resultFile = await stat(join(sessionDir, 'workflows', `${run.name}.json`))
            const isLive = !resultFile || active > resultFile.mtimeMs + 1000
            const isRecent = isLive ? now - active < ACTIVE_MS : now - resultFile!.mtimeMs < KEEP_DONE_MS
            if (!isRecent) continue
            tracked.set(run.name, {
              runId: run.name,
              project: projectLabel(proj.name, home),
              runDir,
              sessionDir,
              transcript: join(projDir, f.name),
              name: run.name,
              script: null,
              scriptTries: 0,
              args: undefined,
              argsTries: 0,
              argsLastTry: 0,
              argsLastMtime: -1,
              journalOffset: 0,
              journal: '',
              metaLabels: {},
              status: 'running',
              finishedAt: null,
              scriptMtime: null,
              agentStats: {},
              agentOffsets: {},
              taskInfo: {},
              startedAt: null,
              endedAt: null,
            })
          }
        }
      }
    }

    // per-run refresh ----------------------------------------------------------
    const refreshRun = async (t: Tracked, now: number) => {
      if (t.script === null && t.scriptTries < 5) {
        t.scriptTries++
        const scripts = await list(join(t.sessionDir, 'workflows/scripts'))
        const hit = scripts.find(s => s.name.endsWith(`-${t.runId}.js`))
        if (hit) {
          t.name = hit.name.slice(0, -`-${t.runId}.js`.length)
          t.scriptMtime = hit.mtimeMs || null
          t.script = await $.fs.read(join(t.sessionDir, 'workflows/scripts', hit.name)).then(
            s => s as string,
            () => null,
          )
        } else if (t.scriptTries >= 5) {
          t.script = ''
        }
      }

      if (t.args === undefined && t.argsTries < ARGS_MAX_TRIES && now - t.argsLastTry > ARGS_RETRY_MS) {
        const s = await stat(t.transcript)
        if (s && s.mtimeMs !== t.argsLastMtime) {
          t.argsLastTry = now
          const found = await argsFromTranscript(t.transcript, s.size, t.runId).catch(() => null)
          if (found) {
            t.argsTries++ // a read that worked but found nothing yet
            t.argsLastMtime = s.mtimeMs
            if (found.found) t.args = found.args ?? null
          }
        }
      }

      const journalPath = join(t.runDir, 'journal.jsonl')
      const j = await stat(journalPath)
      if (j) {
        if (j.size < t.journalOffset) {
          t.journal = ''
          t.journalOffset = 0
        }
        if (j.size > t.journalOffset) {
          const got = await readLinesForward(journalPath, t.journalOffset, j.size) // throws: retried next tick
          t.journal += got.text
          t.journalOffset = got.next
        }
      }

      for (const id of unlabelledAgents(t.journal)) {
        if (t.metaLabels[id]) continue
        const raw = await $.fs.read(join(t.runDir, `agent-${id}.meta.json`)).catch(() => null)
        let meta: any = null
        try {
          meta = raw ? JSON.parse(raw as string) : null
        } catch {
          /* leave unlabelled */
        }
        t.metaLabels[id] = {
          label: typeof meta?.description === 'string' ? meta.description : null,
          phase: typeof meta?.workflowPhase === 'string' ? meta.workflowPhase : null,
        }
      }

      // subject & description per task: args item, else the first agent's brief or prompt
      let infoLeft = 8
      for (const [key, agentId] of Object.entries(firstAgents(t.journal, t.metaLabels))) {
        if (key in t.taskInfo || infoLeft <= 0) continue
        infoLeft--
        const item = Array.isArray(t.args)
          ? t.args.find((x: any) => x && typeof x === 'object' && !Array.isArray(x) && (x.key === key || x.id === key))
          : undefined
        const fromArgs = infoFromArgsItem(item)
        if (fromArgs) {
          t.taskInfo[key] = fromArgs
          continue
        }
        const path = join(t.runDir, `agent-${agentId}.jsonl`)
        const st = await stat(path)
        if (!st || st.size === 0) continue // not written yet: next tick
        const head = await readLinesForward(path, 0, st.size, 512 * 1024)
        const prompt = promptFromTranscript(head.text)
        if (!prompt) {
          if (st.size > 512 * 1024) t.taskInfo[key] = null
          continue
        }
        let info: TaskInfo | null = null
        const brief = briefPathOf(prompt)
        if (brief) {
          const bs = await stat(brief)
          if (bs && bs.size < 256 * 1024) {
            info = infoFromBrief(((await $.fs.read(brief).catch(() => '')) as string) || '')
          }
        }
        t.taskInfo[key] = info ?? infoFromPrompt(prompt)
      }

      const act = await activity(t.runDir)
      const active = act.newest

      // models, effort and tokens from the agents' own transcripts, read incrementally
      for (const f of act.entries) {
        const m = f.name.match(/^agent-([A-Za-z0-9]+)\.jsonl$/)
        if (!m || f.kind !== "file" || tokenBudget <= 0) continue
        const id = m[1]!
        const from = t.agentOffsets[id] ?? 0
        if (f.size <= from) continue
        const got = await readLinesForward(join(t.runDir, f.name), from, f.size, tokenBudget)
        tokenBudget -= got.next - from
        t.agentOffsets[id] = got.next
        const s = (t.agentStats[id] ??= { model: null, effort: null, lastMsgId: null, tokens: noTokens() })
        scanAgentLines(got.text, s)
      }
      const starts = [t.scriptMtime, act.firstAgent].filter((x): x is number => typeof x === "number")
      if (t.endedAt === null && starts.length) t.startedAt = Math.min(...starts)
      const resPath = join(t.sessionDir, 'workflows', `${t.runId}.json`)
      const res = await stat(resPath)
      if (res && active <= res.mtimeMs + 1000) {
        if (t.finishedAt !== res.mtimeMs) {
          let status: RunView['status'] | null = null
          try {
            const parsed = JSON.parse((await $.fs.read(resPath)) as string)
            const s = String(parsed?.status ?? "completed")
            if (typeof parsed?.startTime === "number" && typeof parsed?.durationMs === "number") {
              t.startedAt = parsed.startTime
              t.endedAt = parsed.startTime + parsed.durationMs
            }
            status = s === 'completed' ? 'completed' : 'failed'
          } catch {
            status = null // half written: read again next tick
          }
          if (status) {
            t.status = status
            t.finishedAt = res.mtimeMs
          }
        }
      } else {
        // no result yet, or a resume running past an earlier result
        t.finishedAt = null
        t.endedAt = null
        t.status = now - active > ACTIVE_MS ? 'stale' : 'running'
      }
    }

    const tick = async () => {
      if (!home) return
      const startedAt = await $.clock.now()
      if (busySince && startedAt - busySince < BUSY_RESET_MS) return
      busySince = startedAt
      try {
        if (startedAt - lastDiscover > DISCOVER_MS) {
          lastDiscover = startedAt
          await discover(startedAt).catch(() => {})
        }
        const now = await $.clock.now()
        const views: RunView[] = []
        tokenBudget = TOKEN_BYTES_PER_TICK
        for (const t of [...tracked.values()]) {
          try {
            await refreshRun(t, now)
          } catch {
            /* this run retries next tick; its last data still shows */
          }
          const isGone = t.status === 'stale' || (t.finishedAt !== null && now - t.finishedAt > KEEP_DONE_MS)
          if (isGone) {
            tracked.delete(t.runId)
            continue
          }
          try {
            views.push(
              computeRun({
                runId: t.runId,
                name: t.name,
                project: t.project,
                journal: t.journal,
                script: t.script,
                args: t.args,
                status: t.status,
                now,
                metaLabels: t.metaLabels,
                startedAt: t.startedAt,
                endedAt: t.endedAt ?? t.finishedAt,
                agentStats: t.agentStats,
                taskInfo: t.taskInfo,
              }),
            )
          } catch {
            /* skip a run that cannot be computed */
          }
        }
        views.sort((a, b) => Number(a.status !== 'running') - Number(b.status !== 'running'))

        const json = JSON.stringify(
          views.map(v => ({
            ...v,
            updatedAt: 0,
            elapsedMs: v.elapsedMs === null ? null : Math.floor(v.elapsedMs / 30_000),
            etaMs: v.etaMs === null ? null : Math.round(v.etaMs / 60_000),
          })),
        )
        if (json !== lastJson) {
          await update($, runsAtom, () => views)
          lastJson = json
        }

        const live = views.filter(v => v.status === 'running')
        if (live.length === 0) {
          $.ui.status(undefined)
        } else {
          const v = live[0]!
          const more = live.length > 1 ? ` (+${live.length - 1})` : ''
          const eta = v.etaMs !== null ? ` · ≈ ${fmtDuration(v.etaMs)}` : ""
          $.ui.status(`⚙ ${v.tasksDone}/${v.tasksTotal} ${v.mode === "tasks" ? "Tasks" : "Agents"}${eta}${more}`)
          if (!paneOpened) {
            paneOpened = true
            void $.ui.open({ id: PANE, title: 'Workflow-Fortschritt' }).catch(() => {})
          }
        }
      } catch (err) {
        $.ui.log(`workflow-progress: ${String(err)}`)
      } finally {
        busySince = 0
      }
    }

    timer = $.clock.every(2000, () => {
      void tick()
    })
    void tick()

    return next(e)
  })

  on('command.run', { command: 'workflow-progress' }, async $ => {
    await $.ui.open({ id: PANE, title: 'Workflow-Fortschritt' })
    const runs = await read($, runsAtom)
    return {
      text: runs.length ? `${runs.length} Workflow-Run(s) im Pane.` : 'Kein aktiver Workflow gefunden.',
    }
  })

  // ---------------------------------------------------------------- drawing
  const unit = (v: RunView) => (v.mode === 'tasks' ? 'Tasks' : 'Agents')
  const statusWord = (v: RunView) =>
    v.status === 'completed' ? 'fertig' : v.status === 'failed' ? 'abgebrochen' : 'läuft'
  const statusColor = (v: RunView) =>
    v.status === 'completed' ? C.green : v.status === 'failed' ? C.red : C.blue
  const statusIcon = (v: RunView): IconName =>
    v.status === 'completed' ? 'check' : v.status === 'failed' ? 'fail' : 'spin'
  const pct = (v: RunView) => (v.tasksTotal > 0 ? Math.round((v.tasksDone / v.tasksTotal) * 100) : 0)
  type PhaseState = 'done' | 'running' | 'blocked' | 'partial' | 'pending'
  const phaseState = (p: PhaseView, v: RunView): PhaseState => {
    if (p.total > 0 && p.done === p.total && p.running === 0) return 'done'
    if (p.running > 0) return 'running'
    if (v.status === 'running' && (p.failed > 0 || (p.notStarted > 0 && p.done > 0))) return 'blocked'
    return p.done > 0 || p.failed > 0 ? 'partial' : 'pending'
  }
  const PHASE_COLOR: Record<PhaseState, string> = { done: C.green, running: C.blue, blocked: C.amber, partial: C.gray, pending: C.gray }
  const PHASE_ICON: Record<PhaseState, IconName> = { done: 'check', running: 'spin', blocked: 'clock', partial: 'clock', pending: 'pending' }
  const PHASE_WORD: Record<PhaseState, string> = { done: 'fertig', running: 'läuft', blocked: 'stockt', partial: 'teilweise', pending: 'offen' }
  const TASK_ICON: Record<TaskView['state'], IconName> = { done: 'check', running: 'spin', failed: 'fail' }
  const TASK_COLOR: Record<TaskView['state'], string> = { done: C.green, running: C.blue, failed: C.red }

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const table = $.ui.resolve(e)
    const { Box, Text, Progress, Button } = table
    const held = await read($, expandedAtom)
    const expanded: string[] = Array.isArray(held) ? held : []
    const toggle = (k: string) =>
      update($, expandedAtom, l0 => { const l = Array.isArray(l0) ? l0 : []; return (l.includes(k) ? l.filter(x => x !== k) : [...l, k]) })
    const Svg = e.surface !== 'terminal' && 'Svg' in table ? table.Svg : null
    const runs = await read($, runsAtom)
    const cols = e.props.bodyColumns ?? 40

    if (runs.length === 0) {
      return (
        <Box flexDirection="column" gap="sm" padding="md">
          <Box flexDirection="row" gap="sm" alignItems="center">
            {Svg && <Svg source={icon('flow', C.gray)} alt="" width={20} height={20} />}
            <Text weight="semibold">Kein laufender Workflow</Text>
          </Box>
          <Text dimColor size="footnote">
            Erscheint automatisch, sobald in irgendeiner Session ein Workflow startet.
          </Text>
        </Box>
      )
    }

    // ---------- terminal: text only
    if (!Svg) {
      const width = Math.max(10, Math.min(24, cols - 16))
      return (
        <Box flexDirection="column">
          {runs.map(v => (
            <Box flexDirection="column" marginBottom={1}>
              <Text bold>{v.name}</Text>
              <Text dimColor>
                {v.project} · {statusWord(v)}
              </Text>
              <Progress
                label={unit(v)}
                value={v.tasksDone}
                max={Math.max(1, v.tasksTotal)}
                valueText={`${v.tasksDone} / ${v.tasksTotal} ${unit(v)} erledigt`}
                color={v.status === 'failed' ? 'error' : 'success'}
              />
              <Text>
                {v.tasksDone}/{v.tasksTotal} {unit(v)} erledigt · {v.tasksRunning} in Arbeit
                {v.tasksFailed > 0 ? ` · ${v.tasksFailed} nicht bestanden` : ''}
              </Text>
              {billedTokens(v.tokens) > 0 && (
                <Text dimColor>
                  Tokens {fmtTokens(billedTokens(v.tokens))} (Output {fmtTokens(v.tokens.output)}, Cache-Reads {fmtTokens(v.tokens.cacheRead)})
                </Text>
              )}
              {v.models.map(mv => (
                <Text dimColor>
                  {"  "}{mv.model}{mv.effort ? ` · ${mv.effort}` : ""}: {mv.agents} Agents{mv.running > 0 ? ` (${mv.running} aktiv)` : ""}, {fmtTokens(billedTokens(mv.tokens))}
                </Text>
              ))}
              {v.elapsedMs !== null && (
                <Text dimColor>
                  {v.status === "running" ? "Laufzeit" : "Gesamtzeit"} {fmtDuration(v.elapsedMs)}
                  {v.etaMs !== null ? ` · ≈ ${fmtDuration(v.etaMs)} übrig · fertig ca. ${fmtClock(v.updatedAt + v.etaMs)}` : ""}
                </Text>
              )}
              {v.phases.map(p => {
                const s = phaseState(p, v)
                return (
                  <Text color={s === 'done' ? 'success' : undefined} dimColor={s === 'pending'}>
                    {s === 'done' ? '✓' : s === 'running' ? '▶' : '·'} {bar(p.done, p.total, width)} {p.done}/{p.total}{' '}
                    {p.title}
                    {p.running > 0 ? ` (${p.running} laufen)` : ''}
                  </Text>
                )
              })}
            </Box>
          ))}
        </Box>
      )
    }

    // ---------- desktop / mobile / VS Code
    const barWidth = Math.max(60, Math.min(160, cols * 3))
    const stat = (name: IconName, color: string, value: string, label: string) => (
      <Box flexDirection="row" gap="xs" alignItems="center" flexGrow={1}>
        <Svg source={icon(name, color)} alt={label} width={22} height={22} />
        <Box flexDirection="column">
          <Text weight="semibold" tabular>
            {value}
          </Text>
          <Text size="caption" dimColor>
            {label}
          </Text>
        </Box>
      </Box>
    )

    return (
      <Box flexDirection="column" gap="md" padding="sm">
        {runs.map(v => (
          <Box flexDirection="column" gap="sm" padding="md" borderStyle="round" borderDimColor>
            {/* header */}
            <Box flexDirection="row" gap="sm" alignItems="center">
              <Svg source={icon('flow', C.violet)} alt="Workflow" width={24} height={24} />
              <Box flexDirection="column" flexGrow={1}>
                <Text weight="semibold">{v.name}</Text>
                <Text size="caption" dimColor>
                  {v.project}
                </Text>
              </Box>
              <Box flexDirection="row" gap="xs" alignItems="center">
                <Svg source={icon(statusIcon(v), statusColor(v))} alt={statusWord(v)} width={18} height={18} />
                <Text size="footnote" color={v.status === 'failed' ? 'error' : v.status === 'completed' ? 'success' : undefined}>
                  {statusWord(v)}
                </Text>
              </Box>
            </Box>

            {/* ring + headline */}
            <Box flexDirection="row" gap="md" alignItems="center">
              <Svg
                source={ring(v.tasksDone, v.tasksFailed, v.tasksTotal, v.status === 'failed' ? C.red : C.green)}
                alt={`${pct(v)} Prozent`}
                width={56}
                height={56}
              />
              <Box flexDirection="column">
                <Text size="title" weight="bold" tabular>
                  {pct(v)} %
                </Text>
                <Text size="footnote" dimColor tabular>
                  {v.tasksDone} von {v.tasksTotal} {unit(v)} erledigt
                </Text>
              </Box>
            </Box>

            {/* time */}
            {v.elapsedMs !== null && (
              <Box flexDirection="row" gap="md" flexWrap="wrap">
                <Box flexDirection="row" gap="xs" alignItems="center">
                  <Svg source={icon("clock", C.gray)} alt="Laufzeit" width={18} height={18} />
                  <Text size="footnote" tabular>
                    {v.status === "running" ? "Laufzeit" : "Gesamtzeit"} {fmtDuration(v.elapsedMs)}
                  </Text>
                </Box>
                {v.etaMs !== null && (
                  <Box flexDirection="row" gap="xs" alignItems="center">
                    <Svg source={icon("hourglass", C.amber)} alt="Restzeit" width={18} height={18} />
                    <Text size="footnote" tabular>
                      ≈ {fmtDuration(v.etaMs)} übrig
                    </Text>
                  </Box>
                )}
                {v.etaMs !== null && (
                  <Box flexDirection="row" gap="xs" alignItems="center">
                    <Svg source={icon("flag", C.green)} alt="Fertig um" width={18} height={18} />
                    <Text size="footnote" tabular>
                      fertig ca. {fmtClock(v.updatedAt + v.etaMs)}
                    </Text>
                  </Box>
                )}
              </Box>
            )}
            {v.status === "running" && v.mode === "tasks" && v.etaMs === null && (
              <Text size="caption" dimColor>
                Prognose ab dem ersten erledigten Task und 1 min Laufzeit.
              </Text>
            )}

            {/* stat tiles */}
            <Box flexDirection="row" gap="sm" flexWrap="wrap">
              {stat('check', C.green, `${v.tasksDone}`, 'erledigt')}
              {stat('spin', C.blue, `${v.tasksRunning}`, 'in Arbeit')}
              {v.tasksFailed > 0 && stat('fail', C.red, `${v.tasksFailed}`, 'nicht bestanden')}
              {v.mode === 'tasks' && stat('agents', C.gray, `${v.agentsDone}/${v.agentsStarted}`, 'Agents')}
            </Box>

            {v.mode === 'agents' && (
              <Text size="caption" dimColor>
                Keine Task-Liste erkennbar (kein args-Array mit Labels „task:schritt“) – zählt Agents.
              </Text>
            )}

            {/* models & tokens */}
            {(v.models.length > 0 || billedTokens(v.tokens) > 0) && (
              <Box flexDirection="column" gap="xs">
                <Box flexDirection="row" gap="xs" alignItems="center">
                  <Svg source={icon("chip", C.gray)} alt="" width={16} height={16} />
                  <Text size="caption" weight="semibold" dimColor>
                    MODELLE & TOKENS
                  </Text>
                </Box>
                <Box flexDirection="row" gap="sm" alignItems="center">
                  <Svg source={icon("tokens", C.blue)} alt="Tokens" width={18} height={18} />
                  <Text size="footnote" tabular>
                    <Text size="footnote" weight="semibold" tabular>
                      {fmtTokens(billedTokens(v.tokens))}
                    </Text>{" "}
                    Tokens · {fmtTokens(v.tokens.output)} Output
                  </Text>
                  <Text size="caption" dimColor tabular>
                    + {fmtTokens(v.tokens.cacheRead)} Cache-Reads
                  </Text>
                </Box>
                {v.models.map(mv => (
                  <Box flexDirection="row" gap="sm" alignItems="center">
                    <Svg source={icon("chip", modelColor(mv.model))} alt={mv.model} width={18} height={18} />
                    <Box flexGrow={1} flexDirection="row" gap="xs">
                      <Text size="footnote" weight="medium">
                        {mv.model}
                      </Text>
                      {mv.effort && (
                        <Text size="footnote" dimColor>
                          · {mv.effort}
                        </Text>
                      )}
                    </Box>
                    <Text size="footnote" dimColor tabular>
                      {mv.agents} Agents{mv.running > 0 ? ` (${mv.running} aktiv)` : ""}
                    </Text>
                    <Text size="footnote" tabular>
                      {fmtTokens(billedTokens(mv.tokens))}
                    </Text>
                  </Box>
                ))}
              </Box>
            )}

            {/* phases */}
            {v.phases.length > 0 && (
              <Box flexDirection="column" gap="xs">
                <Box flexDirection="row" gap="xs" alignItems="center">
                  <Svg source={icon('layers', C.violet)} alt="" width={16} height={16} />
                  <Text size="caption" weight="semibold" dimColor>
                    PHASEN {v.phases.filter(p => phaseState(p, v) === 'done').length}/{v.phases.length}
                  </Text>
                  {v.tasksNotStarted > 0 && (
                    <Text size="caption" dimColor>
                      · {v.tasksNotStarted} nicht gestartet
                    </Text>
                  )}
                </Box>
                {v.phases.map(p => {
                  const s = phaseState(p, v)
                  const color = PHASE_COLOR[s]
                  const k = `${v.runId}|${p.title}`
                  const isOpen = expanded.includes(k)
                  return (
                    <Box flexDirection="column" gap="xs">
                      <Box flexDirection="row" gap="sm" alignItems="center">
                        <Svg source={icon(PHASE_ICON[s], color)} alt={PHASE_WORD[s]} width={18} height={18} />
                        <Box flexGrow={1} flexShrink={1}>
                          <Button key={`toggle:${k}`} plain onPress={() => toggle(k)}>
                            {`${isOpen ? '▾' : '▸'} ${p.title}`}
                          </Button>
                        </Box>
                        <Box width={11} justifyContent="flex-end" flexShrink={0}>
                          <Text size="caption" dimColor tabular>
                            {p.agentsStarted} Agents
                          </Text>
                        </Box>
                        <Box width={barWidth} flexShrink={0}>
                          <Svg source={miniBar(p.done, p.running, p.total, color, barWidth)} alt="" width={barWidth} height={8} />
                        </Box>
                        <Box width={6} justifyContent="flex-end" flexShrink={0}>
                          <Text size="footnote" tabular dimColor>
                            {p.done}/{p.total}
                          </Text>
                        </Box>
                      </Box>
                      {isOpen && (
                        <Box flexDirection="column" gap="xs" paddingLeft={4}>
                          {p.tasks.map(t => (
                            <Box flexDirection="column">
                              <Box flexDirection="row" gap="sm" alignItems="center">
                                <Svg source={icon(TASK_ICON[t.state], TASK_COLOR[t.state])} alt={t.state} width={14} height={14} />
                                <Box width={10} flexShrink={0}>
                                  <Text size="footnote" dimColor tabular>
                                    {t.key}
                                  </Text>
                                </Box>
                                <Box flexGrow={1} flexShrink={1}>
                                  <Text size="footnote" weight="semibold">
                                    {t.subject || t.key}
                                  </Text>
                                </Box>
                                <Box width={8} justifyContent="flex-end" flexShrink={0}>
                                  <Text size="caption" tabular>
                                    {t.tokens > 0 ? fmtTokens(t.tokens) : '–'}
                                  </Text>
                                </Box>
                              </Box>
                              <Box flexDirection="column" paddingLeft={4}>
                                {t.description ? (
                                  <Text size="caption" dimColor>
                                    {t.description}
                                  </Text>
                                ) : null}
                                <Text size="caption" dimColor>
                                  {[t.step, t.models.join(' → '), t.agents > 1 ? `${t.agents} Agents` : '']
                                    .filter(Boolean)
                                    .join(' · ')}
                                </Text>
                              </Box>
                            </Box>
                          ))}
                          {p.notStarted > 0 && (
                            <Box flexDirection="row" gap="sm" alignItems="center">
                              <Svg source={icon('pending', C.amber)} alt="nicht gestartet" width={14} height={14} />
                              <Text size="caption" color="warning">
                                {p.notStarted} nicht gestartet
                                {s === 'blocked' ? ' – wartet auf Vorgänger oder übersprungen' : ''}
                              </Text>
                            </Box>
                          )}
                          {p.tasks.length === 0 && p.notStarted === 0 && (
                            <Text size="caption" dimColor>
                              Noch keine Tasks.
                            </Text>
                          )}
                        </Box>
                      )}
                    </Box>
                  )
                })}
              </Box>
            )}
          </Box>
        ))}
      </Box>
    )
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const runs = await read($, runsAtom)
    if (e.props.hasSurvey || runs.length === 0) return next(e)
    const table = $.ui.resolve(e)
    const { Box, Text, Button } = table
    const openPane = () => $.ui.open({ id: PANE, title: 'Workflow-Fortschritt', focus: true })
    const Svg = e.surface !== 'terminal' && 'Svg' in table ? table.Svg : null

    if (!Svg) {
      const width = Math.max(6, Math.min(20, e.props.bodyColumns - 50))
      return (
        <Box flexDirection="column">
          {runs.map(v => {
            const donePhases = v.phases.filter(p => phaseState(p, v) === 'done').length
            return (
              <Text>
                <Text bold>⚙ {v.name}</Text> {bar(v.tasksDone, v.tasksTotal, width)} {v.tasksDone}/{v.tasksTotal} {unit(v)}
                <Text dimColor>
                  {' '}
                  · {v.tasksRunning} in Arbeit
                  {v.phases.length ? ` · Phasen ${donePhases}/${v.phases.length}` : ''}
                  {v.elapsedMs !== null ? ` · ${fmtDuration(v.elapsedMs)}` : ""}
                  {v.etaMs !== null ? ` · ≈ ${fmtDuration(v.etaMs)} übrig` : ""}
                  {billedTokens(v.tokens) > 0 ? ` · ${fmtTokens(billedTokens(v.tokens))} Tokens` : ""}
                  {v.status !== 'running' ? ` · ${statusWord(v)}` : ''}
                </Text>
              </Text>
            )
          })}
          <Button key="open-pane" plain dimColor onPress={openPane}>
            Details öffnen
          </Button>
        </Box>
      )
    }

    return (
      <Box flexDirection="column" gap="xs">
        {runs.map(v => (
          <Box flexDirection="row" gap="md" alignItems="center">
            <Box flexDirection="row" gap="xs" alignItems="center" flexShrink={1}>
              <Svg source={icon('flow', C.violet)} alt="Workflow" width={20} height={20} />
              <Text weight="semibold">{v.name}</Text>
            </Box>
            <Box flexGrow={1} />
            <Box flexDirection="row" gap="xs" alignItems="center" flexShrink={0}>
              <Svg
                source={ring(v.tasksDone, v.tasksFailed, v.tasksTotal, v.status === 'failed' ? C.red : C.green)}
                alt={`${pct(v)} Prozent`}
                width={20}
                height={20}
              />
              <Text tabular>
                <Text weight="semibold" tabular>
                  {pct(v)} %
                </Text>
                {` · ${v.tasksDone}/${v.tasksTotal} abgeschlossen`}
              </Text>
            </Box>
            {(v.etaMs !== null || (v.status !== 'running' && v.elapsedMs !== null)) && (
              <Box flexDirection="row" gap="xs" alignItems="center" flexShrink={0}>
                <Svg
                  source={icon(v.status === 'running' ? 'hourglass' : 'clock', v.status === 'running' ? C.amber : C.gray)}
                  alt={v.status === 'running' ? 'Restzeit' : 'Gesamtzeit'}
                  width={20}
                  height={20}
                />
                <Text tabular>
                  {v.status === 'running' ? `≈ ${fmtDuration(v.etaMs!)}` : `${statusWord(v)} · ${fmtDuration(v.elapsedMs!)}`}
                </Text>
              </Box>
            )}
            <Button key={`open:${v.runId}`} plain dimColor onPress={openPane}>
              Details ›
            </Button>
          </Box>
        ))}
      </Box>
    )
  })
}
