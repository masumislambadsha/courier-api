import { usersAdminRepository } from './repository.js'

// Mounted at /users. Admin only.
export default async function users(fastify) {
  const repo = usersAdminRepository(fastify)
  fastify.delete(
    '/:id',
    {
      preHandler: fastify.auth('ADMIN'),
      schema: { params: { type: 'object', properties: { id: { type: 'integer' } } } },
    },
    async (req, reply) => {
      if (req.params.id === req.user.id)
        return reply.code(409).send({ error: 'You cannot delete yourself' })
      await repo.remove(req.params.id, req.user)
      return reply.code(204).send()
    },
  )
}
