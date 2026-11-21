import { recordAudit } from '../audit/repository.js'

const COLS = `p.id, p.shipment_id AS "shipmentId", p.amount, p.currency, p.status, p.stripe_session_url AS "checkoutUrl",
  p.paid_at AS "paidAt", p.created_at AS "createdAt"`

const setShipment = (c, id, status) =>
  c.query('UPDATE shipments SET payment_status = $1 WHERE id = $2', [status, id])

export function paymentsRepository({ db, tx }) {
  return {
    find: async (id) =>
      (
        await db.query(
          `SELECT ${COLS}, s.customer_id AS "customerId" FROM payments p JOIN shipments s ON s.id = p.shipment_id WHERE p.id = $1`,
          [id],
        )
      ).rows[0],
    list: async ({ customerId, limit, offset }) =>
      (
        await db.query(
          `SELECT ${COLS} FROM payments p JOIN shipments s ON s.id = p.shipment_id
      WHERE $1::int IS NULL OR s.customer_id = $1 ORDER BY p.id DESC LIMIT $2 OFFSET $3`,
          [customerId ?? null, limit, offset],
        )
      ).rows,
    // The row checkout works on: the live payment, or a FAILED one that gets retried in place.
    current: async (shipmentId) =>
      (
        await db.query(
          `SELECT id, status, stripe_session_id AS "sessionId", stripe_session_url AS "url" FROM payments
      WHERE shipment_id = $1 AND status IN ('UNPAID', 'PENDING', 'PAID', 'FAILED') ORDER BY id DESC LIMIT 1`,
          [shipmentId],
        )
      ).rows[0],
    // A concurrent double insert hits the partial unique index and surfaces as 409.
    startCheckout: (s, existing, session, currency, actor) =>
      tx(async (c) => {
        const row = existing
          ? await c.query(
              `UPDATE payments SET status = 'PENDING', stripe_session_id = $1, stripe_session_url = $2, stripe_payment_intent_id = NULL, paid_at = NULL
            WHERE id = $3 RETURNING id, status`,
              [session.id, session.url, existing.id],
            )
          : await c.query(
              `INSERT INTO payments (shipment_id, amount, currency, status, stripe_session_id, stripe_session_url)
            VALUES ($1, $2, $3, 'PENDING', $4, $5) RETURNING id, status`,
              [s.id, s.cost, currency, session.id, session.url],
            )
        await setShipment(c, s.id, 'PENDING')
        await recordAudit(c, actor, 'PAYMENT_INITIATED', 'Payment', row.rows[0].id, {
          amount: s.cost,
          sessionId: session.id,
        })
        return row.rows[0]
      }),
    // Idempotent: the event id is claimed in the same transaction as its effects, so a failure rolls the claim back
    // and Stripe's retry is processed, while a replay of a handled event is skipped.
    handleEvent: (event) =>
      tx(async (c) => {
        if (
          (
            await c.query('INSERT INTO stripe_events (id) VALUES ($1) ON CONFLICT DO NOTHING', [
              event.id,
            ])
          ).rowCount === 0
        )
          return
        const session = event.data.object
        if (event.type === 'checkout.session.completed') {
          const pi = typeof session.payment_intent === 'string' ? session.payment_intent : null
          const p = (
            await c.query(
              `UPDATE payments SET status = 'PAID', stripe_payment_intent_id = $2, paid_at = now()
          WHERE stripe_session_id = $1 AND status IN ('UNPAID', 'PENDING') RETURNING id, shipment_id`,
              [session.id, pi],
            )
          ).rows[0]
          if (!p) return
          await setShipment(c, p.shipment_id, 'PAID')
          await recordAudit(c, { role: 'SYSTEM' }, 'PAYMENT_COMPLETED', 'Payment', p.id, {
            sessionId: session.id,
            paymentIntentId: pi,
          })
        } else {
          // async_payment_failed / expired
          const p = (
            await c.query(
              "UPDATE payments SET status = 'FAILED' WHERE stripe_session_id = $1 AND status = 'PENDING' RETURNING shipment_id",
              [session.id],
            )
          ).rows[0]
          if (p) await setShipment(c, p.shipment_id, 'FAILED')
        }
      }),
  }
}

// Cancel pre-step, run BEFORE the status transaction so a Stripe failure leaves the shipment untouched (502).
// Paid -> refund (Stripe's idempotency key makes a retry after a later DB failure refund only once).
// Pending -> expire the open checkout session, otherwise the customer could still pay it and be charged with no record.
export async function refundPaid({ db, stripe }, shipmentId) {
  const p = (
    await db.query(
      `SELECT status, stripe_payment_intent_id AS pi, stripe_session_id AS "sessionId" FROM payments
    WHERE shipment_id = $1 AND status IN ('PENDING', 'PAID')`,
      [shipmentId],
    )
  ).rows[0]
  try {
    if (p?.status === 'PAID' && p.pi)
      await stripe.client.refunds.create(
        { payment_intent: p.pi },
        { idempotencyKey: `refund-shipment-${shipmentId}` },
      )
    // COD payments are only paid at delivery, which can't be cancelled, so a PAID row without a payment intent needs nothing.
    else if (p?.status === 'PENDING' && p.sessionId)
      await stripe.client.checkout.sessions.expire(p.sessionId)
  } catch (e) {
    if (
      p.status === 'PENDING' &&
      (e.code === 'resource_missing' || /expired|complete/i.test(e.message))
    )
      return // already closed
    throw Object.assign(new Error(`Stripe failed: ${e.message}`), { statusCode: 502 })
  }
}

// Call inside the cancel transaction. A PAID payment was refunded by refundPaid.
export async function settleCancelledPayment(c, shipmentId, actor) {
  const p = (
    await c.query(
      `UPDATE payments SET status = CASE WHEN status = 'PAID' THEN 'REFUNDED' ELSE 'CANCELLED' END
    WHERE shipment_id = $1 AND status IN ('UNPAID', 'PENDING', 'PAID') RETURNING id, status`,
      [shipmentId],
    )
  ).rows[0]
  if (!p) return
  await setShipment(c, shipmentId, p.status)
  if (p.status === 'REFUNDED') await recordAudit(c, actor, 'PAYMENT_REFUNDED', 'Payment', p.id)
}

// Cash on delivery: the courier collected the money when they handed the parcel over.
export async function settleCodPayment(c, shipmentId, actor) {
  const p = (
    await c.query(
      "UPDATE payments SET status = 'PAID', paid_at = now() WHERE shipment_id = $1 AND status = 'PENDING' RETURNING id",
      [shipmentId],
    )
  ).rows[0]
  if (!p) return
  await setShipment(c, shipmentId, 'PAID')
  await recordAudit(c, actor, 'PAYMENT_COMPLETED', 'Payment', p.id, { method: 'COD' })
}
