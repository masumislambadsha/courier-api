import { recordAudit } from '../audit/repository.js'
import { settleCancelledPayment, settleCodPayment } from '../payments/repository.js'

const COLS = `id, tracking_number AS "trackingNumber", customer_id AS "customerId", courier_id AS "courierId",
  sender_name AS "senderName", sender_phone AS "senderPhone", recipient_name AS "recipientName",
  recipient_phone AS "recipientPhone", origin, destination, distance_km AS "distanceKm", weight_kg AS "weightKg",
  package_type AS "packageType", pricing_tier AS "pricingTier", cost, payment_status AS "paymentStatus", status, created_at AS "createdAt"`

const conflict = (message) => Object.assign(new Error(message), { statusCode: 409 })
const RELEASES_COURIER = ['DELIVERED', 'FAILED', 'CANCELLED']
const addEvent = (c, shipmentId, status, location, description) =>
  c.query(
    'INSERT INTO tracking_events (shipment_id, status, location, description) VALUES ($1, $2, $3, $4)',
    [shipmentId, status, location ?? null, description ?? null],
  )

export function shipmentsRepository({ db, tx }) {
  const byId = async (id, c = db) =>
    (await c.query(`SELECT ${COLS} FROM shipments WHERE id = $1 AND deleted_at IS NULL`, [id]))
      .rows[0]

  return {
    find: (id) => byId(id),
    events: async (id) =>
      (
        await db.query(
          'SELECT status, location, description, created_at AS "createdAt" FROM tracking_events WHERE shipment_id = $1 ORDER BY id',
          [id],
        )
      ).rows,
    list: async (f) =>
      (
        await db.query(
          `SELECT ${COLS} FROM shipments
      WHERE deleted_at IS NULL AND ($1::int IS NULL OR customer_id = $1) AND ($2::int IS NULL OR courier_id = $2) AND ($3::text IS NULL OR status = $3)
      ORDER BY id DESC LIMIT $4 OFFSET $5`,
          [f.customerId ?? null, f.courierId ?? null, f.status ?? null, f.limit, f.offset],
        )
      ).rows,
    create: (s, actor) =>
      tx(async (c) => {
        const created = (
          await c.query(
            `INSERT INTO shipments
        (tracking_number, customer_id, sender_name, sender_phone, recipient_name, recipient_phone, origin, destination,
         distance_km, weight_kg, package_type, pricing_tier, cost, handover_hash)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING ${COLS}`,
            [
              s.trackingNumber,
              s.customerId,
              s.senderName,
              s.senderPhone,
              s.recipientName,
              s.recipientPhone,
              s.origin,
              s.destination,
              s.distanceKm,
              s.weightKg,
              s.packageType,
              s.pricingTier,
              s.cost,
              s.handoverHash,
            ],
          )
        ).rows[0]
        await addEvent(c, created.id, 'REQUESTED', s.origin, 'Shipment requested')
        await recordAudit(c, actor, 'SHIPMENT_CREATED', 'Shipment', created.id, {
          cost: created.cost,
        })
        return created
      }),
    changeStatus: (s, status, location, description, actor) =>
      tx(async (c) => {
        await c.query(
          "UPDATE shipments SET status = $1, courier_id = CASE WHEN $1 = 'REQUESTED' THEN NULL ELSE courier_id END WHERE id = $2",
          [status, s.id],
        )
        if (RELEASES_COURIER.includes(status) && s.courierId)
          await c.query('UPDATE couriers SET available = true WHERE user_id = $1', [s.courierId])
        await addEvent(c, s.id, status, location, description)
        await recordAudit(c, actor, 'STATUS_CHANGED', 'Shipment', s.id, {
          from: s.status,
          to: status,
        })
        if (status === 'CANCELLED') await settleCancelledPayment(c, s.id, actor)
        if (status === 'DELIVERED' && actor.role === 'COURIER')
          await settleCodPayment(c, s.id, actor)
        return byId(s.id, c)
      }),
    // Both claims are conditional UPDATEs in one transaction: concurrent assigns serialize on the row locks,
    // the loser re-checks the condition and gets 0 rows. A thrown conflict rolls back the other claim.
    assign: (shipmentId, courierId, actor) =>
      tx(async (c) => {
        // Courier first: an unknown id must fail here, not on the shipments foreign key (which would be a 500).
        if (
          (
            await c.query(
              'UPDATE couriers SET available = false WHERE user_id = $1 AND available',
              [courierId],
            )
          ).rowCount === 0
        )
          throw conflict('Courier is unavailable or does not exist')
        if (
          (
            await c.query(
              "UPDATE shipments SET courier_id = $1 WHERE id = $2 AND status = 'REQUESTED' AND courier_id IS NULL",
              [courierId, shipmentId],
            )
          ).rowCount === 0
        )
          throw conflict('Shipment is not awaiting a courier')
        await addEvent(c, shipmentId, 'REQUESTED', null, 'Courier assigned')
        await recordAudit(c, actor, 'COURIER_ASSIGNED', 'Shipment', shipmentId, { courierId })
        return byId(shipmentId, c)
      }),
    // Customer asks for a fresh code (e.g. lost it); also unlocks a code locked by wrong attempts.
    resetHandover: (id, hash) =>
      db.query(
        'UPDATE shipments SET handover_hash = $1, handover_attempts = 0 WHERE id = $2 AND deleted_at IS NULL',
        [hash, id],
      ),
    // Counts the attempt first, so wrong guesses are limited even when requests race. null = locked.
    takeHandoverAttempt: async (id) =>
      (
        await db.query(
          'UPDATE shipments SET handover_attempts = handover_attempts + 1 WHERE id = $1 AND handover_attempts < 5 RETURNING handover_hash AS hash',
          [id],
        )
      ).rows[0] ?? null,
    clearHandoverAttempts: (id) =>
      db.query('UPDATE shipments SET handover_attempts = 0 WHERE id = $1', [id]),
    // Soft delete: only before a courier is moving it.
    remove: (id, actor) =>
      tx(async (c) => {
        const res = await c.query(
          `UPDATE shipments SET deleted_at = now() WHERE id = $1 AND deleted_at IS NULL
        AND status IN ('REQUESTED', 'CANCELLED', 'FAILED') AND (status <> 'REQUESTED' OR courier_id IS NULL)`,
          [id],
        )
        if (res.rowCount === 0)
          throw conflict(
            'Shipment cannot be deleted while a courier is assigned or it is in transit',
          )
        await recordAudit(c, actor, 'SHIPMENT_DELETED', 'Shipment', id)
      }),
  }
}
