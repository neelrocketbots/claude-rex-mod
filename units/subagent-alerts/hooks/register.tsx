import type { AgentInfo, Register } from 'claude-code'

const SOUNDS = ['Glass', 'Ping', 'Basso']

const isLive = (a: AgentInfo) => a.status === 'pending' || a.status === 'running' || a.status === 'waiting'

// The agents of the current batch: those seen since none was live. Reset when the module loads.
let batch = new Set<string>()

type Report = { agentId: string; status: string }

async function alert($: any, e: Report, toast: boolean, notify: string, sound: string) {
  const agents = (await $.agent.list()) as readonly AgentInfo[]
  const ok = e.status === 'completed'
  const description = agents.find(a => a.id === e.agentId)?.description || e.agentId
  const text = ok ? '✓ ' + description : '✗ ' + description + ' (' + e.status + ')'

  // The batch ends when the reporting agent is the last live one; it counts when it held several.
  const others = agents.filter(a => a.id !== e.agentId && isLive(a))
  batch.add(e.agentId)
  for (const a of others) batch.add(a.id)
  const finished = others.length === 0 && batch.size > 1
  if (others.length === 0) batch = new Set()

  if (toast) await Promise.resolve($.ui.toast(text)).catch(() => undefined)
  // `off` raises nothing. The last of a batch says so in place of its own notification.
  const message =
    notify === 'off' ? undefined : finished ? 'All subagents finished' : notify === 'all' || (notify === 'failed' && !ok) ? text : undefined
  if (message) await $.ui.notify(message).catch(() => undefined)
  // The sound goes with a notification.
  if (message && SOUNDS.includes(sound)) {
    await $.process.run(['/usr/bin/afplay', '/System/Library/Sounds/' + sound + '.aiff']).catch(() => undefined)
  }
}

// The unit's own work: nothing waits for it and a failure is swallowed.
function later($: any, e: Report, toast: boolean, notify: string, sound: string) {
  void alert($, e, toast, notify, sound).catch(() => undefined)
}

export const register: Register = (on, options) => {
  batch = new Set()
  const toast = options.toast !== false
  const notify = String(options.notify ?? 'failed')
  const sound = String(options.sound ?? 'off')

  // Every agent that starts joins the batch, so a batch of several is known when its last one reports.
  on('agent.spawn', async ($, e, next) => {
    const started = await next(e)
    if (started && 'agentId' in started && started.agentId) batch.add(started.agentId)

    return started
  })

  on('agent.report', async ($, e, next) => {
    const report = await next(e)
    later($, e, toast, notify, sound)

    return report
  })
}
