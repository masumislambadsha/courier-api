// Mounted at /health (autoload prefixes by folder name). Also proves the DB answers.
export default async function health(fastify) {
  fastify.get('/', async () => {
    await fastify.db.query('SELECT 1')
    return { status: 'ok' }
  })
}
