// The App Router lives under src. Scope the active middleware to administration
// and the ticket routes whose backing schema is absent.
import type { NextRequest } from 'next/server'
import { middleware as dispatch } from '../middleware'

export function middleware(request: NextRequest) {
  return dispatch(request)
}

export const config = {
  matcher: ['/backoffice/:path*', '/api/backoffice/:path*', '/private-access', '/api/private-access',
    '/tickets/:path*', '/api/tickets/:path*'],
}
