import { couriersRepository } from './repository.js'
import { hashPassword } from '../auth/password.js'

const courier = {
  type: 'object',
  properties: {
    id: { type: 'integer' },
    name: { type: 'string' },
    email: { type: 'string' },
    vehicleType: { type: 'string' },
    available: { type: 'boolean' },
  },
}

// Mounted at /couriers. Admin only.
export default async function couriers(fastify) {
  const repo = couriersRepository(fastify)
  const adminOnly = fastify.auth('ADMIN')

  fastify.post(
    '/',
    {
      preHandler: adminOnly,
      schema: {
        body: {
          type: 'object',
          required: ['name', 'email', 'password', 'vehicleType'],
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 100 },
            email: { type: 'string', format: 'email', maxLength: 254 },
            password: { type: 'string', minLength: 8, maxLength: 128 },
            vehicleType: { type: 'string', minLength: 1, maxLength: 50 },
          },
        },
        response: { 201: courier },
      },
    },
    async ({ body, user }, reply) => {
      return reply
        .code(201)
        .send(await repo.create({ ...body, passwordHash: await hashPassword(body.password) }, user))
    },
  )

  fastify.get(
    '/',
    {
      preHandler: adminOnly,
      schema: {
        querystring: {
          type: 'object',
          properties: {
            available: { type: 'boolean' },
            limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
            offset: { type: 'integer', minimum: 0, default: 0 },
          },
        },
        response: { 200: { type: 'array', items: courier } },
      },
    },
    async ({ query }) => repo.list(query),
  )
}
