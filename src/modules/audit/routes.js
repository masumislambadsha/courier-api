import { auditRepository } from './repository.js'

// Mounted at /audit. Admin only.
export default async function audit(fastify) {
  const repo = auditRepository(fastify)
  fastify.get(
    '/',
    {
      preHandler: fastify.auth('ADMIN'),
      schema: {
        querystring: {
          type: 'object',
          properties: {
            action: { type: 'string', maxLength: 50 },
            limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
            offset: { type: 'integer', minimum: 0, default: 0 },
          },
        },
        response: {
          200: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'integer' },
                actorId: { type: ['integer', 'null'] },
                actorRole: { type: 'string' },
                action: { type: 'string' },
                resourceType: { type: 'string' },
                resourceId: { type: ['integer', 'null'] },
                details: { type: ['object', 'null'], additionalProperties: true },
                createdAt: { type: 'string', format: 'date-time' },
              },
            },
          },
        },
      },
    },
    async ({ query }) => repo.list(query),
  )
}
