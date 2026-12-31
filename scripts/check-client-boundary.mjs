import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

// Report paths only. Never print the matching line or credential.
function inspect(file, client) {
  const contents = readFileSync(file, 'utf8')
  const error = () => { throw new Error('Review potential privileged material in ' + file) }
  if (/sb_secret_[a-zA-Z0-9_-]{16,}/.test(contents)) error()
  for (const match of contents.matchAll(/eyJ[\w-]+\.([\w-]+)\.[\w-]+/g)) {
    const payload = Buffer.from(match[1], 'base64url').toString('utf8')
    if (/"role"\s*:\s*"service_role"/.test(payload)) error()
  }
  if (client && /SUPABASE_SERVICE_ROLE_KEY|BACKOFFICE_TOTP_ENCRYPTION_KEY|AUTH_JWT_SECRET|YAMS_CONTROL_SECRET|GUEST_JWT_SECRET|BACKOFFICE_JWT_SECRET|BREVO_API_KEY/.test(contents)) error()
}

const tracked = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' })
for (const file of tracked.split('\0')) {
  if (file && !/\.(webp|png|jpg|ico|woff2?|mp3|wav|gif)$/i.test(file)) inspect(file, false)
}
for (const file of readdirSync('.next/static', { recursive: true })) {
  if (/\.(js|map|css)$/.test(file)) inspect(join('.next/static', file), true)
}
