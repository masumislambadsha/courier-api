import { usersRepository } from '../auth/repository.js'
import { recordAudit } from '../audit/repository.js'

export function couriersRepository(fastify) {
  const { db, tx } = fastify
  const users = usersRepository(fastify)
  return {
    create: ({ name, email, passwordHash, vehicleType }, actor) =>
      tx(async (c) => {
        const user = await users.create({ name, email, passwordHash, role: 'COURIER' }, c)
        await c.query('INSERT INTO couriers (user_id, vehicle_type) VALUES ($1, $2)', [
          user.id,
          vehicleType,
        ])
        await recordAudit(c, actor, 'COURIER_CREATED', 'User', user.id)
        return { id: user.id, name, email, vehicleType, available: true }
      }),
    list: async ({ available, limit, offset }) =>
      (
        await db.query(
          `
      SELECT u.id, u.name, u.email, c.vehicle_type AS "vehicleType", c.available
      FROM couriers c JOIN users u ON u.id = c.user_id
      WHERE u.deleted_at IS NULL AND ($1::boolean IS NULL OR c.available = $1)
      ORDER BY u.id LIMIT $2 OFFSET $3`,
          [available ?? null, limit, offset],
        )
      ).rows,
  }
}
