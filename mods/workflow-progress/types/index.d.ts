export type TaskView = {
  /** Task-Schlüssel (`kern#3`) bzw. Agent-Label im Agents-Modus */
  key: string
  state: 'done' | 'failed' | 'running'
  /** letzter Schritt laut Label, z. B. `review#2` */
  step: string
  /** Modelle in Reihenfolge der Agents, z. B. `Sonnet 5.5 · medium` */
  models: string[]
  agents: number
  /** Input + Cache-Writes + Output */
  tokens: number
  subject?: string
  description?: string
}

export type PhaseView = {
  title: string
  done: number
  total: number
  running: number
  failed: number
  /** geplant, aber (noch) kein Agent gestartet: wartet oder übersprungen */
  notStarted: number
  agentsStarted: number
  agentsDone: number
  tasks: TaskView[]
}

export type Tokens = {
  input: number
  cacheWrite: number
  cacheRead: number
  output: number
}

export type ModelView = {
  /** z. B. "Sonnet 5.5" */
  model: string
  effort: string | null
  agents: number
  running: number
  tokens: Tokens
}

export type RunView = {
  runId: string
  name: string
  project: string
  /** 'tasks': args-Items als Tasks gezählt; 'agents': nur Agent-Zählung möglich */
  mode: 'tasks' | 'agents'
  status: 'running' | 'completed' | 'failed' | 'stale'
  tasksDone: number
  tasksFailed: number
  tasksRunning: number
  tasksTotal: number
  tasksNotStarted: number
  agentsDone: number
  agentsStarted: number
  phases: PhaseView[]
  /** Start der Run (ms seit Epoch), null wenn unbekannt */
  startedAt: number | null
  /** Laufzeit bis jetzt bzw. Gesamtdauer nach Ende */
  elapsedMs: number | null
  /** geschätzte Restzeit aus bisherigem Durchsatz; null wenn keine Schätzung */
  etaMs: number | null
  tokens: Tokens
  models: ModelView[]
  updatedAt: number
}

declare module 'claude-code' {
  interface PluginState {
    'workflow-progress': { runs: Shaped<RunView[]>; expanded: string[] }
  }
}
