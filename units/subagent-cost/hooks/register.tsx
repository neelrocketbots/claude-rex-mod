import type { AgentInfo, Register } from 'claude-code'

const COMMAND = 'subagent-cost'
const EVERY = 5000

const isLive = (a: AgentInfo) => a.status === 'pending' || a.status === 'running' || a.status === 'waiting'
const usd = (a: AgentInfo) => a.cost?.usd ?? 0
const money = (n: number) => '$' + n.toFixed(2)
const short = (model?: string) => (model ?? '').replace(/^claude-/, '').replace(/-\d{8}$/, '')
const kilo = (n: number) => (n < 1000 ? String(n) : (n / 1000).toFixed(1) + 'k')

const table = (agents: readonly AgentInfo[]) => {
  if (agents.length === 0) return 'No subagents yet.'
  const rows = agents.map(a => [a.description, short(a.model), kilo(a.tokenCount ?? 0) + ' tok', money(usd(a))])
  const total = agents.reduce((sum, a) => sum + usd(a), 0)

  return [...rows.map(r => r.join(' | ')), 'Total: ' + money(total)].join('\n')
}

// Whether the budget warning was given; register() resets it when the module loads.
let warned = false
// Whether the timer runs: it starts once per module load, not at each session.start.
let ticking = false

// Status line and budget, from what the session knows of its agents.
async function refresh($: any, budget: number) {
  const total = ((await $.agent.list()) as readonly AgentInfo[]).reduce((sum, a) => sum + usd(a), 0)
  await Promise.resolve($.ui.status(total >= 0.005 ? 'subagents ' + money(total) : undefined)).catch(() => undefined)
  if (budget > 0 && !warned && total > budget) {
    warned = true
    await Promise.resolve($.ui.toast('Subagents have cost ' + money(total) + ' (budget ' + money(budget) + ')')).catch(() => undefined)
  }
}

// The unit's own work: nothing waits for it and a failure is swallowed.
function later($: any, budget: number) {
  void refresh($, budget).catch(() => undefined)
}

async function tick($: any, budget: number) {
  // Cost moves only while an agent runs.
  const live = ((await $.agent.list()) as readonly AgentInfo[]).some(isLive)
  if (live) await refresh($, budget)
}

export const register: Register = (on, options) => {
  const budget = Number(options.budget ?? 0)
  warned = false
  ticking = false

  on('session.start', async ($, e, next) => {
    // A command that fails to register must not stop the session starting.
    await $.command.register({ name: COMMAND, description: 'What this session\'s subagents have cost' }).catch(() => undefined)
    if (!ticking) {
      ticking = true
      $.clock.every(EVERY, () => void tick($, budget).catch(() => undefined))
    }

    return next(e)
  })

  on('command.run', { command: COMMAND }, async $ => ({ text: table(await $.agent.list()) }))

  on('agent.report', async ($, e, next) => {
    const report = await next(e)
    later($, budget)

    return report
  })
}
