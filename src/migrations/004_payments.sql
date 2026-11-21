CREATE TABLE payments (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  shipment_id INTEGER NOT NULL REFERENCES shipments(id),
  amount DOUBLE PRECISION NOT NULL,
  currency TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'UNPAID' CHECK (status IN ('UNPAID', 'PENDING', 'PAID', 'FAILED', 'CANCELLED', 'REFUNDED')),
  stripe_session_id TEXT,
  stripe_session_url TEXT,
  stripe_payment_intent_id TEXT,
  paid_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- One live payment per shipment; FAILED/CANCELLED/REFUNDED rows are history.
CREATE UNIQUE INDEX payments_active_shipment ON payments(shipment_id) WHERE status IN ('UNPAID', 'PENDING', 'PAID');
CREATE INDEX payments_session ON payments(stripe_session_id);

ALTER TABLE shipments ADD COLUMN payment_status TEXT NOT NULL DEFAULT 'UNPAID';

-- Stripe retries webhooks; an event id seen once is never processed again.
CREATE TABLE stripe_events (id TEXT PRIMARY KEY);
