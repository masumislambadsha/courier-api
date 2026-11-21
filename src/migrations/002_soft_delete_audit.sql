ALTER TABLE users ADD COLUMN deleted_at TIMESTAMPTZ;
ALTER TABLE shipments ADD COLUMN deleted_at TIMESTAMPTZ;

-- A deleted user's email can be registered again.
DROP INDEX users_email;
CREATE UNIQUE INDEX users_email ON users (lower(email)) WHERE deleted_at IS NULL;

CREATE TABLE audit_logs (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_id INTEGER,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id INTEGER,
  details JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX audit_logs_action ON audit_logs(action);
CREATE INDEX audit_logs_created ON audit_logs(created_at DESC);
