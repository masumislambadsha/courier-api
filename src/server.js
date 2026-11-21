import { buildApp } from './app.js'

const {
  PORT = 3000,
  HOST = '0.0.0.0',
  LOG_LEVEL = 'info',
  DATABASE_URL,
  JWT_ACCESS_SECRET,
  GOOGLE_CLIENT_ID,
  REDIS_URL,
  STRIPE_SECRET_KEY,
  STRIPE_WEBHOOK_SECRET,
  STRIPE_CURRENCY,
  FRONTEND_URL,
} = process.env
if (!JWT_ACCESS_SECRET || JWT_ACCESS_SECRET.length < 32)
  throw new Error('JWT_ACCESS_SECRET must be set (32+ characters)')

const app = buildApp({
  databaseUrl: DATABASE_URL,
  jwtSecret: JWT_ACCESS_SECRET,
  googleClientId: GOOGLE_CLIENT_ID,
  stripeSecretKey: STRIPE_SECRET_KEY,
  stripeWebhookSecret: STRIPE_WEBHOOK_SECRET,
  stripeCurrency: STRIPE_CURRENCY,
  frontendUrl: FRONTEND_URL,
  redisUrl: REDIS_URL,
  trustProxy: true, // so rate limiting sees the real client IP behind a load balancer
  logger: { level: LOG_LEVEL, redact: ['req.headers.authorization', 'req.headers.cookie'] },
})

// Finish in-flight requests, close the DB, then exit.
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () =>
    app.close().then(
      () => process.exit(0),
      () => process.exit(1),
    ),
  )
}

await app.listen({ port: Number(PORT), host: HOST })
