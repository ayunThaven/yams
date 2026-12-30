
const operations = new Map<string, Promise<unknown>>()
const uncertain = new Set<string>()
const stale = new Set<string>()

export function serializeGame<T>(roomId: string, operation: () => Promise<T>): Promise<T> {
  const available = () => {
    if (uncertain.has(roomId) || stale.has(roomId)) throw new Error('Partie en attente de réconciliation.')
  }
  if (uncertain.has(roomId) || stale.has(roomId)) return Promise.reject(new Error('Partie en attente de réconciliation.'))
  const previous = operations.get(roomId) ?? Promise.resolve()
  const current = previous.catch(() => undefined).then(() => {
    available()
    return operation()
  })
  operations.set(roomId, current)
  return current.finally(() => {
    if (operations.get(roomId) === current) operations.delete(roomId)
  })
}

export function setGameUncertain(roomId: string, value: boolean): void {
  if (value) uncertain.add(roomId)
  else uncertain.delete(roomId)
}

export function stopStaleGameWriter(roomId: string): void {
  stale.add(roomId)
}

export function gameTransactionStatus() {
  return { active: [...operations.keys()], uncertain: [...new Set([...uncertain, ...stale])] }
}
