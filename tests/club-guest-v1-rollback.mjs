// Launch the built V1 artifact against a loopback-only gateway for a disposable database.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer, request } from 'node:http'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import jwt from 'jsonwebtoken'
import { io } from 'socket.io-client'

async function listen(server) {
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  return server.address().port
}

async function playV1({app, room, root, key, owner, authSecret}) {
  const other = '10000000-0000-4000-8000-000000000002'
  const headers = {Authorization:'Bearer '+key}
  const profile = async () => {
    const response = await fetch(root+'/users?id=eq.'+owner+'&select=xp,parties_jouees',{headers})
    assert.equal(response.status,200)
    return (await response.json())[0]
  }
  const receive = (socket,event) => Promise.race([
    once(socket,event).then(([data])=>data),
    wait(15000,null,{ref:false}).then(()=>{throw new Error('V1 socket timeout: '+event)}),
  ])
  const socket = id => io(app,{path:'/api/socket',transports:['websocket'],reconnection:false,
    extraHeaders:{cookie:'yams_auth_token='+jwt.sign({id,email:'v1-fixture@example.invalid'},authSecret,{expiresIn:120})}})
  const host=socket(owner), player=socket(other)
  try {
    const before=await profile()
    const hostJoined=receive(host,'room_update')
    host.emit('join_room',room)
    await hostJoined
    const playerJoined=receive(player,'room_update')
    player.emit('join_room',room)
    assert.equal((await playerJoined).players.length,2)
    const ready=receive(host,'room_update')
    player.emit('player_ready',room)
    await ready
    const started=receive(host,'game_started')
    host.emit('start_countdown',room)
    const state=await started
    const active=state.players[state.currentPlayerIndex].id===host.id ? host : player
    const rolled=receive(active,'game_update')
    active.emit('roll_dice',room)
    await rolled
    const scored=receive(active,'game_update')
    active.emit('choose_score',{roomId:room,category:'ones'})
    await scored
    const action=await fetch(root+'/game_score_actions?game_id=eq.'+room+'&select=game_player_id,category',{headers})
    assert.equal(action.status,200)
    assert.ok((await action.json()).some(row=>row.game_player_id && row.category==='ones'))
    const ended=receive(host,'game_ended')
    player.emit('abandon_game',room)
    assert.equal((await ended).reason,'abandon')
    const after=await profile()
    assert.equal(after.parties_jouees,before.parties_jouees+1)
    assert.equal(after.xp,before.xp+25)
    const result=await fetch(root+'/game_results?game_id=eq.'+room+'&select=game_player_id,reason',{headers})
    assert.equal(result.status,200)
    assert.equal((await result.json()).filter(row=>row.game_player_id && row.reason==='abandon').length,2)
  } finally { host.disconnect(); player.disconnect() }
}

export async function probeV1({root, key, owner, guestCookie, phase, artifact}) {
  assert.match(root,/^http:\/\/127\.0\.0\.1:\d+$/)
  for (const file of ['.env','.env.local']) assert.ok(!existsSync(join(artifact,file)), 'Use a clean V1 build without environment files')
  const gateway = createServer((incoming,outgoing) => {
    if (!incoming.url?.startsWith('/rest/v1/')) {
      outgoing.writeHead(404).end()
      return
    }
    const target = new URL(root+incoming.url.slice('/rest/v1'.length))
    const upstream = request(target,{method:incoming.method,headers:incoming.headers}, response => {
      outgoing.writeHead(response.statusCode,response.headers)
      response.pipe(outgoing)
    })
    upstream.on('error',() => outgoing.writeHead(502).end())
    incoming.pipe(upstream)
  })
  const gatewayPort = await listen(gateway)
  const listener = createServer()
  const port = await listen(listener)
  await new Promise(resolve=>listener.close(resolve))

  const authSecret = randomUUID()
  const app = 'http://127.0.0.1:'+port
  const child = spawn(process.execPath,['dist/server.js'], {
    cwd:artifact, stdio:['ignore','pipe','pipe'],
    env:{
      SystemRoot:process.env.SystemRoot, Path:process.env.Path, NODE_ENV:'production',
      HOSTNAME:'127.0.0.1', PORT:String(port), SUPABASE_URL:'http://127.0.0.1:'+gatewayPort,
      SUPABASE_SERVICE_ROLE_KEY:key, AUTH_JWT_SECRET:authSecret, NEXT_TELEMETRY_DISABLED:'1',
    },
  })
  const exit = once(child,'close')
  let output=''
  for (const stream of [child.stderr,child.stdout]) stream.on('data', data=> { output += String(data) })
  try {
    let ready=false
    for (let i=0;i<160;i++) {
      if (child.exitCode!==null) break
      try {
        if ((await fetch(app+'/api/health',{signal:AbortSignal.timeout(1000)})).ok) { ready=true; break }
      } catch { /* process is starting */ }
      await wait(125)
    }
    assert.ok(ready, 'V1 failed to start against the fixture: '+output)
    const account = 'yams_auth_token='+jwt.sign({id:owner,email:'v1-fixture@example.invalid'},authSecret,{expiresIn:60})
    const history=await fetch(app+'/api/history',{headers:{cookie:account}})
    assert.equal(history.status,200)
    assert.ok((await history.json()).data.length>0)
    const created=await fetch(app+'/api/games',{
      method:'POST',headers:{cookie:account,'Content-Type':'application/json'},
      body:JSON.stringify({variant:'classic'}),
    })
    assert.equal(created.status,201)
    const game=(await created.json()).game
    assert.equal(game.owner,owner)
    if (!guestCookie) await playV1({app,room:game.id,root,key,owner,authSecret})
    if (guestCookie) {
      const guestHistory=await fetch(app+'/api/history',{headers:{cookie:guestCookie}})
      assert.equal(guestHistory.status,401)
      const socket=io(app,{path:'/api/socket',transports:['websocket'],reconnection:false,
        extraHeaders:{cookie:guestCookie},timeout:4000})
      try {
        const outcome=await Promise.race([
          once(socket,'connect').then(()=> 'accepted'),
          once(socket,'connect_error').then(()=> 'refused'),
          wait(5000, 'timeout',{ref:false}),
        ])
        assert.equal(outcome,'refused')
      } finally { socket.disconnect() }
    }
    console.log('V1 binary',phase,guestCookie ? 'account read/write PASS; guest reconnect refused' : 'account read/write PASS')
  } finally {
    child.kill()
    await exit
    await new Promise(resolve=>gateway.close(resolve))
  }
}
