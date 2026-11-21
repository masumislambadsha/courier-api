import fp from 'fastify-plugin'
import { OAuth2Client } from 'google-auth-library'

// verify(idToken) -> Google payload; injectable so tests never touch the network.
export default fp(async function google(fastify, { clientId, verify }) {
  const client = clientId ? new OAuth2Client() : null
  fastify.decorate(
    'verifyGoogleToken',
    verify ??
      (async (idToken) => {
        if (!client)
          throw Object.assign(new Error('Google login is not configured'), { statusCode: 503 })
        return (await client.verifyIdToken({ idToken, audience: clientId })).getPayload()
      }),
  )
})
