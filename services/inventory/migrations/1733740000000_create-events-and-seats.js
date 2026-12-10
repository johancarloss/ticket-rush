export const shorthands = undefined;

export const up = (pgm) => {
  pgm.sql(`
    CREATE TABLE inventory.venues (
      venue_id TEXT PRIMARY KEY,
      name TEXT NOT NULL CHECK (length(trim(name)) > 0)
    );

    CREATE TABLE inventory.sectors (
      venue_id TEXT NOT NULL REFERENCES inventory.venues (venue_id) ON DELETE CASCADE,
      sector TEXT NOT NULL CHECK (length(trim(sector)) > 0),
      price_cents BIGINT NOT NULL CHECK (price_cents >= 0),
      PRIMARY KEY (venue_id, sector)
    );

    CREATE TABLE inventory.events (
      event_id TEXT PRIMARY KEY,
      name TEXT NOT NULL CHECK (length(trim(name)) > 0),
      venue_id TEXT NOT NULL REFERENCES inventory.venues (venue_id),
      starts_at TIMESTAMPTZ NOT NULL,
      UNIQUE (event_id, venue_id)
    );

    CREATE TABLE inventory.seats (
      event_id TEXT NOT NULL,
      venue_id TEXT NOT NULL,
      seat_id TEXT NOT NULL,
      sector TEXT NOT NULL,
      row_label TEXT NOT NULL CHECK (length(trim(row_label)) > 0),
      seat_number INTEGER NOT NULL CHECK (seat_number >= 0),
      price_cents BIGINT NOT NULL CHECK (price_cents >= 0),
      status TEXT NOT NULL DEFAULT 'available'
        CHECK (status IN ('available', 'held', 'sold')),
      held_by TEXT,
      hold_until TIMESTAMPTZ,
      sold_to TEXT,
      PRIMARY KEY (event_id, seat_id),
      UNIQUE (event_id, sector, row_label, seat_number),
      FOREIGN KEY (event_id, venue_id)
        REFERENCES inventory.events (event_id, venue_id) ON DELETE CASCADE,
      FOREIGN KEY (venue_id, sector)
        REFERENCES inventory.sectors (venue_id, sector),
      CHECK (
        (status = 'available' AND held_by IS NULL AND hold_until IS NULL AND sold_to IS NULL)
        OR
        (status = 'held' AND held_by IS NOT NULL AND hold_until IS NOT NULL AND sold_to IS NULL)
        OR
        (status = 'sold' AND held_by IS NULL AND hold_until IS NULL AND sold_to IS NOT NULL)
      )
    );

    CREATE INDEX seats_event_sector_map_idx
      ON inventory.seats (event_id, sector, row_label, seat_number);
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    DROP TABLE inventory.seats;
    DROP TABLE inventory.events;
    DROP TABLE inventory.sectors;
    DROP TABLE inventory.venues;
  `);
};
