import fp from 'fastify-plugin'
import jwt from '@fastify/jwt'

export default fp(async function auth(fastify, { secret }) {
  await fastify.register(jwt, { secret }) // no secret = startup error: fail fast
  // preHandler factory: auth() = any logged-in user, auth('ADMIN', ...) = those roles only.
  fastify.decorate('auth', (...roles) => async (req, reply) => {
    await req.jwtVerify()
    if (roles.length && !roles.includes(req.user.role))
      return reply.code(403).send({ error: 'Forbidden' })
  })
})
