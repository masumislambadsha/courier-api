import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import Redis from 'ioredis'
import { buildApp } from '../src/app.js'
import { usersRepository } from '../src/modules/auth/repository.js'
import { hashPassword } from '../src/modules/auth/password.js'

const DB = process.env.TEST_DATABASE_URL
const SECRET = 'test-secret-test-secret-test-secret'
const REDIS = process.env.REDIS_URL ?? 'redis://localhost:6379'

// Each test gets its own key prefix, and removes its keys afterwards.
async function app(t, opts) {
  const prefix = `test:${randomUUID()}:`
  const a = buildApp({ databaseUrl: DB, jwtSecret: SECRET, redisPrefix: prefix, ...opts })
  t.after(async () => {
    await a.close()
    const r = new Redis(REDIS)
    const keys = await r.keys(`${prefix}*`)
    if (keys.length) await r.del(keys)
    r.disconnect()
  })
  await a.ready()
  return a
}

test('rate limit counters live in Redis', async (t) => {
  const a = await app(t, { redisUrl: REDIS, rateMax: 2 })
  const codes = []
  for (let i = 0; i < 3; i++) codes.push((await a.inject('/health')).statusCode)
  assert.deepEqual(codes, [200, 200, 429])
})

test('Redis down: app fails open (requests still served, no rate limit)', async (t) => {
  const a = await app(t, { redisUrl: 'redis://127.0.0.1:1', rateMax: 2 }) // nothing listens on port 1
  const codes = []
  for (let i = 0; i < 4; i++) codes.push((await a.inject('/health')).statusCode)
  assert.deepEqual(codes, [200, 200, 200, 200])
})

test('stats are cached with Redis and always fresh without it', async (t) => {
  const SHIPMENT = {
    senderName: 'A',
    senderPhone: '1',
    recipientName: 'B',
    recipientPhone: '2',
    origin: 'X',
    destination: 'Y',
    distanceKm: 10,
    weightKg: 1,
    packageType: 'PARCEL',
  }
  for (const redisUrl of [REDIS, undefined]) {
    const a = await app(t, { redisUrl })
    const { rows } = await a.db.query(
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'schema_migrations'",
    )
    await a.db.query(`TRUNCATE ${rows.map((r) => r.tablename).join(', ')} RESTART IDENTITY CASCADE`)
    const users = usersRepository(a)
    await users.create({
      name: 'Admin',
      email: 'admin@x.com',
      passwordHash: await hashPassword('Admin@1234'),
      role: 'ADMIN',
    })
    const call = (method, url, token, payload) =>
      a.inject({ method, url, payload, headers: token ? { authorization: `Bearer ${token}` } : {} })
    const admin = (
      await call('POST', '/auth/login', null, { email: 'admin@x.com', password: 'Admin@1234' })
    ).json().token
    await call('POST', '/auth/register', null, {
      name: 'Ana',
      email: 'ana@x.com',
      password: 'password123',
    })
    const ana = (
      await call('POST', '/auth/login', null, { email: 'ana@x.com', password: 'password123' })
    ).json().token

    await call('POST', '/shipments', ana, SHIPMENT)
    const first = (await call('GET', '/stats', admin)).json()
    assert.equal(first.shipments.total, 1)
    assert.equal(first.shipments.byStatus.REQUESTED, 1)
    await call('POST', '/shipments', ana, SHIPMENT)
    const second = (await call('GET', '/stats', admin)).json()
    assert.equal(second.shipments.total, redisUrl ? 1 : 2, redisUrl ? 'served from cache' : 'fresh')
    assert.equal((await call('GET', '/stats', ana)).statusCode, 403)
  }
})
