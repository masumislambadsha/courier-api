import { shipmentsRepository } from './repository.js'
import { refundPaid } from '../payments/repository.js'
import {
  PACKAGE_TYPES,
  PRICING_TIERS,
  STATUSES,
  calculateCost,
  canSee,
  canTransition,
  codeMatches,
  hashCode,
  mayChangeStatus,
  newHandoverCode,
  newTrackingNumber,
} from './rules.js'

const shipment = {
  type: 'object',
  properties: {
    id: { type: 'integer' },
    trackingNumber: { type: 'string' },
    customerId: { type: 'integer' },
    courierId: { type: ['integer', 'null'] },
    senderName: { type: 'string' },
    senderPhone: { type: 'string' },
    recipientName: { type: 'string' },
    recipientPhone: { type: 'string' },
    origin: { type: 'string' },
    destination: { type: 'string' },
    distanceKm: { type: 'number' },
    weightKg: { type: 'number' },
    packageType: { type: 'string' },
    pricingTier: { type: 'string' },
    cost: { type: 'number' },
    paymentStatus: { type: 'string' },
    status: { type: 'string' },
    createdAt: { type: 'string', format: 'date-time' },
  },
}
// The plain handover code is shown only when it is created or regenerated, to the customer.
const withCode = {
  ...shipment,
  properties: { ...shipment.properties, handoverCode: { type: 'string' } },
}
const idParams = { type: 'object', properties: { id: { type: 'integer' } } }
const text = { type: 'string', minLength: 1, maxLength: 200 }
const notFound = (reply) => reply.code(404).send({ error: 'Not found' })

