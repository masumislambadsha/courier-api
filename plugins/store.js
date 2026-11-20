// [4] DECORATOR + fastify-plugin. Notice:
//  - decorate() attaches shared state/functions to the Fastify instance (here: fastify.notes).
//  - By default a plugin's changes are hidden from sibling plugins (encapsulation).
//    Wrapping with fp() opts out, so routes/notes.js can see fastify.notes.
//    Try removing fp() and watch /notes crash: that teaches encapsulation better than reading about it.
import fp from 'fastify-plugin'

export default fp(async function store(fastify) {
  fastify.decorate('notes', new Map()) // id -> { id, text }
})
