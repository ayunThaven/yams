import { NextRequest, NextResponse } from 'next/server'
import { requireAuth } from '@/lib/authRequest'
import { createAdminClient } from '@/lib/supabase/admin'
import { presentAchievement, type CatalogueAchievement } from '@/server/achievementPresentation'

const headers = { 'Cache-Control': 'private, no-store', Vary: 'Cookie' }
const respond = (body: unknown, status = 200) => NextResponse.json(body, { status, headers })
const fields = 'id,name,description,image_path,rarity'

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = requireAuth(request)
  if (auth.response) return respond({ error: 'Session compte requise.' }, auth.response.status)
  const { id } = await params
  if (id !== auth.user.id) return respond({ error: 'Accès refusé.' }, 403)

  const supabase = createAdminClient()
  const unavailable = () => respond({ error: 'Impossible de charger les succès.' }, 503)
  if (!supabase) return unavailable()

  try {
    if (request.nextUrl.searchParams.get('all') !== '1') {
      const { data, error } = await supabase.from('user_achievements')
        .select('id,unlocked_at,achievement:achievements(' + fields + ')')
        .eq('user_id', auth.user.id)
        .order('unlocked_at', { ascending: false }).order('id')
        .limit(5)
        .returns<Array<{ id: string; unlocked_at: string; achievement: CatalogueAchievement | null }>>()
      if (error) return unavailable()
      const items = (data ?? []).flatMap(row => row.achievement ? [presentAchievement(row.achievement, row)] : [])
      return respond({ data: items })
    }

    const [catalogue, unlocked] = await Promise.all([
      supabase.from('achievements_with_rarity_rank').select(fields)
        .order('rarity_rank').order('name').order('id').returns<CatalogueAchievement[]>(),
      supabase.from('user_achievements').select('id,achievement_id,unlocked_at').eq('user_id', auth.user.id),
    ])
    if (catalogue.error || unlocked.error) return unavailable()
    const unlocks = new Map((unlocked.data ?? []).map(row => [row.achievement_id, row]))
    return respond({ data: (catalogue.data ?? []).map(row => presentAchievement(row, unlocks.get(row.id))) })
  } catch {
    return unavailable()
  }
}
