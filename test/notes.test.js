// [7] TESTING. Notice: app.inject() fakes an HTTP request in-process. No port, no fetch, no supertest.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../app.js'

test('create, fetch, search, validate, 404', async (t) => {
  const app = buildApp() // no logger = quiet tests
  t.after(() => app.close())

  const created = await app.inject({ method: 'POST', url: '/notes', payload: { text: 'hello fastify' } })
  assert.equal(created.statusCode, 201)
  assert.deepEqual(created.json(), { id: 1, text: 'hello fastify' }) // 'internal' was stripped

  assert.equal((await app.inject('/notes/1')).json().text, 'hello fastify')
  assert.equal((await app.inject('/notes?q=fast')).json().length, 1)
  assert.equal((await app.inject('/notes?q=nope')).json().length, 0)

  const bad = await app.inject({ method: 'POST', url: '/notes', payload: {} })
  assert.equal(bad.statusCode, 400)

  assert.equal((await app.inject('/notes/999')).statusCode, 404)
  assert.equal((await app.inject('/health')).statusCode, 200)
})
