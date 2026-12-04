export function composerControls(input: {
  width: number
  advisor?: string
  sessionID?: string
  hideAgent?: boolean
  hideVariant?: boolean
  agentChoose?: boolean
}) {
  const compact = input.width > 0 && input.width < 760
  const channel = !!input.advisor
  return {
    compact,
    narrow: input.width > 0 && input.width < 480,
    channel,
    nativeAgent: !channel && !input.hideAgent && !input.agentChoose,
    nativeVariant: !channel && !input.hideVariant && !input.agentChoose,
    channelImport: channel && !input.sessionID,
    channelBadge: channel && !!input.sessionID && !compact,
  }
}
