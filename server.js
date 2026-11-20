// [1] ENTRY POINT. Notice: this file only starts the server. All real setup is in app.js,
// so tests can build the app without opening a port.
import { buildApp } from './app.js'

const app = buildApp({ logger: true }) // logger: true = built-in pino JSON logs, see them in your terminal

// listen() returns a promise in Fastify 5; no callback needed.
await app.listen({ port: 3000 })
