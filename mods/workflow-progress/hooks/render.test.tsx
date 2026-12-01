import { expect, test } from 'claude-code/testing'

const RUN = {
  runId: 'wf_x', name: 'demo-workflow', project: 'demo-project', mode: 'tasks', status: 'running',
  tasksDone: 30, tasksFailed: 0, tasksRunning: 6, tasksTotal: 54, agentsDone: 86, agentsStarted: 91,
  phases: [{ title: 'kern', done: 6, total: 12, running: 1, failed: 1, notStarted: 4, agentsStarted: 24, agentsDone: 23, tasks: [{ key: 'kern#3', state: 'running', step: 'review#2', models: ['Sonnet 5.5 · medium'], agents: 3, tokens: 412_000, subject: 'Task 3: Offers', description: 'Each product gets one offer per platform.' }] }], tasksNotStarted: 4, startedAt: 0, elapsedMs: 2_040_000, etaMs: 1_620_000, tokens: { input: 0, cacheWrite: 1_300_000, cacheRead: 15_000_000, output: 170_000 }, models: [{ model: 'Sonnet 5.5', effort: 'medium', agents: 60, running: 4, tokens: { input: 0, cacheWrite: 900_000, cacheRead: 0, output: 100_000 } }], updatedAt: 0,
}

test('pane and band show tasks done / total', async ($, on) => {
  let opened = 0
  on('ui.open', () => { opened++; return { value: { isPlaced: true } } })
  on('state.get', (_, e: any, next: any) =>
    e.key === 'runs' ? { value: { value: { shape: 'runs-4', value: [RUN] }, version: 1 } } : next(e),
  )
  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const pane = await $.ui.mount({
      plugin: 'workflow-progress', component: 'Pane', requestId: 'workflow-progress', surface,
      props: { title: 'Workflow-Fortschritt', isFocused: false, bodyColumns: 50, placement: 'dock', scroll: { offset: 0, bodyRows: 20 }, view: {} },
    } as any)
    const hit = surface === "terminal"
      ? await pane.find({ type: "Text", text: /30\/54 Tasks erledigt/ })
      : await pane.find({ type: "Text", text: /30 von 54 Tasks erledigt/ })
    expect(hit).toBeDefined()
    expect(await pane.find({ type: "Text", text: /34 min/ })).toBeDefined()
    expect(await pane.find({ type: "Text", text: /27 min/ })).toBeDefined()
    expect(await pane.find({ type: "Text", text: /Sonnet 5\.5/ })).toBeDefined()
    expect(await pane.find({ type: "Text", text: /1,47 M/ })).toBeDefined()
    if (surface !== "terminal") expect((await pane.findAll({ type: "Svg" })).length).toBeGreaterThan(3)
    if (surface === 'desktop') {
      expect(await pane.find({ type: 'Text', text: /kern#3/ })).toBeUndefined()
      await pane.press({ key: 'toggle:wf_x|kern' })
      expect(await pane.find({ type: 'Text', text: /kern#3/ })).toBeDefined()
      expect(await pane.find({ type: 'Text', text: /412 k/ })).toBeDefined()
      expect(await pane.find({ type: "Text", text: /Task 3: Offers/ })).toBeDefined()
      expect(await pane.find({ type: "Text", text: /Each product gets one offer/ })).toBeDefined()
      expect(await pane.find({ type: 'Text', text: /4 nicht gestartet/ })).toBeDefined()
      const strips = (await pane.findAll({ type: 'Svg' })).filter(x => String(x.props.alt).includes('abgeschlossen'))
      expect(strips.length).toBe(1)
      expect(String(strips[0]!.props.alt)).toBe('6 von 12 Tasks abgeschlossen, 24 Agents')
      expect(String(strips[0]!.props.source)).toContain('6/12 Tasks')
      expect(strips[0]!.props.width).toBe(300)
    }
    await pane.unmount()
  }
  const band = await $.ui.mount({
    plugin: 'workflow-progress', component: 'AbovePrompt', surface: 'terminal',
    props: { hasSurvey: false, isCollapsed: false, isWorking: true, maxRows: 10, bodyColumns: 100, scroll: { offset: 0, bodyRows: 10 } },
  } as any)
  expect((await band.find({ type: 'Text', text: /30\/54/ }))?.text).toContain('Tasks')
  await band.unmount()
  const rich = await $.ui.mount({
    plugin: 'workflow-progress', component: 'AbovePrompt', surface: 'desktop',
    props: { hasSurvey: false, isCollapsed: false, isWorking: true, maxRows: 10, bodyColumns: 100, scroll: { offset: 0, bodyRows: 10 } },
  } as any)
  expect(await rich.find({ type: 'Text', text: /56 % · 30\/54 abgeschlossen/ })).toBeDefined()
  expect(await rich.find({ type: 'Text', text: /≈ 27 min/ })).toBeDefined()
  expect(await rich.find({ type: 'Text', text: /Tokens|Sonnet/ })).toBeUndefined()
  await rich.press({ key: 'open:wf_x' })
  expect(opened).toBe(1)
  await rich.unmount()
})
