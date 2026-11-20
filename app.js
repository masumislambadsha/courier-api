// [2] APP FACTORY (+ [6] hooks & error handler at the bottom). Notice:
//  - Fastify() creates the instance; everything hangs off it.
//  - register() loads a plugin. Plugins load in order, and each gets its own "encapsulated" scope.
//  - The prefix option puts all of a plugin's routes under a URL prefix.
import Fastify from 'fastify'
import store from './plugins/store.js'
import health from './routes/health.js'
import notes from './routes/notes.js'

export function buildApp(opts = {}) {
  const app = Fastify(opts)

  app.register(store)                        // [4] adds app.notes
  app.register(health)                       // [3] GET /health
  app.register(notes, { prefix: '/notes' })  // [5] /notes/...

  // [6] HOOK: runs on every request, before the handler. Lifecycle: onRequest -> validation -> handler -> onResponse.
  app.addHook('onResponse', async (req, reply) => {
    req.log.info(`${req.method} ${req.url} -> ${reply.statusCode} in ${Math.round(reply.elapsedTime)}ms`)
  })

  // [6] ERROR HANDLER: schema validation failures arrive here with error.validation set.
  app.setErrorHandler((error, req, reply) => {
    if (error.validation) return reply.code(400).send({ error: 'Bad input', details: error.message })
    req.log.error(error)
    reply.code(error.statusCode ?? 500).send({ error: error.message })
  })

  return app
}
