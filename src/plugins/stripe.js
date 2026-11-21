import fp from 'fastify-plugin'
import Stripe from 'stripe'

// client is injectable so tests never touch the network; null client = checkout answers 503.
// Webhook verification is local crypto, so it works without a secret key.
export default fp(async function stripe(
  fastify,
  { secretKey, webhookSecret, currency = 'usd', frontendUrl = 'http://localhost:3000', client },
) {
  fastify.decorate('stripe', {
    client: client ?? (secretKey ? new Stripe(secretKey) : null),
    webhooks: Stripe.webhooks,
    webhookSecret,
    currency,
    frontendUrl,
  })
})
