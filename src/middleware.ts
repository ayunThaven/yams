import { NextResponse, type NextRequest } from 'next/server'
import { middleware as dispatch } from '../middleware'

export function middleware(request: NextRequest) {
  if (request.nextUrl.pathname === '/_next/image' &&
    request.nextUrl.searchParams.get('url')?.startsWith('/images/achievements/Rubis/')) {
    // The local Next image cache can still contain the original, revealing URL.
    return new NextResponse(null, { status: 404, headers: { 'Cache-Control': 'no-store' } })
  }
  return dispatch(request)
}

export const config = {
  matcher: ['/backoffice/:path*', '/api/backoffice/:path*', '/private-access', '/api/private-access',
    '/tickets/:path*', '/api/tickets/:path*',
    { source: '/_next/image', has: [{ type: 'query', key: 'url', value: '/images/achievements/Rubis/.*' }] },
  ],
}
