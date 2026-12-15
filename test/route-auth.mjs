import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

/*
 * DSH 0.3 changed route admission: Connection no longer exposes
 * `requestRejection`; WebServer owns it, calls the route handler with an
 * admitted Peer, and the route declares its policy with `auth`.
 *
 * This test drives the real Host entry with a minimal Cordis-like context so
 * it catches a regression back to the removed Connection API.
 */

const previousHome = process.env.DSH_HOME
const home = await mkdtemp(join(tmpdir(), 'dsh-llt-route-'))
process.env.DSH_HOME = home
const stateDir = join(home, 'localllmtranslate', 'state')

const disposers = []
let registeredRoute

const ctx = {
  effect(fn) {
    const dispose = fn()
    if (typeof dispose === 'function') disposers.push(dispose)
    return dispose
  },
  tools: {
    register() {
      return () => {}
    },
  },
  inject(names, callback) {
    assert.deepEqual(names, ['webServer'], 'the plugin must only need the webServer service')
    callback({
      webServer: {
        register(route) {
          registeredRoute = route
          return () => {}
        },
      },
      effect(fn) {
        const dispose = fn()
        if (typeof dispose === 'function') disposers.push(dispose)
        return dispose
      },
    })
  },
  get(name) {
    throw new Error('the plugin must not look up the removed connection service (' + name + ')')
  },
}

try {
  const { apply } = await import('../index.js')
  apply(ctx)

  for (let i = 0; i < 100 && !existsSync(stateDir); i += 1) {
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.ok(existsSync(stateDir), 'pluginPaths/ensureDirs pointed at the temporary DSH_HOME')

  assert.ok(registeredRoute, 'a workspace route was registered')
  assert.equal(registeredRoute.kind, 'prefix')
  assert.equal(registeredRoute.path, '/localllmtranslate')
  assert.equal(registeredRoute.auth, 'required', 'route relies on WebServer admission')
  assert.equal(registeredRoute.handler.length, 3, 'handler accepts the admitted Peer argument')

  function makeResponse() {
    let finish
    const done = new Promise(resolve => {
      finish = resolve
    })
    const response = {
      status: 0,
      headers: undefined,
      body: '',
      headersSent: false,
      writableEnded: false,
      writeHead(status, headers) {
        this.status = status
        this.headers = headers
        this.headersSent = true
        return this
      },
      write(chunk) {
        this.body += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
        return true
      },
      end(chunk) {
        if (chunk !== undefined) this.write(chunk)
        this.writableEnded = true
        finish()
        return this
      },
      once() { return this },
      on() { return this },
      removeListener() { return this },
    }
    return { response, done }
  }

  function makeRequest(method, url) {
    return Object.assign(Readable.from([]), { method, url, headers: { host: '127.0.0.1:2379' } })
  }

  const denied = makeResponse()
  await registeredRoute.handler(
    makeRequest('GET', '/localllmtranslate/api/settings'),
    denied.response,
  )
  await denied.done
  assert.equal(denied.response.status, 401, 'a handler call without an admitted Peer is refused')
  assert.match(JSON.parse(denied.response.body).error, /信任检查/)

  const admitted = makeResponse()
  await registeredRoute.handler(
    makeRequest('GET', '/localllmtranslate/api/settings'),
    admitted.response,
    { id: 'test-peer', principal: { kind: 'owner' }, interactions: 'answer' },
  )
  await admitted.done
  assert.equal(admitted.response.status, 200, 'an admitted Peer reaches the route handler')
  const payload = JSON.parse(admitted.response.body)
  assert.equal(payload.ok, true)
  assert.equal(payload.settings.port, 18081)

  console.log('route auth smoke OK')
} finally {
  for (const dispose of disposers.reverse()) {
    try { await dispose() } catch { /* test cleanup is best effort */ }
  }
  await rm(home, { recursive: true, force: true })
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
}
