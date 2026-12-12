export type PanesPlace = { anchor: string; split: 'right' | 'below' }
export type PanesHostAction =
  | { do: 'place'; open: string[] } // open: pane ids this unit holds now
  | { do: 'split'; place: PanesPlace; label: string; argv: string[] }
  | { do: 'close'; pane: string }
export type PanesHostResult = { place?: PanesPlace; pane?: string }
export type PanesPane = { agentId: string; pane: string; log: string; title: string }
export type Panes = {
  /** Host work for the terminal the session is in; the body answers for Rex ({} when not in Rex). Terminal units hook this. */
  host: (action: PanesHostAction) => Promise<PanesHostResult>
  /** Records a pane the caller has just opened for an agent. */
  track: (pane: PanesPane) => Promise<void>
  /** Appends a line to the agent's log; nothing when the agent has no pane. */
  append: (input: { agentId: string; text: string }) => Promise<void>
  /** Forgets the agent's pane and deletes its log. Answers the pane so the caller can close it on the host; undefined when there was none. A unit that keeps a pane answers undefined without calling next. */
  close: (input: { agentId: string; status: 'completed' | 'failed' | 'stopped' }) => Promise<PanesPane | undefined>
  /** The argv a pane runs, following `log`. A unit may hook this to wrap the reader; the spawn passes the answer as the split's argv. */
  command: (input: { agentId: string; log: string }) => Promise<string[]>
  list: () => Promise<PanesPane[]>
}

declare module 'claude-code' {
  interface EngineInterface {
    panes: Panes
  }
}
