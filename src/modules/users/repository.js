import { recordAudit } from '../audit/repository.js'

const conflict = (message) => Object.assign(new Error(message), { statusCode: 409 })
const notFound = () => Object.assign(new Error('Not found'), { statusCode: 404 })

export function usersAdminRepository({ tx }) {
  return {
    // Soft delete. Refused while the user still has shipments in flight.
    remove: (id, actor) =>
      tx(async (c) => {
        const { rows } = await c.query(
          'UPDATE users SET deleted_at = now() WHERE id = $1 AND deleted_at IS NULL RETURNING role',
          [id],
        )
        if (!rows[0]) throw notFound()
        const busy = await c.query(
          `SELECT 1 FROM shipments WHERE deleted_at IS NULL AND status NOT IN ('DELIVERED', 'CANCELLED', 'FAILED')
         AND (customer_id = $1 OR courier_id = $1) LIMIT 1`,
          [id],
        )
        if (busy.rowCount) throw conflict('User still has shipments in progress')
        if (rows[0].role === 'COURIER')
          await c.query('UPDATE couriers SET available = false WHERE user_id = $1', [id])
        await recordAudit(c, actor, 'USER_DELETED', 'User', id, { role: rows[0].role })
      }),
  }
}
