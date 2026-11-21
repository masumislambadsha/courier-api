import { fileURLToPath } from 'node:url'
import Fastify from 'fastify'
import Redis from 'ioredis'
import autoload from '@fastify/autoload'
import helmet from '@fastify/helmet'
import rateLimit from '@fastify/rate-limit'
import store from './plugins/store.js'
import auth from './plugins/auth.js'
import google from './plugins/google.js'
import cache from './plugins/cache.js'
import stripe from './plugins/stripe.js'

export function buildApp({
  databaseUrl,
  jwtSecret,
  googleClientId,
  googleVerify,
  stripeSecretKey,
  stripeWebhookSecret,
  stripeCurrency,
  frontendUrl,
  stripeClient,
  redisUrl,
  redisPrefix = 'courier:',
  rateMax = 100,
  ...opts
} = {}) {
  const app = Fastify(opts)

  // Redis is optional and fail-open: down or absent means in-memory rate limits and cache misses, never an outage.
  const redis = redisUrl
    ? new Redis(redisUrl, {
        enableOfflineQueue: false,
        maxRetriesPerRequest: 1,
        retryStrategy: (n) => Math.min(n * 200, 5000),
      })
    : null
  redis?.on('error', () => {})
  // Give Redis a moment to connect so the first requests aren't unlimited; still fail-open if it never does.
  app.addHook('onReady', async () => {
    if (redis && redis.status !== 'ready')
      await Promise.race([
        new Promise((r) => redis.once('ready', r)),
        new Promise((r) => setTimeout(r, 2000).unref()),
      ])
  })
  app.addHook('onClose', async () => redis?.disconnect())

  app.register(helmet)
  app.register(rateLimit, {
    max: rateMax,
    timeWindow: '1 minute',
    ...(redis && { redis, skipOnError: true, nameSpace: `${redisPrefix}rl:` }),
  })
  app.register(cache, { redis, prefix: redisPrefix })
  app.register(store, { url: databaseUrl })
  app.register(auth, { secret: jwtSecret })
  app.register(google, { clientId: googleClientId, verify: googleVerify })
  app.register(stripe, {
    secretKey: stripeSecretKey,
    webhookSecret: stripeWebhookSecret,
    currency: stripeCurrency,
    frontendUrl,
    client: stripeClient,
  })
  // Every src/modules/<name>/routes.js becomes a feature mounted at /<name>.
  app.register(autoload, {
    dir: fileURLToPath(new URL('./modules', import.meta.url)),
    matchFilter: /routes\.js$/,
  })

  app.setErrorHandler((error, req, reply) => {
    if (error.validation)
      return reply.code(400).send({ error: 'Bad input', details: error.message })
    if (error.code === '23505') return reply.code(409).send({ error: 'Already exists' }) // Postgres unique violation
    const status = error.statusCode ?? 500
    if (status >= 500) {
      req.log.error(error)
      return reply.code(status).send({ error: 'Internal Server Error' }) // never leak internals
    }
    reply.code(status).send({ error: error.message })
  })

  return app
}
