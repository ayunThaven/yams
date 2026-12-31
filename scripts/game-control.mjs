import { createHmac } from 'node:crypto'

const [origin, action = 'STATUS', instance = '-', revision = '-'] = process.argv.slice(2)
const key = process.env.YAMS_CONTROL_SECRET
if (!/^https:\/\/[a-z0-9-]+\.onrender\.com$/.test(origin) || !/^[a-f0-9]{64}$/.test(key ?? '') ||
    !['STATUS','OPEN','MAINTENANCE','DRAINING'].includes(action) ||
    (action !== 'STATUS' && (!/^[a-f0-9-]{36}$/.test(instance) || !/^\d+$/.test(revision)))) {
  throw Error('Vérifier YAMS_CONTROL_SECRET et les paramètres HTTPS, commande, instance et révision.')
}
const command = [action, instance, revision, Date.now()].join('.')
const response = await fetch(origin + '/_ops/game', {
  method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
  headers: { 'x-yams-command': command, 'x-yams-signature': createHmac('sha256', key).update(command).digest('hex') },
})
console.log(JSON.stringify(await response.json(), null, 2))
if (!response.ok) process.exitCode = 1
