export const MINI_HEALTH_POLL_INTERVAL_MS = 5000

export function summarizeMiniHealth(health: Record<string, boolean>): { total: number, online: number } {
  return { total: Object.keys(health).length, online: Object.values(health).filter(Boolean).length }
}

export function buildMiniHealthRows(instanceNames: string[], health: Record<string, boolean>): { name: string, online: boolean }[] {
  return instanceNames.map(name => ({ name, online: health[name] === true }))
}

export function startMiniHealthPolling(refresh: () => void): () => void {
  const timer = setInterval(refresh, MINI_HEALTH_POLL_INTERVAL_MS)
  return () => clearInterval(timer)
}
