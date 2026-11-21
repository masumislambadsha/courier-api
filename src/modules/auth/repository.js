import { createHash, randomBytes } from 'node:crypto'

const sha = (s) => createHash('sha256').update(s).digest('hex')

export function usersRepository({ db }) {
  return {
    // client = a transaction's client; defaults to the pool.
    create: async ({ name, email, passwordHash = null, googleId = null, role }, client = db) =>
      (
        await client.query(
          'INSERT INTO users (name, email, password_hash, google_id, role) VALUES ($1, $2, $3, $4, $5) RETURNING id, name, email, role',
          [name, email, passwordHash, googleId, role],
        )
      ).rows[0],
    byEmail: async (email) =>
      (
        await db.query(
          'SELECT id, name, email, role, password_hash AS "passwordHash" FROM users WHERE lower(email) = lower($1) AND deleted_at IS NULL',
          [email],
        )
      ).rows[0],
    byGoogleOrEmail: async (googleId, email) =>
      (
        await db.query(
          'SELECT id, name, email, role, google_id AS "googleId" FROM users WHERE (google_id = $1 OR lower(email) = lower($2)) AND deleted_at IS NULL',
          [googleId, email],
        )
      ).rows[0],
    linkGoogle: (id, googleId) =>
      db.query('UPDATE users SET google_id = $1 WHERE id = $2', [googleId, id]),
  }
}

export function tokensRepository({ db, tx }) {
  return {
    // Opaque random token; only its hash is stored, so a DB leak can't be replayed.
    issue: async (userId) => {
      const raw = randomBytes(32).toString('base64url')
      await db.query(
        "INSERT INTO refresh_tokens (token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '30 days')",
        [sha(raw), userId],
      )
      return raw
    },
    // Single use: returns the user and revokes the token. Replaying a spent token revokes every session of
    // that user (it means the token leaked). Deleted users are rejected.
    consume: (raw) =>
      tx(async (c) => {
        const { rows } = await c.query(
          `SELECT t.revoked_at, t.expires_at < now() AS expired, u.id, u.role, u.deleted_at
        FROM refresh_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = $1 FOR UPDATE OF t`,
          [sha(raw)],
        )
        const t = rows[0]
        if (!t) return null
        if (t.revoked_at) {
          await c.query(
            'UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL',
            [t.id],
          )
          return null
        }
        if (t.expired || t.deleted_at) return null
        await c.query('UPDATE refresh_tokens SET revoked_at = now() WHERE token_hash = $1', [
          sha(raw),
        ])
        return { id: t.id, role: t.role }
      }),
    revoke: (raw) =>
      db.query(
        'UPDATE refresh_tokens SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL',
        [sha(raw)],
      ),
  }
}
