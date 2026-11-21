import { test } from 'node:test'
import assert from 'node:assert/strict'
import Stripe from 'stripe'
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
const WH = 'whsec_test'

// Stands in for Stripe: records what the app sends, never touches the network.
function fakeStripe() {
  const f = {
    sessions: [],
    refunds: [],
    expired: [],
    failExpire: null,
    failRefund: false,
    open: true,
  }
  f.client = {
    checkout: {
      sessions: {
        create: async (p) => {
          f.sessions.push(p)
          const id = `cs_${f.sessions.length}`
          return { id, url: `https://stripe.test/${id}` }
        },
        retrieve: async (id) => ({ id, status: f.open ? 'open' : 'expired' }),
        expire: async (id) => {
          if (f.failExpire) throw f.failExpire
          f.expired.push(id)
          return { id, status: 'expired' }
        },
      },
    },
    refunds: {
      create: async (p, o) => {
        if (f.failRefund) throw new Error('stripe down')
        f.refunds.push({ p, o })
        return { id: 're_1' }
      },
    },
  }
  return f
}

async function setup(t, opts = {}) {
  const fake = fakeStripe()
  const app = buildApp({
    databaseUrl: DB,
    jwtSecret: SECRET,
    stripeClient: fake.client,
    stripeWebhookSecret: WH,
    frontendUrl: 'https://shop.test',
    ...opts,
  })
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
    return { id: res.json().id, token: await login(email, 'password123') }
  }
  // Signed like Stripe does, over the exact bytes sent.
  const webhook = (event, { secret = WH, signature } = {}) => {
    const payload = JSON.stringify(event)
    const header = signature ?? Stripe.webhooks.generateTestHeaderString({ payload, secret })
    return app.inject({
      method: 'POST',
      url: '/payments/webhook',
      payload,
      headers: { 'content-type': 'application/json', 'stripe-signature': header },
    })
  }
  const auditCount = async (action) =>
    Number(
      (await app.db.query('SELECT count(*) FROM audit_logs WHERE action = $1', [action])).rows[0]
        .count,
    )
  const ship = async (token) => (await call('POST', '/shipments', token, SHIPMENT)).json()
  const checkout = (token, shipmentId) => call('POST', '/payments/checkout', token, { shipmentId })
  const event = (id, type, sessionId = 'cs_1', extra = {}) => ({
    id,
    object: 'event',
    type,
    data: { object: { id: sessionId, ...extra } },
  })
  return {
    app,
    fake,
    call,
    register,
    admin,
    newCourier,
    webhook,
    auditCount,
    ship,
    checkout,
    event,
  }
}

test('checkout: amount in cents, reuse open session, new one when expired, 409 when paid, others get 404', async (t) => {
  const { fake, call, register, admin, ship, checkout, event, webhook } = await setup(t)
  const ana = await register('ana@x.com')
  const bob = await register('bob@x.com')
  const s = await ship(ana)

  const res = await checkout(ana, s.id)
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().checkoutUrl, 'https://stripe.test/cs_1')
  assert.equal(res.json().status, 'PENDING')
  assert.equal(fake.sessions[0].line_items[0].price_data.unit_amount, 55000)
  assert.equal(fake.sessions[0].line_items[0].price_data.currency, 'usd')
  assert.ok(fake.sessions[0].success_url.startsWith('https://shop.test/'))
  assert.equal((await call('GET', `/shipments/${s.id}`, ana)).json().paymentStatus, 'PENDING')

  const again = await checkout(ana, s.id) // still open: same session, nothing new created
  assert.equal(again.json().paymentId, res.json().paymentId)
  assert.equal(fake.sessions.length, 1)

  fake.open = false // expired in Stripe: new session on the same payment row
  const renewed = await checkout(ana, s.id)
  assert.equal(renewed.json().paymentId, res.json().paymentId)
  assert.equal(renewed.json().checkoutUrl, 'https://stripe.test/cs_2')

  assert.equal((await checkout(bob, s.id)).statusCode, 404) // not yours
  assert.equal((await checkout(ana, 9999)).statusCode, 404)
  assert.equal((await checkout(admin, s.id)).statusCode, 403) // only customers pay
  assert.equal((await call('POST', '/payments/checkout', ana, {})).statusCode, 400)

  assert.equal(
    (
      await webhook(
        event('evt_1', 'checkout.session.completed', 'cs_2', { payment_intent: 'pi_1' }),
      )
    ).statusCode,
    200,
  )
  assert.equal((await checkout(ana, s.id)).statusCode, 409) // already paid
})

test('checkout: 503 when Stripe is not configured', async (t) => {
  const { register, ship, checkout } = await setup(t, { stripeClient: undefined })
  const ana = await register('ana@x.com')
  const res = await checkout(ana, (await ship(ana)).id)
  assert.equal(res.statusCode, 503)
  assert.equal(res.json().error, 'Online payment is not configured')
})

