import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.js'
import { usersRepository } from '../src/modules/auth/repository.js'
import { hashPassword } from '../src/modules/auth/password.js'

const SHIPMENT = {
  senderName: 'Ana',
  senderPhone: '111',
  recipientName: 'Bo',
  recipientPhone: '222',
  origin: 'Dhaka',
  destination: 'Khulna',
  distanceKm: 100,
  weightKg: 2,
  packageType: 'PARCEL',
}

const DB = process.env.TEST_DATABASE_URL
const SECRET = 'test-secret-test-secret-test-secret'

async function setup(t, opts = {}) {
  const app = buildApp({ databaseUrl: DB, jwtSecret: SECRET, ...opts })
  t.after(() => app.close())
  await app.ready()
  const { rows } = await app.db.query(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'schema_migrations'",
  )
  await app.db.query(`TRUNCATE ${rows.map((r) => r.tablename).join(', ')} RESTART IDENTITY CASCADE`)
  await usersRepository(app).create({
    name: 'Admin',
    email: 'admin@x.com',
    passwordHash: await hashPassword('Admin@1234'),
    role: 'ADMIN',
  })

  const call = (method, url, token, payload) =>
    app.inject({ method, url, payload, headers: token ? { authorization: `Bearer ${token}` } : {} })
  const login = async (email, password) =>
    (await call('POST', '/auth/login', null, { email, password })).json().token
  const register = async (email) => {
    await call('POST', '/auth/register', null, { name: email, email, password: 'password123' })
    return login(email, 'password123')
  }
  const admin = await login('admin@x.com', 'Admin@1234')
  const newCourier = async (email) => {
    const res = await call('POST', '/couriers', admin, {
      name: email,
      email,
      password: 'password123',
      vehicleType: 'bike',
    })
    assert.equal(res.statusCode, 201)
    return { id: res.json().id, token: await login(email, 'password123') }
  }
  return { app, call, login, register, admin, newCourier }
}

test('auth: register, login, duplicate, bad credentials, role guard', async (t) => {
  const { call, register, login } = await setup(t)
  const token = await register('a@x.com')
  assert.ok(token)
  assert.equal(
    (
      await call('POST', '/auth/register', null, {
        name: 'A',
        email: 'A@X.com',
        password: 'password123',
      })
    ).statusCode,
    409,
  )
  assert.equal(
    (await call('POST', '/auth/register', null, { name: 'A', email: 'b@x.com', password: 'short' }))
      .statusCode,
    400,
  )
  assert.equal(
    (await call('POST', '/auth/login', null, { email: 'a@x.com', password: 'wrong-password' }))
      .statusCode,
    401,
  )
  assert.equal(await login('nobody@x.com', 'password123'), undefined)
  assert.equal((await call('GET', '/shipments')).statusCode, 401)
  assert.equal((await call('GET', '/couriers', token)).statusCode, 403) // customer can't list couriers
})

test('shipment: server-side price, visibility, validation', async (t) => {
  const { call, register, admin } = await setup(t)
  const ana = await register('ana@x.com')
  const bob = await register('bob@x.com')

  const res = await call('POST', '/shipments', ana, { ...SHIPMENT, cost: 1 }) // client cost is ignored
  assert.equal(res.statusCode, 201)
  const s = res.json()
  assert.equal(s.cost, 550) // (100*5 + 2*10 + 30) * 1 * 1
  assert.equal(s.status, 'REQUESTED')
  assert.equal(
    (
      await call('POST', '/shipments', ana, {
        ...SHIPMENT,
        pricingTier: 'EXPRESS',
        packageType: 'DOCUMENT',
      })
    ).json().cost,
    660,
  ) // 550 * 1.5 * 0.8

  assert.equal((await call('GET', `/shipments/${s.id}`, ana)).statusCode, 200)
  assert.equal((await call('GET', `/shipments/${s.id}`, bob)).statusCode, 404) // not yours
  assert.equal((await call('GET', `/shipments/${s.id}`, admin)).statusCode, 200)
  assert.equal((await call('GET', '/shipments', bob)).json().length, 0)
  assert.equal((await call('GET', '/shipments', ana)).json().length, 2)
  assert.equal((await call('GET', '/shipments', admin)).json().length, 2)
  assert.equal((await call('GET', '/shipments?status=NOPE', ana)).statusCode, 400)
  assert.equal(
    (await call('POST', '/shipments', ana, { ...SHIPMENT, weightKg: -1 })).statusCode,
    400,
  )
  assert.equal((await call('POST', '/shipments', admin, SHIPMENT)).statusCode, 403) // only customers ship
})

