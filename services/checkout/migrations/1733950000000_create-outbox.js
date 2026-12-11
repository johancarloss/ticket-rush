export const shorthands = undefined;

export const up = (pgm) => {
  pgm.sql(`
    CREATE TABLE checkout.outbox (
      outbox_id BIGSERIAL PRIMARY KEY,
      message_id TEXT NOT NULL UNIQUE,
      order_id BIGINT NOT NULL UNIQUE REFERENCES checkout.orders (order_id) ON DELETE CASCADE,
      stream_name TEXT NOT NULL DEFAULT 'tickets.issued' CHECK (length(trim(stream_name)) > 0),
      payload TEXT NOT NULL CHECK (length(trim(payload)) > 0),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      published_at TIMESTAMPTZ
    );

    CREATE INDEX outbox_unpublished_idx
      ON checkout.outbox (outbox_id ASC)
      WHERE published_at IS NULL;
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    DROP TABLE checkout.outbox;
  `);
};
