const loopback = new Set(['localhost', '127.0.0.1', '[::1]'])

export function isBackofficeLoopback(host: string | null): boolean {
  if (!host) return false
  try { return loopback.has(new URL('http://' + host).hostname) } catch { return false }
}

export function backofficeActivationOrigin(input: string): string {
  const url = new URL(input)
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback.has(url.hostname)))) {
    throw new Error('Indiquez une origine HTTPS explicite, ou une adresse HTTP de bouclage pour le test local.')
  }
  return url.origin
}

export function backofficeAccessUrl(origin: string, access: string, invitation?: string): string {
  const url = new URL('/private-access', backofficeActivationOrigin(origin))
  url.hash = new URLSearchParams(invitation ? { access, invitation } : { access }).toString()
  return url.href
}