test('webhook: bad signature rejected, unconfigured secret is 503, JSON parsing elsewhere is unaffected', async (t) => {
  const { call, register, webhook, event, ship, checkout, app } = await setup(t)
  const ana = await register('ana@x.com') // JSON login/register work next to the raw-body webhook
  const s = await ship(ana)
  await checkout(ana, s.id)

  assert.equal(
    (await webhook(event('evt_1', 'checkout.session.completed'), { secret: 'whsec_wrong' }))
      .statusCode,
    400,
  )
  assert.equal(
    (await webhook(event('evt_1', 'checkout.session.completed'), { signature: 'garbage' }))
      .statusCode,
    400,
  )
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/payments/webhook',
        payload: '{}',
        headers: { 'content-type': 'application/json' },
      })
    ).statusCode,
    400,
  )
  assert.equal((await call('GET', `/shipments/${s.id}`, ana)).json().paymentStatus, 'PENDING') // nothing applied
  assert.equal(
    (await call('POST', '/auth/login', null, { email: 'ana@x.com', password: 'password123' }))
      .statusCode,
    200,
  )
  assert.equal((await call('POST', '/auth/login', null, { email: 'ana@x.com' })).statusCode, 400) // JSON schema validation still runs
})

test('webhook: 503 without secret', async (t) => {
  const { webhook, event } = await setup(t, { stripeWebhookSecret: undefined })
  assert.equal((await webhook(event('evt_1', 'checkout.session.completed'))).statusCode, 503)
})

test('webhook: marks PAID once (replay is idempotent); failed and expired mark FAILED; payments visibility', async (t) => {
  const { call, register, admin, webhook, event, ship, checkout, auditCount } = await setup(t)
  const ana = await register('ana@x.com')
  const bob = await register('bob@x.com')
  const s = await ship(ana)
  const { paymentId } = (await checkout(ana, s.id)).json()

  const done = event('evt_paid', 'checkout.session.completed', 'cs_1', { payment_intent: 'pi_1' })
  assert.equal((await webhook(done)).statusCode, 200)
  assert.equal((await webhook(done)).statusCode, 200) // Stripe retry
  assert.equal(await auditCount('PAYMENT_COMPLETED'), 1)
  assert.equal((await call('GET', `/shipments/${s.id}`, ana)).json().paymentStatus, 'PAID')
  const p = (await call('GET', `/payments/${paymentId}`, ana)).json()
  assert.equal(p.status, 'PAID')
  assert.ok(p.paidAt)

  assert.equal((await call('GET', `/payments/${paymentId}`, bob)).statusCode, 404)
  assert.equal((await call('GET', `/payments/${paymentId}`, admin)).statusCode, 200)
  assert.equal((await call('GET', '/payments', ana)).json().length, 1)
  assert.equal((await call('GET', '/payments', bob)).json().length, 0)
  assert.equal((await call('GET', '/payments?limit=1&offset=0', admin)).json().length, 1)
  assert.equal((await call('GET', '/payments?limit=0', admin)).statusCode, 400)

  // Failure path on a second shipment.
  const s2 = await ship(ana)
  const p2 = (await checkout(ana, s2.id)).json()
  assert.equal(p2.checkoutUrl, 'https://stripe.test/cs_2')
  assert.equal(
    (await webhook(event('evt_exp', 'checkout.session.expired', 'cs_2'))).statusCode,
    200,
  )
  assert.equal((await call('GET', `/payments/${p2.paymentId}`, ana)).json().status, 'FAILED')
  assert.equal((await call('GET', `/shipments/${s2.id}`, ana)).json().paymentStatus, 'FAILED')
  const retry = await checkout(ana, s2.id) // a failed payment can be retried on the same row
  assert.equal(retry.json().paymentId, p2.paymentId)
  assert.equal(retry.json().status, 'PENDING')
  assert.equal(
    (await webhook(event('evt_fail', 'checkout.session.async_payment_failed', 'cs_3'))).statusCode,
    200,
  )
  assert.equal((await call('GET', `/payments/${p2.paymentId}`, ana)).json().status, 'FAILED')
})

test('webhook: payment audit row is written by SYSTEM', async (t) => {
  const { app, register, webhook, event, ship, checkout } = await setup(t)
  const ana = await register('ana@x.com')
  await checkout(ana, (await ship(ana)).id)
  await webhook(event('evt_1', 'checkout.session.completed'))
  const row = (
    await app.db.query(
      "SELECT actor_role, actor_id FROM audit_logs WHERE action = 'PAYMENT_COMPLETED'",
    )
  ).rows[0]
  assert.deepEqual(row, { actor_role: 'SYSTEM', actor_id: null })
})

