export const realtimeKeys = {
  configuration: (projectRef: string | undefined) =>
    ['projects', projectRef, 'realtime', 'configuration'] as const,
  replay: (projectRef: string | undefined) =>
    ['projects', projectRef, 'realtime', 'replay'] as const,
  replayMessages: (projectRef: string | undefined, channel?: string) =>
    ['projects', projectRef, 'realtime', 'replay', 'messages', channel].filter(
      (part) => part !== undefined
    ),
}
