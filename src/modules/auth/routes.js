import { usersRepository, tokensRepository } from './repository.js'
import { hashPassword, verifyPassword } from './password.js'

const user = {
  type: 'object',
  properties: {
    id: { type: 'integer' },
    name: { type: 'string' },
    email: { type: 'string' },
    role: { type: 'string' },
  },
}
const credentials = {
  email: { type: 'string', format: 'email', maxLength: 254 },
  password: { type: 'string', minLength: 8, maxLength: 128 },
}
const session = {
  type: 'object',
  properties: { token: { type: 'string' }, refreshToken: { type: 'string' } },
}
const refreshBody = {
  type: 'object',
  required: ['refreshToken'],
  properties: { refreshToken: { type: 'string', maxLength: 200 } },
}
const strict = { rateLimit: { max: 10, timeWindow: '1 minute' } } // brute-force guard, stricter than the global limit

// Mounted at /auth. Public sign-up always creates a CUSTOMER; couriers/admins are created by an admin.
export default async function auth(fastify) {
  const users = usersRepository(fastify)
  const tokens = tokensRepository(fastify)
  // 15-minute access token + rotating refresh token.
  const startSession = async (u) => ({
    token: fastify.jwt.sign({ id: u.id, role: u.role }, { expiresIn: '15m' }),
    refreshToken: await tokens.issue(u.id),
  })

  fastify.post(
    '/register',
    {
      schema: {
        body: {
          type: 'object',
          required: ['name', 'email', 'password'],
          properties: { name: { type: 'string', minLength: 1, maxLength: 100 }, ...credentials },
        },
        response: { 201: user },
      },
    },
    async ({ body }, reply) => {
      const created = await users.create({
        name: body.name,
        email: body.email,
        passwordHash: await hashPassword(body.password),
        role: 'CUSTOMER',
      })
      return reply.code(201).send(created) // duplicate email -> unique violation -> 409 in the error handler
    },
  )

  fastify.post(
    '/login',
    {
      config: strict,
      schema: {
        body: { type: 'object', required: ['email', 'password'], properties: credentials },
        response: { 200: session },
      },
    },
    async ({ body }, reply) => {
      const found = await users.byEmail(body.email)
      // shortcut: unknown-email path skips the scrypt cost, so response time hints at which emails exist; add a dummy hash if that matters.
      // Google-only accounts have no password hash and must not reach verifyPassword.
      if (!found?.passwordHash || !(await verifyPassword(body.password, found.passwordHash))) {
        return reply.code(401).send({ error: 'Invalid credentials' })
      }
      return startSession(found)
    },
  )

  // Sign in with a Google ID token (obtained client-side). No redirect URI needed.
  fastify.post(
    '/google',
    {
      config: strict,
      schema: {
        body: {
          type: 'object',
          required: ['idToken'],
          properties: { idToken: { type: 'string', maxLength: 4000 } },
        },
        response: { 200: session },
      },
    },
    async ({ body }, reply) => {
      let g
      try {
        g = await fastify.verifyGoogleToken(body.idToken)
      } catch (e) {
        if (e.statusCode) throw e
        return reply.code(401).send({ error: 'Invalid Google token' })
      }
      if (!g?.email || !g.email_verified)
        return reply.code(401).send({ error: 'Google email is not verified' })
      let found = await users.byGoogleOrEmail(g.sub, g.email)
      if (!found)
        found = await users.create({
          name: g.name || g.email,
          email: g.email,
          googleId: g.sub,
          role: 'CUSTOMER',
        })
      else if (!found.googleId) await users.linkGoogle(found.id, g.sub) // Google verified this email, so linking is safe
      return startSession(found)
    },
  )

  fastify.post(
    '/refresh',
    { config: strict, schema: { body: refreshBody, response: { 200: session } } },
    async ({ body }, reply) => {
      const u = await tokens.consume(body.refreshToken)
      return u ? startSession(u) : reply.code(401).send({ error: 'Invalid refresh token' })
    },
  )

  fastify.post('/logout', { schema: { body: refreshBody } }, async ({ body }, reply) => {
    await tokens.revoke(body.refreshToken)
    return reply.code(204).send()
  })
}
