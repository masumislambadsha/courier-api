// Mounted at /stats. Admin dashboard numbers, cached briefly (fail-open: no Redis = always fresh).
export default async function stats(fastify) {
  const TTL = 30

  fastify.get(
    '/',
    {
      preHandler: fastify.auth('ADMIN'),
      schema: {
        response: {
          200: {
            type: 'object',
            properties: {
              shipments: {
                type: 'object',
                properties: {
                  total: { type: 'integer' },
                  byStatus: { type: 'object', additionalProperties: { type: 'integer' } },
                },
              },
              couriers: {
                type: 'object',
                properties: { total: { type: 'integer' }, available: { type: 'integer' } },
              },
            },
          },
        },
      },
    },
    async () => {
      const hit = await fastify.cache.get('stats')
      if (hit) return hit
      const [byStatus, couriers] = await Promise.all([
        fastify.db.query(
          'SELECT status, count(*)::int AS n FROM shipments WHERE deleted_at IS NULL GROUP BY status',
        ),
        fastify.db.query(
          'SELECT count(*)::int AS total, count(*) FILTER (WHERE c.available)::int AS available FROM couriers c JOIN users u ON u.id = c.user_id WHERE u.deleted_at IS NULL',
        ),
      ])
      const result = {
        shipments: {
          total: byStatus.rows.reduce((sum, r) => sum + r.n, 0),
          byStatus: Object.fromEntries(byStatus.rows.map((r) => [r.status, r.n])),
        },
        couriers: couriers.rows[0],
      }
      await fastify.cache.set('stats', result, TTL)
      return result
    },
  )
}
