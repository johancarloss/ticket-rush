export const shorthands = undefined;

// One row shared by every replica, so the TTL set by the kit's load applies to all of them, not only to the
// process that received the load. Without the row, each process uses HOLD_TTL_SECONDS.
export const up = (pgm) => {
  pgm.sql(`
    CREATE TABLE inventory.hold_settings (
      singleton BOOLEAN PRIMARY KEY DEFAULT true CHECK (singleton),
      hold_ttl_seconds INTEGER NOT NULL CHECK (hold_ttl_seconds BETWEEN 1 AND 3600)
    );
  `);
};

export const down = (pgm) => {
  pgm.sql("DROP TABLE inventory.hold_settings;");
};
