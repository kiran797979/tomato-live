-- Tomato Live: Initial PostgreSQL Schema
-- Authoritative source of truth for actors, orders, payments, offers,
-- rider capacities, confirmed assignments, durable dispatch jobs, and audit events.

CREATE TABLE IF NOT EXISTS actors (
  id TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  name TEXT NOT NULL,
  email TEXT UNIQUE,
  password_hash TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS restaurants (
  id TEXT PRIMARY KEY REFERENCES actors(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  lat DOUBLE PRECISION NOT NULL,
  lng DOUBLE PRECISION NOT NULL,
  is_open BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS riders (
  id TEXT PRIMARY KEY REFERENCES actors(id) ON DELETE CASCADE,
  capacity INTEGER NOT NULL CHECK (capacity > 0),
  reserved_capacity INTEGER NOT NULL DEFAULT 0 CHECK (reserved_capacity >= 0),
  active_capacity INTEGER NOT NULL DEFAULT 0 CHECK (active_capacity >= 0),
  is_available BOOLEAN NOT NULL DEFAULT TRUE,
  last_seen_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_rider_capacity_bounds CHECK (reserved_capacity + active_capacity <= capacity)
);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL REFERENCES actors(id),
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  status TEXT NOT NULL CHECK (
    status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')
  ),
  total NUMERIC(12, 2) NOT NULL CHECK (total >= 0),
  items JSONB NOT NULL DEFAULT '[]'::jsonb,
  delivery_lat DOUBLE PRECISION NOT NULL,
  delivery_lng DOUBLE PRECISION NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  payment_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (
    payment_status IN ('PENDING', 'SUCCEEDED', 'FAILED')
  ),
  confirmed_rider_id TEXT REFERENCES riders(id),
  delay_reason TEXT,
  estimated_arrival_at TIMESTAMPTZ,
  accepted_at TIMESTAMPTZ,
  ready_at TIMESTAMPTZ,
  picked_up_at TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_orders_customer_idempotency UNIQUE (customer_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_orders_customer_id ON orders (customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_restaurant_id ON orders (restaurant_id, status);
CREATE INDEX IF NOT EXISTS idx_orders_confirmed_rider_id ON orders (confirmed_rider_id, status);

CREATE TABLE IF NOT EXISTS payments (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  event_id TEXT NOT NULL UNIQUE,
  event_type TEXT NOT NULL,
  amount NUMERIC(12, 2) NOT NULL CHECK (amount >= 0),
  status TEXT NOT NULL CHECK (status IN ('SUCCEEDED', 'FAILED')),
  raw_payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_payments_order_id ON payments (order_id);

CREATE TABLE IF NOT EXISTS dispatch_offers (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  rider_id TEXT NOT NULL REFERENCES riders(id),
  status TEXT NOT NULL CHECK (
    status IN ('PENDING', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'CANCELLED')
  ),
  expires_at TIMESTAMPTZ NOT NULL,
  responded_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- At most one pending offer per order at any instant.
CREATE UNIQUE INDEX IF NOT EXISTS uq_dispatch_offers_one_pending_per_order
  ON dispatch_offers (order_id)
  WHERE status = 'PENDING';

CREATE INDEX IF NOT EXISTS idx_dispatch_offers_pending_expires
  ON dispatch_offers (expires_at)
  WHERE status = 'PENDING';

CREATE INDEX IF NOT EXISTS idx_dispatch_offers_rider_pending
  ON dispatch_offers (rider_id, created_at DESC)
  WHERE status = 'PENDING';

CREATE TABLE IF NOT EXISTS order_assignments (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL UNIQUE REFERENCES orders(id),
  rider_id TEXT NOT NULL REFERENCES riders(id),
  offer_id TEXT NOT NULL UNIQUE REFERENCES dispatch_offers(id),
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS dispatch_jobs (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  job_type TEXT NOT NULL DEFAULT 'DISPATCH_ORDER' CHECK (
    job_type IN ('DISPATCH_ORDER', 'REDISPATCH_ORDER')
  ),
  status TEXT NOT NULL CHECK (
    status IN ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED', 'DEAD')
  ),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 10 CHECK (max_attempts > 0),
  run_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  locked_until TIMESTAMPTZ,
  locked_by TEXT,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- At most one active (pending or processing) dispatch job per order.
CREATE UNIQUE INDEX IF NOT EXISTS uq_dispatch_jobs_one_active_per_order
  ON dispatch_jobs (order_id)
  WHERE status IN ('PENDING', 'PROCESSING');

-- Supports SELECT FOR UPDATE SKIP LOCKED with recoverable leases.
CREATE INDEX IF NOT EXISTS idx_dispatch_jobs_claimable
  ON dispatch_jobs (run_at, locked_until)
  WHERE status IN ('PENDING', 'PROCESSING');

CREATE TABLE IF NOT EXISTS audit_events (
  id BIGSERIAL PRIMARY KEY,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  actor_id TEXT,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_audit_events_entity
  ON audit_events (entity_type, entity_id, created_at DESC);
