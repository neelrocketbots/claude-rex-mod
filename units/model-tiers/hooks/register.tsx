import type { Register } from 'claude-code'

// The tier for an agent type: its entry in byType, else the default. Undefined leaves the model alone.
const tierFor = (type: string, fallback: string, byType: string) => {
  let table: Record<string, unknown> = {}
  try {
    const parsed: unknown = JSON.parse(byType)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) table = parsed as Record<string, unknown>
  } catch {
    // not JSON: only the default applies
  }
  const own = Object.prototype.hasOwnProperty.call(table, type) ? table[type] : undefined
  const tier = typeof own === 'string' && own ? own : fallback

  return tier === 'inherit' ? undefined : tier
}

export const register: Register = (on, options) => {
  // A gate: whatever goes wrong here, the spawn goes on as it was asked.
  on('agent.spawn', ($, e, next) => {
    // A named model is the caller's choice, and a fork always inherits.
    if (e.model || e.fork) return next(e)
    const model = tierFor(e.subagentType, String(options.default ?? 'sonnet'), String(options.byType ?? '{}'))

    return next(model ? { ...e, model } : e)
  }).catch(($, e, next) => next(e))
}
