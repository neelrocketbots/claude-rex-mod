export type CallLog = Record<string, string[]>

declare module 'claude-code' {
  interface PluginState {
    'subagent-list': { calls: Shaped<CallLog>; tick: Shaped<number> }
  }
}