test('lifecycle: assign courier, state machine, permissions, tracking', async (t) => {
  const { call, register, admin, newCourier } = await setup(t)
  const ana = await register('ana@x.com')
  const c1 = await newCourier('c1@x.com')
  const s = (await call('POST', '/shipments', ana, SHIPMENT)).json()
  const move = (token, status, extra) =>
    call('PATCH', `/shipments/${s.id}/status`, token, { status, location: 'Hub', ...extra })

  assert.equal((await move(admin, 'PICKED_UP')).statusCode, 409) // no courier yet
  assert.equal(
    (await call('POST', `/shipments/${s.id}/assign`, ana, { courierId: c1.id })).statusCode,
    403,
  )
  const assigned = await call('POST', `/shipments/${s.id}/assign`, admin, { courierId: c1.id })
  assert.equal(assigned.statusCode, 200)
  assert.equal(assigned.json().courierId, c1.id)
  assert.equal(
    (await call('POST', `/shipments/${s.id}/assign`, admin, { courierId: c1.id })).statusCode,
    409,
  ) // already assigned

  assert.equal((await move(c1.token, 'DELIVERED')).statusCode, 409) // skipping steps
  assert.equal((await move(ana, 'PICKED_UP')).statusCode, 403) // customer can't drive the lifecycle
  for (const status of ['PICKED_UP', 'IN_TRANSIT', 'OUT_FOR_DELIVERY']) {
    assert.equal((await move(c1.token, status)).statusCode, 200, status)
  }
  assert.equal((await move(c1.token, 'DELIVERED')).statusCode, 400) // handover code required
  assert.equal(
    (await move(c1.token, 'DELIVERED', { handoverCode: s.handoverCode })).statusCode,
    200,
  )
  assert.equal((await move(admin, 'IN_TRANSIT')).statusCode, 409) // DELIVERED is final

  const events = (await call('GET', `/shipments/${s.id}/tracking`, ana)).json()
  assert.deepEqual(
    events.map((e) => e.status),
    ['REQUESTED', 'REQUESTED', 'PICKED_UP', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'DELIVERED'],
  )
  assert.equal((await call('GET', '/couriers?available=true', admin)).json()[0].available, true) // released after delivery
  assert.equal((await call('GET', '/shipments', c1.token)).json().length, 1) // courier sees assigned work
})

test('assignment: courier cannot be double-booked; customer can cancel only untouched shipments', async (t) => {
  const { call, register, admin, newCourier } = await setup(t)
  const ana = await register('ana@x.com')
  const c1 = await newCourier('c1@x.com')
  const [s1, s2] = [
    (await call('POST', '/shipments', ana, SHIPMENT)).json(),
    (await call('POST', '/shipments', ana, SHIPMENT)).json(),
  ]

  assert.equal(
    (await call('POST', `/shipments/${s1.id}/assign`, admin, { courierId: c1.id })).statusCode,
    200,
  )
  assert.equal(
    (await call('POST', `/shipments/${s2.id}/assign`, admin, { courierId: c1.id })).statusCode,
    409,
  ) // busy
  assert.equal(
    (await call('POST', `/shipments/${s2.id}/assign`, admin, { courierId: 9999 })).statusCode,
    409,
  ) // unknown
  assert.equal((await call('GET', `/shipments/${s2.id}`, admin)).json().courierId, null) // failed assign rolled back

  assert.equal(
    (await call('PATCH', `/shipments/${s1.id}/status`, ana, { status: 'CANCELLED' })).statusCode,
    200,
  )
  assert.equal(
    (await call('POST', `/shipments/${s2.id}/assign`, admin, { courierId: c1.id })).statusCode,
    200,
  ) // freed by cancel
  await call('PATCH', `/shipments/${s2.id}/status`, c1.token, { status: 'PICKED_UP' })
  assert.equal(
    (await call('PATCH', `/shipments/${s2.id}/status`, ana, { status: 'CANCELLED' })).statusCode,
    403,
  ) // already moving
})