test('cancel: unpaid/pending payment becomes CANCELLED', async (t) => {
  const { call, register, ship, checkout, fake } = await setup(t)
  const ana = await register('ana@x.com')
  const s = await ship(ana)
  const { paymentId } = (await checkout(ana, s.id)).json()

  const res = await call('PATCH', `/shipments/${s.id}/status`, ana, { status: 'CANCELLED' })
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().paymentStatus, 'CANCELLED')
  assert.equal((await call('GET', `/payments/${paymentId}`, ana)).json().status, 'CANCELLED')
  assert.equal(fake.refunds.length, 0)
  assert.deepEqual(fake.expired, ['cs_1']) // the open session is closed so it can't be paid later
  assert.equal((await checkout(ana, s.id)).statusCode, 409) // cancelled shipments can't be paid
})

test('cancel: Stripe failing to expire the session blocks the cancel; an already-expired session does not', async (t) => {
  const { call, register, ship, checkout, fake } = await setup(t)
  const ana = await register('ana@x.com')
  const s = await ship(ana)
  await checkout(ana, s.id)

  fake.failExpire = new Error('stripe down')
  assert.equal(
    (await call('PATCH', `/shipments/${s.id}/status`, ana, { status: 'CANCELLED' })).statusCode,
    502,
  )
  assert.equal((await call('GET', `/shipments/${s.id}`, ana)).json().status, 'REQUESTED') // not cancelled

  fake.failExpire = Object.assign(new Error('Checkout Session is already expired'), {
    code: 'resource_missing',
  })
  assert.equal(
    (await call('PATCH', `/shipments/${s.id}/status`, ana, { status: 'CANCELLED' })).statusCode,
    200,
  )
})

test('cancel: paid payment is refunded once and marked REFUNDED', async (t) => {
  const { call, register, ship, checkout, webhook, event, fake, auditCount } = await setup(t)
  const ana = await register('ana@x.com')
  const s = await ship(ana)
  const { paymentId } = (await checkout(ana, s.id)).json()
  await webhook(event('evt_1', 'checkout.session.completed', 'cs_1', { payment_intent: 'pi_1' }))

  const res = await call('PATCH', `/shipments/${s.id}/status`, ana, { status: 'CANCELLED' })
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().paymentStatus, 'REFUNDED')
  assert.equal((await call('GET', `/payments/${paymentId}`, ana)).json().status, 'REFUNDED')
  assert.equal(fake.refunds.length, 1)
  assert.deepEqual(fake.refunds[0].p, { payment_intent: 'pi_1' })
  assert.deepEqual(fake.refunds[0].o, { idempotencyKey: `refund-shipment-${s.id}` })
  assert.equal(await auditCount('PAYMENT_REFUNDED'), 1)
})

test('cancel: Stripe refund failure is a 502 and the shipment is NOT cancelled', async (t) => {
  const { call, register, ship, checkout, webhook, event, fake } = await setup(t)
  const ana = await register('ana@x.com')
  const s = await ship(ana)
  const { paymentId } = (await checkout(ana, s.id)).json()
  await webhook(event('evt_1', 'checkout.session.completed', 'cs_1', { payment_intent: 'pi_1' }))

  fake.failRefund = true
  assert.equal(
    (await call('PATCH', `/shipments/${s.id}/status`, ana, { status: 'CANCELLED' })).statusCode,
    502,
  )
  const after = (await call('GET', `/shipments/${s.id}`, ana)).json()
  assert.equal(after.status, 'REQUESTED')
  assert.equal(after.paymentStatus, 'PAID')
  assert.equal((await call('GET', `/payments/${paymentId}`, ana)).json().status, 'PAID')

  fake.failRefund = false // retry works
  assert.equal(
    (await call('PATCH', `/shipments/${s.id}/status`, ana, { status: 'CANCELLED' })).statusCode,
    200,
  )
  assert.equal(fake.refunds.length, 1)
})

test('cash on delivery: courier confirming DELIVERED marks a PENDING payment PAID', async (t) => {
  const { call, register, admin, newCourier, ship, checkout, auditCount } = await setup(t)
  const ana = await register('ana@x.com')
  const c1 = await newCourier('c1@x.com')
  const s = await ship(ana)
  const { paymentId } = (await checkout(ana, s.id)).json()
  await call('POST', `/shipments/${s.id}/assign`, admin, { courierId: c1.id })
  const move = (status, extra) =>
    call('PATCH', `/shipments/${s.id}/status`, c1.token, { status, ...extra })
  for (const status of ['PICKED_UP', 'IN_TRANSIT', 'OUT_FOR_DELIVERY']) await move(status)
  assert.equal((await call('GET', `/payments/${paymentId}`, ana)).json().status, 'PENDING')

  const res = await move('DELIVERED', { handoverCode: s.handoverCode })
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().paymentStatus, 'PAID')
  const p = (await call('GET', `/payments/${paymentId}`, ana)).json()
  assert.equal(p.status, 'PAID')
  assert.ok(p.paidAt)
  assert.equal(await auditCount('PAYMENT_COMPLETED'), 1)
})
