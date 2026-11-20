// [3] THE SIMPLEST ROUTE. Notice:
//  - A plugin is just an async function (fastify, options).
//  - A handler returns a value; Fastify serializes it to JSON and sends it with 200. No res.send needed.
export default async function health(fastify) {
  fastify.get('/health', async () => ({ status: 'ok' }))
}
