
export function turnTimersCount() { return turnTimers.size }
const turnTimers = new Map<string, { timeout: NodeJS.Timeout; interval: NodeJS.Timeout }>()

export const TURN_DURATION = 90

export function clearTurnTimer(roomId: string): void {
  const timers = turnTimers.get(roomId)
  if (!timers) return
  clearTimeout(timers.timeout)
  clearInterval(timers.interval)
  turnTimers.delete(roomId)
}

export function clearAllTimers(): void {
  for (const roomId of turnTimers.keys()) clearTurnTimer(roomId)
}

export function startTurnTimer(
  roomId: string,
  onTimerExpired: () => void,
  onTimerUpdate: (timeLeft: number) => void,
  expiresAt: number,
): void {
  clearTurnTimer(roomId)
  const interval = setInterval(() => {
    onTimerUpdate(Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000)))
  }, 1000)
  const timeout = setTimeout(() => {
    clearTurnTimer(roomId)
    onTimerExpired()
  }, Math.max(0, expiresAt - Date.now()))
  turnTimers.set(roomId, { timeout, interval })
}