test('500s do not leak internals; rate limit returns 429', async (t) => {
  const app = buildApp({ databaseUrl: DB, jwtSecret: SECRET })
  t.after(() => app.close())
  app.get('/boom', async () => {
    throw new Error('secret db path')
  })
  const res = await app.inject('/boom')
  assert.equal(res.statusCode, 500)
  assert.equal(res.json().error, 'Internal Server Error')

  const limited = buildApp({ databaseUrl: DB, jwtSecret: SECRET, rateMax: 2 })
  t.after(() => limited.close())
  const codes = []
  for (let i = 0; i < 3; i++) codes.push((await limited.inject('/health')).statusCode)
  assert.deepEqual(codes, [200, 200, 429])
})

test('concurrent assigns: exactly one wins per courier and per shipment', async (t) => {
  const { call, register, admin, newCourier } = await setup(t)
  const ana = await register('ana@x.com')
  const [c1, c2] = [await newCourier('c1@x.com'), await newCourier('c2@x.com')]
  const [s1, s2] = [
    (await call('POST', '/shipments', ana, SHIPMENT)).json(),
    (await call('POST', '/shipments', ana, SHIPMENT)).json(),
  ]
  assert.equal(typeof s1.createdAt, 'string') // Date column serializes as an ISO string

  // one courier, two shipments
  const sameCourier = await Promise.all(
    [s1, s2].map((s) => call('POST', `/shipments/${s.id}/assign`, admin, { courierId: c1.id })),
  )
  assert.deepEqual(sameCourier.map((r) => r.statusCode).sort(), [200, 409])

  // one shipment, two couriers: the loser's courier must be released again
  const s3 = (await call('POST', '/shipments', ana, SHIPMENT)).json()
  const sameShipment = await Promise.all(
    [c2, { id: 9999 }].map((c) =>
      call('POST', `/shipments/${s3.id}/assign`, admin, { courierId: c.id }),
    ),
  )
  assert.deepEqual(sameShipment.map((r) => r.statusCode).sort(), [200, 409])
  const free = (await call('GET', '/couriers?available=true', admin)).json()
  assert.equal(free.length, 0) // c1 and c2 both busy, none leaked free or stuck from a rolled-back claim
})

test('soft delete: shipments and users disappear, in-flight work blocks deletion', async (t) => {
  const { call, register, login, admin, newCourier, app } = await setup(t)
  const ana = await register('ana@x.com')
  const c1 = await newCourier('c1@x.com')
  const s1 = (await call('POST', '/shipments', ana, SHIPMENT)).json()
  const s2 = (await call('POST', '/shipments', ana, SHIPMENT)).json()

  await call('POST', `/shipments/${s2.id}/assign`, admin, { courierId: c1.id })
  assert.equal((await call('DELETE', `/shipments/${s2.id}`, ana)).statusCode, 409) // courier assigned
  assert.equal((await call('DELETE', `/shipments/${s1.id}`, c1.token)).statusCode, 403) // couriers can't delete
  assert.equal((await call('DELETE', `/shipments/${s1.id}`, ana)).statusCode, 204)
  assert.equal((await call('GET', `/shipments/${s1.id}`, ana)).statusCode, 404)
  assert.equal((await call('GET', `/shipments/${s1.id}`, admin)).statusCode, 404)
  assert.equal((await call('GET', '/shipments', ana)).json().length, 1)
  assert.equal((await app.db.query('SELECT count(*)::int AS n FROM shipments')).rows[0].n, 2) // row kept

  assert.equal((await call('DELETE', '/users/1', admin)).statusCode, 409) // not yourself
  assert.equal((await call('DELETE', `/users/${c1.id}`, admin)).statusCode, 409) // courier mid-delivery
  assert.equal(
    (await call('PATCH', `/shipments/${s2.id}/status`, admin, { status: 'CANCELLED' })).statusCode,
    200,
  )
  assert.equal((await call('DELETE', `/users/${c1.id}`, admin)).statusCode, 204)
  assert.equal(await login('c1@x.com', 'password123'), undefined) // deleted users can't log in
  assert.equal((await call('GET', '/couriers', admin)).json().length, 0)
  assert.equal((await call('DELETE', `/users/${c1.id}`, admin)).statusCode, 404)
  assert.equal(
    (
      await call('POST', '/auth/register', null, {
        name: 'again',
        email: 'c1@x.com',
        password: 'password123',
      })
    ).statusCode,
    201,
  ) // email reusable
})

