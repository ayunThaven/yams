import test from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import AnnouncementMarkdown from '../src/components/announcements/AnnouncementMarkdown'
import { parseAnnouncementFields, isAnnouncementVersion } from '../src/server/announcements'

test('annonce Markdown : les liens HTTPS sont seuls navigables et le HTML brut est ignoré', () => {
  const html = renderToStaticMarkup(createElement(AnnouncementMarkdown, { body: `
## Club

Du **gras** et de l’*italique*.

- Une liste

[HTTPS](https://example.invalid/path) [HTTP](http://example.invalid) [Relatif](/test)
[JavaScript](javascript:alert%281%29) [Data](data:text/html;base64,AAAA)
[Identifiants](https://user:pass@example.invalid)

![Image](https://example.invalid/image)

<iframe src="https://example.invalid/"></iframe>
<img src=x onerror=alert(1)>
<script>alert(1)</script>
` }))
  assert.match(html, /<h2>Club<\/h2>/)
  assert.match(html, /<strong>gras<\/strong>/)
  assert.match(html, /<em>italique<\/em>/)
  assert.match(html, /<li>Une liste<\/li>/)
  assert.equal((html.match(/<a /g) ?? []).length, 1)
  assert.match(html, /href="https:\/\/example\.invalid\/path"/)
  assert.match(html, /rel="noopener noreferrer"/)
  assert.doesNotMatch(html, /<(iframe|script|img)\b|onerror=|javascript:|data:text/)
})

test('annonce : les champs de publication appartiennent au serveur et les dates sont strictes', () => {
  const fields = { title: ' Club ', body: ' **Bienvenue** ', type: 'UPDATE', audience: 'ALL', expires_at: '2027-01-02T09:30:00Z' }
  assert.deepEqual(parseAnnouncementFields(fields), { ...fields, title: 'Club', body: '**Bienvenue**' })
  for (const invalid of [{ status: 'PUBLISHED' }, { expires_at: '2027-02-29T12:00:00Z' }, { title: 'x'.repeat(121) },
    { body: 'x'.repeat(5001) }, { audience: 'Everyone' }, { title: '     ' }, { type: 'OTHER' }]) {
    assert.equal(parseAnnouncementFields({ ...fields, ...invalid }), null)
  }
  assert.ok(isAnnouncementVersion('2027-01-01T22:08:56.123456+00:00'))
  assert.equal(isAnnouncementVersion('now'), false)
})
