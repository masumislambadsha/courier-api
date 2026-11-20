// [5] REAL ROUTES WITH SCHEMAS. Notice:
//  - schema.body is validated BEFORE your handler runs; bad input never reaches your code (-> 400).
//  - schema.response is used to serialize output fast, and it strips fields not listed (try adding a secret field).
//  - params/querystring are validated and coerced too (id arrives as a string, query values are typed per schema).
//  - reply.code(n).send(x) is how you set a non-200 status.
const note = {
  type: 'object',
  properties: { id: { type: 'integer' }, text: { type: 'string' } },
}

let nextId = 1

export default async function notes(fastify) {
  fastify.post('/', {
    schema: {
      body: {
        type: 'object',
        required: ['text'],
        properties: { text: { type: 'string', minLength: 1 } },
      },
      response: { 201: note },
    },
  }, async (req, reply) => {
    const created = { id: nextId++, text: req.body.text, internal: 'stripped by response schema' }
    fastify.notes.set(created.id, created)
    return reply.code(201).send(created)
  })

  fastify.get('/', {
    schema: {
      querystring: { type: 'object', properties: { q: { type: 'string' } } },
      response: { 200: { type: 'array', items: note } },
    },
  }, async (req) => {
    const all = [...fastify.notes.values()]
    return req.query.q ? all.filter((n) => n.text.includes(req.query.q)) : all
  })

  fastify.get('/:id', {
    schema: {
      params: { type: 'object', properties: { id: { type: 'integer' } } },
      response: { 200: note },
    },
  }, async (req, reply) => {
    const found = fastify.notes.get(req.params.id)
    return found ?? reply.code(404).send({ error: 'Not found' })
  })
}
