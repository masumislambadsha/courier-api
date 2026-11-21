// Call inside the same transaction as the action it records, so the log can't disagree with reality.
// actor = JWT payload { id, role }, or { role: 'SYSTEM' } for webhooks.
export const recordAudit = (client, actor, action, resourceType, resourceId, details = null) =>
  client.query(
    'INSERT INTO audit_logs (actor_id, actor_role, action, resource_type, resource_id, details) VALUES ($1, $2, $3, $4, $5, $6)',
    [actor.id ?? null, actor.role, action, resourceType, resourceId, details],
  )

export function auditRepository({ db }) {
  return {
    list: async ({ action, limit, offset }) =>
      (
        await db.query(
          `
      SELECT id, actor_id AS "actorId", actor_role AS "actorRole", action, resource_type AS "resourceType",
             resource_id AS "resourceId", details, created_at AS "createdAt"
      FROM audit_logs WHERE ($1::text IS NULL OR action = $1)
      ORDER BY id DESC LIMIT $2 OFFSET $3`,
          [action ?? null, limit, offset],
        )
      ).rows,
  }
}