test('audit log: critical actions are recorded, admin only', async (t) => {
  const { call, register, admin, newCourier } = await setup(t)
  const ana = await register('ana@x.com')
  const c1 = await newCourier('c1@x.com')
  const s = (await call('POST', '/shipments', ana, SHIPMENT)).json()
  await call('POST', `/shipments/${s.id}/assign`, admin, { courierId: c1.id })
  await call('PATCH', `/shipments/${s.id}/status`, c1.token, { status: 'PICKED_UP' })

  const logs = (await call('GET', '/audit', admin)).json()
  assert.deepEqual(
    logs.map((l) => l.action),
    ['STATUS_CHANGED', 'COURIER_ASSIGNED', 'SHIPMENT_CREATED', 'COURIER_CREATED'],
  )
  assert.deepEqual(logs[0].details, { from: 'REQUESTED', to: 'PICKED_UP' })
  assert.equal(logs[0].actorRole, 'COURIER')
  assert.equal((await call('GET', '/audit?action=SHIPMENT_CREATED', admin)).json().length, 1)
  assert.equal((await call('GET', '/audit', ana)).statusCode, 403)
})

test('refresh tokens: rotate, replay revokes the session, logout, deleted users rejected', async (t) => {
  const { call, admin } = await setup(t)
  await call('POST', '/auth/register', null, {
    name: 'A',
    email: 'a@x.com',
    password: 'password123',
  })
  const first = (
    await call('POST', '/auth/login', null, { email: 'a@x.com', password: 'password123' })
  ).json()
  assert.ok(first.refreshToken)

  const second = (
    await call('POST', '/auth/refresh', null, { refreshToken: first.refreshToken })
  ).json()
  assert.ok(second.token && second.refreshToken && second.refreshToken !== first.refreshToken)
  assert.equal((await call('GET', '/shipments', second.token)).statusCode, 200)

  // replaying the spent token is a theft signal: the whole session family dies
  assert.equal(
    (await call('POST', '/auth/refresh', null, { refreshToken: first.refreshToken })).statusCode,
    401,
  )
  assert.equal(
    (await call('POST', '/auth/refresh', null, { refreshToken: second.refreshToken })).statusCode,
    401,
  )

  const third = (
    await call('POST', '/auth/login', null, { email: 'a@x.com', password: 'password123' })
  ).json()
  assert.equal(
    (await call('POST', '/auth/logout', null, { refreshToken: third.refreshToken })).statusCode,
    204,
  )
  assert.equal(
    (await call('POST', '/auth/refresh', null, { refreshToken: third.refreshToken })).statusCode,
    401,
  )
  assert.equal(
    (await call('POST', '/auth/refresh', null, { refreshToken: 'garbage' })).statusCode,
    401,
  )

  const fourth = (
    await call('POST', '/auth/login', null, { email: 'a@x.com', password: 'password123' })
  ).json()
  const id = (
    await call('POST', '/auth/register', null, {
      name: 'B',
      email: 'b@x.com',
      password: 'password123',
    })
  ).json().id
  const b = (
    await call('POST', '/auth/login', null, { email: 'b@x.com', password: 'password123' })
  ).json()
  await call('DELETE', `/users/${id}`, admin)
  assert.equal(
    (await call('POST', '/auth/refresh', null, { refreshToken: b.refreshToken })).statusCode,
    401,
  ) // deleted
  assert.equal(
    (await call('POST', '/auth/refresh', null, { refreshToken: fourth.refreshToken })).statusCode,
    200,
  ) // others fine
})

