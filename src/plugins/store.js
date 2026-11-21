// Postgres via pg. fp() so modules can see fastify.db (pool) and fastify.tx (transaction helper).
import fp from 'fastify-plugin'
import pg from 'pg'
import { readdirSync, readFileSync } from 'node:fs'

const migrations = new URL('../migrations/', import.meta.url)

export default fp(async function store(fastify, { url }) {
  if (!url) throw new Error('DATABASE_URL is required')
  const db = new pg.Pool({ connectionString: url })

  // Run fn(client) atomically; any throw rolls everything back.
  const tx = async (fn) => {
    const client = await db.connect()
    try {
      await client.query('BEGIN')
      const result = await fn(client)
      await client.query('COMMIT')
      return result
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {})
      throw e
    } finally {
      client.release()
    }
  }

  // Numbered .sql files, each applied once and recorded; the advisory lock makes concurrent boots safe.
  await tx(async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(727)')
    await c.query('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY)')
    const done = new Set(
      (await c.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name),
    )
    for (const f of readdirSync(migrations)
      .filter((n) => n.endsWith('.sql'))
      .sort()) {
      if (done.has(f)) continue
      await c.query(readFileSync(new URL(f, migrations), 'utf8'))
      await c.query('INSERT INTO schema_migrations (name) VALUES ($1)', [f])
    }
  })

  fastify.decorate('db', db)
  fastify.decorate('tx', tx)
  fastify.addHook('onClose', async () => db.end())
})