// Mounted at /shipments.
export default async function shipments(fastify) {
  const repo = shipmentsRepository(fastify)

  // 404 (not 403) for shipments the caller can't see, so ids can't be probed.
  const visible = async (req, reply) => {
    const s = await repo.find(req.params.id)
    return s && canSee(req.user, s) ? s : (notFound(reply), null)
  }

  fastify.post(
    '/',
    {
      preHandler: fastify.auth('CUSTOMER'),
      schema: {
        body: {
          type: 'object',
          required: [
            'senderName',
            'senderPhone',
            'recipientName',
            'recipientPhone',
            'origin',
            'destination',
            'distanceKm',
            'weightKg',
            'packageType',
          ],
          properties: {
            senderName: text,
            senderPhone: text,
            recipientName: text,
            recipientPhone: text,
            origin: text,
            destination: text,
            distanceKm: { type: 'number', exclusiveMinimum: 0, maximum: 20000 },
            weightKg: { type: 'number', exclusiveMinimum: 0, maximum: 1000 },
            packageType: { enum: PACKAGE_TYPES },
            pricingTier: { enum: PRICING_TIERS, default: 'STANDARD' },
          },
        },
        response: { 201: withCode },
      },
    },
    async ({ body, user }, reply) => {
      const handoverCode = newHandoverCode()
      const created = await repo.create(
        {
          ...body,
          customerId: user.id,
          trackingNumber: newTrackingNumber(),
          cost: calculateCost(body),
          handoverHash: hashCode(handoverCode),
        },
        user,
      )
      return reply.code(201).send({ ...created, handoverCode })
    },
  )

  fastify.get(
    '/',
    {
      preHandler: fastify.auth(),
      schema: {
        querystring: {
          type: 'object',
          properties: {
            status: { enum: STATUSES },
            limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
            offset: { type: 'integer', minimum: 0, default: 0 },
          },
        },
        response: { 200: { type: 'array', items: shipment } },
      },
    },
    async ({ query, user }) =>
      repo.list({
        ...query,
        customerId: user.role === 'CUSTOMER' ? user.id : null,
        courierId: user.role === 'COURIER' ? user.id : null,
      }),
  )

  fastify.get(
    '/:id',
    { preHandler: fastify.auth(), schema: { params: idParams, response: { 200: shipment } } },
    async (req, reply) => (await visible(req, reply)) ?? reply,
  )

  fastify.get(
    '/:id/tracking',
    {
      preHandler: fastify.auth(),
      schema: {
        params: idParams,
        response: {
          200: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                status: { type: 'string' },
                location: { type: ['string', 'null'] },
                description: { type: ['string', 'null'] },
                createdAt: { type: 'string', format: 'date-time' },
              },
            },
          },
        },
      },
    },
    async (req, reply) => ((await visible(req, reply)) ? repo.events(req.params.id) : reply),
  )

  fastify.patch(
    '/:id/status',
    {
      preHandler: fastify.auth(),
      schema: {
        params: idParams,
        body: {
          type: 'object',
          required: ['status'],
          properties: {
            status: { enum: STATUSES },
            location: text,
            description: { type: 'string', maxLength: 500 },
            handoverCode: { type: 'string', pattern: '^[0-9]{6}$' },
          },
        },
        response: { 200: shipment },
      },
    },
    async (req, reply) => {
      const s = await visible(req, reply)
      if (!s) return reply
      const { status, location, description, handoverCode } = req.body
      if (!mayChangeStatus(req.user, s, status)) return reply.code(403).send({ error: 'Forbidden' })
      if (!canTransition(s.status, status))
        return reply.code(409).send({ error: `Cannot move from ${s.status} to ${status}` })
      if (s.status === 'REQUESTED' && status === 'PICKED_UP' && !s.courierId)
        return reply.code(409).send({ error: 'Assign a courier first' })
      // A courier proves the handover with the code the recipient holds. Admins can override.
      if (status === 'DELIVERED' && req.user.role === 'COURIER') {
        if (!handoverCode)
          return reply.code(400).send({ error: 'handoverCode is required to confirm delivery' })
        const attempt = await repo.takeHandoverAttempt(s.id)
        if (!attempt)
          return reply
            .code(429)
            .send({ error: 'Too many wrong codes. Ask the customer for a new code.' })
        if (!codeMatches(handoverCode, attempt.hash))
          return reply.code(400).send({ error: 'Invalid handover code' })
        await repo.clearHandoverAttempts(s.id)
      }
      if (status === 'CANCELLED') await refundPaid(fastify, s.id) // Stripe first: if it fails, 502 and nothing is cancelled
      return repo.changeStatus(s, status, location, description, req.user)
    },
  )

  // Customer asks for a fresh handover code (lost it, or it got locked).
  fastify.post(
    '/:id/handover-code',
    {
      preHandler: fastify.auth('CUSTOMER'),
      schema: {
        params: idParams,
        response: { 200: { type: 'object', properties: { handoverCode: { type: 'string' } } } },
      },
    },
    async (req, reply) => {
      const s = await visible(req, reply)
      if (!s) return reply
      if (['DELIVERED', 'CANCELLED'].includes(s.status))
        return reply.code(409).send({ error: `Shipment is ${s.status}` })
      const handoverCode = newHandoverCode()
      await repo.resetHandover(s.id, hashCode(handoverCode))
      return { handoverCode }
    },
  )

  fastify.delete(
    '/:id',
    { preHandler: fastify.auth('CUSTOMER', 'ADMIN'), schema: { params: idParams } },
    async (req, reply) => {
      const s = await visible(req, reply)
      if (!s) return reply
      if (req.user.role !== 'ADMIN' && s.customerId !== req.user.id)
        return reply.code(403).send({ error: 'Forbidden' })
      await repo.remove(s.id, req.user)
      return reply.code(204).send()
    },
  )

  fastify.post(
    '/:id/assign',
    {
      preHandler: fastify.auth('ADMIN'),
      schema: {
        params: idParams,
        body: {
          type: 'object',
          required: ['courierId'],
          properties: { courierId: { type: 'integer' } },
        },
        response: { 200: shipment },
      },
    },
    async (req, reply) =>
      (await repo.find(req.params.id))
        ? repo.assign(req.params.id, req.body.courierId, req.user)
        : notFound(reply),
  )
}
