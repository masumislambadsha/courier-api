import fp from 'fastify-plugin'

// Fail-open JSON cache: with no Redis, or Redis down, get() misses and set() does nothing.
export default fp(async function cache(fastify, { redis, prefix }) {
  fastify.decorate('cache', {
    async get(key) {
      if (!redis) return null
      try {
        const v = await redis.get(prefix + key)
        return v ? JSON.parse(v) : null
      } catch {
        return null
      }
    },
    async set(key, value, ttlSeconds) {
      if (!redis) return
      try {
        await redis.set(prefix + key, JSON.stringify(value), 'EX', ttlSeconds)
      } catch {
        /* fail open */
      }
    },
  })
})
