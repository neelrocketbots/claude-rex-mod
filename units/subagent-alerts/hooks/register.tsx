import type { AgentInfo, Register } from 'claude-code'

const SOUNDS = ['Glass', 'Ping', 'Basso']

const isLive = (a: AgentInfo) => a.status === 'pending' || a.status === 'running' || a.status === 'waiting'

async function alert($: any, e: { agentId: string; status: string }, toast: boolean, notify: string, sound: string) {
  const agents = (await $.agent.list()) as readonly AgentInfo[]
  const ok = e.status === 'completed'
  const description = agents.find(a => a.id === e.agentId)?.description || e.agentId
  const text = ok ? '✓ ' + description : '✗ ' + description + ' (' + e.status + ')'

  if (toast) $.ui.toast(text)
  if (notify === 'all' || (notify === 'failed' && !ok)) await $.ui.notify(text).catch(() => undefined)
  // The last one of several: say so, whatever the notify setting.
  if (agents.length > 1 && !agents.some(a => a.id !== e.agentId && isLive(a))) {
    await $.ui.notify('All subagents finished').catch(() => undefined)
  }
  if (SOUNDS.includes(sound)) {
    await $.process.run(['/usr/bin/afplay', '/System/Library/Sounds/' + sound + '.aiff']).catch(() => undefined)
  }
}

// The unit's own work: nothing waits for it and a failure is swallowed.
function later($: any, e: { agentId: string; status: string }, toast: boolean, notify: string, sound: string) {
  void alert($, e, toast, notify, sound).catch(() => undefined)
}

export const register: Register = (on, options) => {
  const toast = options.toast !== false
  const notify = String(options.notify ?? 'failed')
  const sound = String(options.sound ?? 'off')

  on('agent.report', async ($, e, next) => {
    const report = await next(e)
    later($, e, toast, notify, sound)

    return report
  })
}
