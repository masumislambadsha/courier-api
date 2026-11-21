CREATE TABLE users (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('CUSTOMER', 'COURIER', 'ADMIN'))
);
CREATE UNIQUE INDEX users_email ON users (lower(email));

CREATE TABLE couriers (
  user_id INTEGER PRIMARY KEY REFERENCES users(id),
  vehicle_type TEXT NOT NULL,
  available BOOLEAN NOT NULL DEFAULT true
);

CREATE TABLE shipments (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tracking_number TEXT NOT NULL UNIQUE,
  customer_id INTEGER NOT NULL REFERENCES users(id),
  courier_id INTEGER REFERENCES couriers(user_id),
  sender_name TEXT NOT NULL,
  sender_phone TEXT NOT NULL,
  recipient_name TEXT NOT NULL,
  recipient_phone TEXT NOT NULL,
  origin TEXT NOT NULL,
  destination TEXT NOT NULL,
  distance_km DOUBLE PRECISION NOT NULL,
  weight_kg DOUBLE PRECISION NOT NULL,
  package_type TEXT NOT NULL,
  pricing_tier TEXT NOT NULL,
  cost DOUBLE PRECISION NOT NULL,
  status TEXT NOT NULL DEFAULT 'REQUESTED',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX shipments_customer ON shipments(customer_id);
CREATE INDEX shipments_courier ON shipments(courier_id);
CREATE INDEX shipments_status ON shipments(status);

CREATE TABLE tracking_events (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  shipment_id INTEGER NOT NULL REFERENCES shipments(id),
  status TEXT NOT NULL,
  location TEXT,
  description TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX tracking_events_shipment ON tracking_events(shipment_id);
