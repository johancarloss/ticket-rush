package main

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type notificationStore interface {
	claimOrder(ctx context.Context, orderID, eventID string) (bool, error)
	releaseOrder(ctx context.Context, orderID string) error
	ping(ctx context.Context) error
}

type pgStore struct {
	pool *pgxpool.Pool
}

// The advisory lock lets two replicas start at the same time without both creating the table.
const schema = `
SELECT pg_advisory_xact_lock(hashtext('notification.schema'));

CREATE TABLE IF NOT EXISTS notified_orders (
	order_id text PRIMARY KEY,
	event_id text NOT NULL,
	sent_at  timestamptz NOT NULL DEFAULT now()
);
`

func (s *pgStore) migrate(ctx context.Context) error {
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, schema)
		return err
	})
}

func (s *pgStore) ping(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	return s.pool.Ping(ctx)
}

func (s *pgStore) claimOrder(ctx context.Context, orderID, eventID string) (bool, error) {
	tag, err := s.pool.Exec(ctx,
		`INSERT INTO notified_orders (order_id, event_id) VALUES ($1, $2) ON CONFLICT (order_id) DO NOTHING`,
		orderID, eventID)
	if err != nil {
		return false, err
	}
	return tag.RowsAffected() == 1, nil
}

func (s *pgStore) releaseOrder(ctx context.Context, orderID string) error {
	_, err := s.pool.Exec(ctx, `DELETE FROM notified_orders WHERE order_id = $1`, orderID)
	return err
}
