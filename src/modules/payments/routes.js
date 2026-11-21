import { paymentsRepository } from './repository.js'
import { shipmentsRepository } from '../shipments/repository.js'

const payment = {
  type: 'object',
  properties: {
    id: { type: 'integer' },
    shipmentId: { type: 'integer' },
    amount: { type: 'number' },
    currency: { type: 'string' },
    status: { type: 'string' },
    checkoutUrl: { type: ['string', 'null'] },
    paidAt: { type: ['string', 'null'], format: 'date-time' },
    createdAt: { type: 'string', format: 'date-time' },
  },
}
const notFound = (reply) => reply.code(404).send({ error: 'Not found' })
const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode })

// Mounted at /payments.
export default async function payments(fastify) {
  const repo = paymentsRepository(fastify)
  const shipments = shipmentsRepository(fastify)
  const { stripe } = fastify

  fastify.post(
    '/checkout',
    {
      preHandler: fastify.auth('CUSTOMER'),
      schema: {
        body: {
          type: 'object',
          required: ['shipmentId'],
          properties: { shipmentId: { type: 'integer' } },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              paymentId: { type: 'integer' },
              checkoutUrl: { type: 'string' },
              status: { type: 'string' },
            },
          },
        },
      },
    },
    async ({ body, user }, reply) => {
      const s = await shipments.find(body.shipmentId)
      if (!s || s.customerId !== user.id) return notFound(reply)
      if (s.paymentStatus === 'PAID') throw fail(409, 'This shipment has already been paid')
      if (s.status === 'CANCELLED') throw fail(409, 'Shipment is cancelled')
      if (!stripe.client) return reply.code(503).send({ error: 'Online payment is not configured' }) // sent directly: the error handler hides 5xx messages
      const existing = await repo.current(s.id)
      if (existing?.status === 'PAID') throw fail(409, 'This shipment has already been paid')
      // Reuse a pending session only while Stripe still considers it open (they expire after 24h).
      if (
        existing?.status === 'PENDING' &&
        (await stripe.client.checkout.sessions.retrieve(existing.sessionId).then(
          (x) => x.status === 'open',
          () => false,
        ))
      ) {
        return { paymentId: existing.id, checkoutUrl: existing.url, status: existing.status }
      }
      const session = await stripe.client.checkout.sessions.create({
        mode: 'payment',
        line_items: [
          {
            price_data: {
              currency: stripe.currency,
              product_data: { name: `Shipment ${s.trackingNumber}` },
              unit_amount: Math.round(s.cost * 100),
            },
            quantity: 1,
          },
        ],
        success_url: `${stripe.frontendUrl}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${stripe.frontendUrl}/payment/cancel`,
        metadata: { shipmentId: String(s.id) },
      })
      const p = await repo.startCheckout(s, existing, session, stripe.currency, user)
      return { paymentId: p.id, checkoutUrl: session.url, status: p.status }
    },
  )

  fastify.get(
    '/',
    {
      preHandler: fastify.auth('CUSTOMER', 'ADMIN'),
      schema: {
        querystring: {
          type: 'object',
          properties: {
            limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
            offset: { type: 'integer', minimum: 0, default: 0 },
          },
        },
        response: { 200: { type: 'array', items: payment } },
      },
    },
    async ({ query, user }) =>
      repo.list({ ...query, customerId: user.role === 'CUSTOMER' ? user.id : null }),
  )

  fastify.get(
    '/:id',
    {
      preHandler: fastify.auth('CUSTOMER', 'ADMIN'),
      schema: {
        params: { type: 'object', properties: { id: { type: 'integer' } } },
        response: { 200: payment },
      },
    },
    async (req, reply) => {
      const p = await repo.find(req.params.id)
      return p && (req.user.role === 'ADMIN' || p.customerId === req.user.id) ? p : notFound(reply)
    },
  )

  // Own scope: its JSON parser hands over the raw bytes the signature is computed over; the rest of the app is untouched.
  fastify.register(async (scope) => {
    scope.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) =>
      done(null, body),
    )
    scope.post('/webhook', { config: { rateLimit: false } }, async (req, reply) => {
      if (!stripe.webhookSecret)
        return reply.code(503).send({ error: 'Stripe webhook secret is not configured' })
      let event
      try {
        event = stripe.webhooks.constructEvent(
          req.body,
          req.headers['stripe-signature'],
          stripe.webhookSecret,
        )
      } catch {
        return reply.code(400).send({ error: 'Invalid Stripe signature' })
      }
      if (
        [
          'checkout.session.completed',
          'checkout.session.async_payment_failed',
          'checkout.session.expired',
        ].includes(event.type)
      )
        await repo.handleEvent(event)
      return { received: true }
    })
  })
}
