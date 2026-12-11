export const shorthands = undefined;

export const up = (pgm) => {
  pgm.sql(`
    CREATE TABLE checkout.orders (
      order_id BIGSERIAL PRIMARY KEY,
      event_id TEXT NOT NULL CHECK (length(trim(event_id)) > 0),
      event_name TEXT,
      user_id TEXT NOT NULL CHECK (length(trim(user_id)) > 0),
      buyer_email TEXT,
      idempotency_key TEXT NOT NULL CHECK (length(trim(idempotency_key)) > 0),
      request_fingerprint TEXT NOT NULL CHECK (length(trim(request_fingerprint)) > 0),
      pay_idempotency_key TEXT,
      payment_charge_id TEXT,
      status TEXT NOT NULL
        CHECK (status IN ('RESERVED', 'PAYING', 'CONFIRMED', 'CANCELLED', 'AWAITING_REFUND')),
      cancel_reason TEXT
        CHECK (cancel_reason IN ('payment_declined', 'expired', 'seat_unavailable', 'seat_limit', 'sale_failed')),
      held BOOLEAN NOT NULL DEFAULT FALSE,
      total_cents BIGINT NOT NULL DEFAULT 0 CHECK (total_cents >= 0),
      currency TEXT NOT NULL DEFAULT 'BRL' CHECK (currency = 'BRL'),
      hold_until TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (user_id, idempotency_key),
      CHECK (
        (status = 'CANCELLED' AND cancel_reason IS NOT NULL)
        OR
        (status <> 'CANCELLED' AND cancel_reason IS NULL)
      )
    );

    CREATE TABLE checkout.order_seats (
      order_id BIGINT NOT NULL REFERENCES checkout.orders (order_id) ON DELETE CASCADE,
      seat_id TEXT NOT NULL CHECK (length(trim(seat_id)) > 0),
      position SMALLINT NOT NULL CHECK (position >= 0),
      price_cents BIGINT NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
      PRIMARY KEY (order_id, seat_id),
      UNIQUE (order_id, position)
    );

    CREATE INDEX orders_user_event_idx
      ON checkout.orders (user_id, event_id, created_at DESC);

    CREATE INDEX orders_event_idx
      ON checkout.orders (event_id, order_id);

    CREATE INDEX orders_recovery_idx
      ON checkout.orders (status, updated_at)
      WHERE status IN ('PAYING', 'AWAITING_REFUND');
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    DROP TABLE checkout.order_seats;
    DROP TABLE checkout.orders;
  `);
};