test('google login: creates, reuses and links accounts; google-only users cannot password-login', async (t) => {
  const accounts = {
    ok: { sub: 'g-1', email: 'gina@x.com', email_verified: true, name: 'Gina' },
    unverified: { sub: 'g-2', email: 'nope@x.com', email_verified: false, name: 'Nope' },
    existing: { sub: 'g-3', email: 'ana@x.com', email_verified: true, name: 'Ana G' },
  }
  const googleVerify = async (idToken) =>
    accounts[idToken] ?? Promise.reject(new Error('bad token'))
  const { call, register, app } = await setup(t, { googleVerify })

  const g1 = await call('POST', '/auth/google', null, { idToken: 'ok' })
  assert.equal(g1.statusCode, 200)
  assert.equal((await call('GET', '/shipments', g1.json().token)).statusCode, 200)
  assert.equal((await call('POST', '/auth/google', null, { idToken: 'ok' })).statusCode, 200) // second time reuses the user
  assert.equal(
    (await app.db.query("SELECT count(*)::int AS n FROM users WHERE email = 'gina@x.com'")).rows[0]
      .n,
    1,
  )

  assert.equal(
    (await call('POST', '/auth/google', null, { idToken: 'unverified' })).statusCode,
    401,
  )
  assert.equal((await call('POST', '/auth/google', null, { idToken: 'forged' })).statusCode, 401)
  assert.equal(
    (await call('POST', '/auth/login', null, { email: 'gina@x.com', password: 'anything-at-all' }))
      .statusCode,
    401,
  ) // not a 500

  await register('ana@x.com') // password account, then signs in with Google using the same verified email
  assert.equal((await call('POST', '/auth/google', null, { idToken: 'existing' })).statusCode, 200)
  assert.equal(
    (await app.db.query("SELECT google_id FROM users WHERE email = 'ana@x.com'")).rows[0].google_id,
    'g-3',
  )
  assert.equal(
    (await app.db.query("SELECT count(*)::int AS n FROM users WHERE lower(email) = 'ana@x.com'"))
      .rows[0].n,
    1,
  )
})

test('handover code: random, hashed, locks after 5 wrong tries, customer can regenerate', async (t) => {
  const { call, register, admin, newCourier, app } = await setup(t)
  const ana = await register('ana@x.com')
  const bob = await register('bob@x.com')
  const c1 = await newCourier('c1@x.com')
  const s = (await call('POST', '/shipments', ana, SHIPMENT)).json()
  assert.match(s.handoverCode, /^\d{6}$/)
  assert.equal((await call('GET', `/shipments/${s.id}`, ana)).json().handoverCode, undefined) // shown once, never re-read
  const stored = (await app.db.query('SELECT handover_hash FROM shipments WHERE id = $1', [s.id]))
    .rows[0].handover_hash
  assert.ok(stored && !stored.includes(s.handoverCode)) // only a hash is stored

  await call('POST', `/shipments/${s.id}/assign`, admin, { courierId: c1.id })
  for (const status of ['PICKED_UP', 'IN_TRANSIT', 'OUT_FOR_DELIVERY'])
    await call('PATCH', `/shipments/${s.id}/status`, c1.token, { status })
  const deliver = (token, code) =>
    call('PATCH', `/shipments/${s.id}/status`, token, {
      status: 'DELIVERED',
      ...(code && { handoverCode: code }),
    })
  const wrong = s.handoverCode === '000000' ? '111111' : '000000'

  for (let i = 0; i < 5; i++) assert.equal((await deliver(c1.token, wrong)).statusCode, 400)
  assert.equal((await deliver(c1.token, s.handoverCode)).statusCode, 429) // locked, even with the right code

  assert.equal((await call('POST', `/shipments/${s.id}/handover-code`, bob)).statusCode, 404) // not bob's
  assert.equal((await call('POST', `/shipments/${s.id}/handover-code`, c1.token)).statusCode, 403) // customers only
  const fresh = (await call('POST', `/shipments/${s.id}/handover-code`, ana)).json().handoverCode
  assert.match(fresh, /^\d{6}$/)
  assert.equal(
    (await deliver(c1.token, s.handoverCode === fresh ? wrong : s.handoverCode)).statusCode,
    400,
  ) // old code is dead
  assert.equal((await deliver(c1.token, fresh)).statusCode, 200)
  assert.equal((await call('POST', `/shipments/${s.id}/handover-code`, ana)).statusCode, 409) // already delivered
})
