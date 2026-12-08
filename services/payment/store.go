package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	scopeCharge = "charge"
	scopeRefund = "refund"

	chargeStatusApproved = "approved"
	chargeStatusDeclined = "declined"
	chargeStatusRefunded = "refunded"

	declineReasonCardDeclined = "card_declined"
)

var (
	errIdempotencyKeyReused  = errors.New("idempotency key reused with different request body")
	errRequestInProgress     = errors.New("request with idempotency key is still in progress")
	errChargeNotFound        = errors.New("charge not found")
	errChargeNotRefundable   = errors.New("charge is not refundable")
	errChargeAlreadyRefunded = errors.New("charge was already refunded")
)

type charge struct {
	ID            string     `json:"id"`
	OrderID       string     `json:"order_id"`
	AmountCents   int64      `json:"amount_cents"`
	Currency      string     `json:"currency"`
	Status        string     `json:"status"`
	DeclineReason *string    `json:"decline_reason"`
	CreatedAt     time.Time  `json:"created_at"`
	RefundedAt    *time.Time `json:"refunded_at"`
}

type refund struct {
	ID          string    `json:"id"`
	ChargeID    string    `json:"charge_id"`
	OrderID     string    `json:"order_id"`
	AmountCents int64     `json:"amount_cents"`
	Currency    string    `json:"currency"`
	CreatedAt   time.Time `json:"created_at"`
}

type chargeRequest struct {
	OrderID     string `json:"order_id"`
	AmountCents int64  `json:"amount_cents"`
	Currency    string `json:"currency"`
	Simulation  string `json:"simulation,omitempty"`
}

type refundRequest struct {
	ChargeID string `json:"charge_id"`
}

type idempotencyClaim struct {
	replayed     bool
	statusCode   int
	responseBody []byte
}

type paymentStore interface {
	claimKey(ctx context.Context, scope, key, requestHash string) (idempotencyClaim, error)
	releaseKey(ctx context.Context, scope, key string) error
	completeCharge(ctx context.Context, key string, c charge, responseBody []byte) (charge, error)
	completeRefund(ctx context.Context, key, chargeID, refundID string) (refund, error)
	listChargesByOrder(ctx context.Context, orderID string) ([]charge, error)
	listAllCharges(ctx context.Context) ([]charge, error)
	getCharge(ctx context.Context, chargeID string) (charge, error)
	resetEvaluationData(ctx context.Context) error
}

type pgStore struct {
	pool *pgxpool.Pool
}

// The advisory lock lets two replicas start at the same time without racing on DDL.
const schema = `
SELECT pg_advisory_xact_lock(hashtext('payment.schema'));

CREATE TABLE IF NOT EXISTS charges (
	id              uuid PRIMARY KEY,
	idempotency_key text NOT NULL UNIQUE,
	order_id        text NOT NULL,
	amount_cents    bigint NOT NULL CHECK (amount_cents > 0),
	currency        text NOT NULL,
	status          text NOT NULL CHECK (status IN ('approved', 'declined', 'refunded')),
	decline_reason  text,
	created_at      timestamptz NOT NULL DEFAULT now(),
	refunded_at     timestamptz
);

CREATE INDEX IF NOT EXISTS charges_order_id_created_at_idx ON charges (order_id, created_at, id);

CREATE TABLE IF NOT EXISTS refunds (
	id              uuid PRIMARY KEY,
	idempotency_key text NOT NULL UNIQUE,
	charge_id       uuid NOT NULL UNIQUE REFERENCES charges(id),
	order_id        text NOT NULL,
	amount_cents    bigint NOT NULL,
	currency        text NOT NULL,
	created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
	scope         text NOT NULL CHECK (scope IN ('charge', 'refund')),
	key           text NOT NULL,
	request_hash  text NOT NULL,
	status        text NOT NULL CHECK (status IN ('in_progress', 'completed')),
	response_code integer,
	response_body jsonb,
	created_at    timestamptz NOT NULL DEFAULT now(),
	updated_at    timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (scope, key)
);
`

func (s *pgStore) migrate(ctx context.Context) error {
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, schema)
		return err
	})
}

func (s *pgStore) claimKey(ctx context.Context, scope, key, requestHash string) (idempotencyClaim, error) {
	var result idempotencyClaim
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		for range 2 {
			tag, err := tx.Exec(ctx,
				`INSERT INTO idempotency_keys (scope, key, request_hash, status)
				 VALUES ($1, $2, $3, 'in_progress')
				 ON CONFLICT (scope, key) DO NOTHING`,
				scope, key, requestHash)
			if err != nil {
				return err
			}
			if tag.RowsAffected() == 1 {
				result = idempotencyClaim{}
				return nil
			}

			var storedHash, status string
			var responseCode *int
			var responseBody []byte
			err = tx.QueryRow(ctx,
				`SELECT request_hash, status, response_code, response_body
				 FROM idempotency_keys
				 WHERE scope = $1 AND key = $2`,
				scope, key).Scan(&storedHash, &status, &responseCode, &responseBody)
			if errors.Is(err, pgx.ErrNoRows) {
				continue
			}
			if err != nil {
				return err
			}
			if storedHash != requestHash {
				return errIdempotencyKeyReused
			}
			if status == "in_progress" {
				return errRequestInProgress
			}
			code := 201
			if responseCode != nil {
				code = *responseCode
			}
			result = idempotencyClaim{
				replayed:     true,
				statusCode:   code,
				responseBody: responseBody,
			}
			return nil
		}
		return errRequestInProgress
	})
	return result, err
}

func (s *pgStore) releaseKey(ctx context.Context, scope, key string) error {
	_, err := s.pool.Exec(ctx,
		`DELETE FROM idempotency_keys WHERE scope = $1 AND key = $2 AND status = 'in_progress'`,
		scope, key)
	return err
}

func (s *pgStore) completeCharge(ctx context.Context, key string, c charge, responseBody []byte) (charge, error) {
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx,
			`INSERT INTO charges (id, idempotency_key, order_id, amount_cents, currency, status, decline_reason, created_at, refunded_at)
			 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
			c.ID, key, c.OrderID, c.AmountCents, c.Currency, c.Status, c.DeclineReason, c.CreatedAt, c.RefundedAt)
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx,
			`UPDATE idempotency_keys
			 SET status = 'completed', response_code = 201, response_body = $3, updated_at = now()
			 WHERE scope = $1 AND key = $2`,
			scopeCharge, key, responseBody)
		return err
	})
	if err != nil {
		return charge{}, err
	}
	return c, nil
}

func (s *pgStore) completeRefund(ctx context.Context, key, chargeID, refundID string) (refund, error) {
	var out refund

	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var orderID, currency, status string
		var amountCents int64
		err := tx.QueryRow(ctx,
			`SELECT order_id, amount_cents, currency, status
			 FROM charges
			 WHERE id = $1
			 FOR UPDATE`,
			chargeID).Scan(&orderID, &amountCents, &currency, &status)
		if errors.Is(err, pgx.ErrNoRows) {
			return errChargeNotFound
		}
		if err != nil {
			return err
		}

		switch status {
		case chargeStatusDeclined:
			return errChargeNotRefundable
		case chargeStatusRefunded:
			return errChargeAlreadyRefunded
		}

		now := time.Now().UTC().Truncate(time.Microsecond)
		if _, err := tx.Exec(ctx,
			`UPDATE charges SET status = $2, refunded_at = $3 WHERE id = $1`,
			chargeID, chargeStatusRefunded, now); err != nil {
			return err
		}

		out = refund{
			ID:          refundID,
			ChargeID:    chargeID,
			OrderID:     orderID,
			AmountCents: amountCents,
			Currency:    currency,
			CreatedAt:   now,
		}
		if _, err := tx.Exec(ctx,
			`INSERT INTO refunds (id, idempotency_key, charge_id, order_id, amount_cents, currency, created_at)
			 VALUES ($1, $2, $3, $4, $5, $6, $7)`,
			out.ID, key, out.ChargeID, out.OrderID, out.AmountCents, out.Currency, out.CreatedAt); err != nil {
			return err
		}

		body, err := json.Marshal(out)
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx,
			`UPDATE idempotency_keys
			 SET status = 'completed', response_code = 201, response_body = $3, updated_at = now()
			 WHERE scope = $1 AND key = $2`,
			scopeRefund, key, body)
		return err
	})
	if errors.Is(err, errChargeNotFound) || errors.Is(err, errChargeNotRefundable) || errors.Is(err, errChargeAlreadyRefunded) {
		_ = s.releaseKey(context.WithoutCancel(ctx), scopeRefund, key)
		return refund{}, err
	}
	if err != nil {
		return refund{}, err
	}
	return out, nil
}

func (s *pgStore) listChargesByOrder(ctx context.Context, orderID string) ([]charge, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT id, order_id, amount_cents, currency, status, decline_reason, created_at, refunded_at
		 FROM charges
		 WHERE order_id = $1
		 ORDER BY created_at ASC, id ASC`,
		orderID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return scanCharges(rows)
}

func (s *pgStore) listAllCharges(ctx context.Context) ([]charge, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT id, order_id, amount_cents, currency, status, decline_reason, created_at, refunded_at
		 FROM charges
		 ORDER BY created_at ASC, id ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return scanCharges(rows)
}

func scanCharges(rows pgx.Rows) ([]charge, error) {
	items := []charge{}
	for rows.Next() {
		var c charge
		if err := rows.Scan(&c.ID, &c.OrderID, &c.AmountCents, &c.Currency, &c.Status, &c.DeclineReason, &c.CreatedAt, &c.RefundedAt); err != nil {
			return nil, err
		}
		c.CreatedAt = c.CreatedAt.UTC()
		if c.RefundedAt != nil {
			t := c.RefundedAt.UTC()
			c.RefundedAt = &t
		}
		items = append(items, c)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return items, nil
}

func (s *pgStore) resetEvaluationData(ctx context.Context) error {
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `TRUNCATE refunds, charges, idempotency_keys`)
		return err
	})
}

func (s *pgStore) getCharge(ctx context.Context, chargeID string) (charge, error) {
	var c charge
	err := s.pool.QueryRow(ctx,
		`SELECT id, order_id, amount_cents, currency, status, decline_reason, created_at, refunded_at
		 FROM charges
		 WHERE id = $1`,
		chargeID).Scan(&c.ID, &c.OrderID, &c.AmountCents, &c.Currency, &c.Status, &c.DeclineReason, &c.CreatedAt, &c.RefundedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return charge{}, errChargeNotFound
	}
	if err != nil {
		return charge{}, err
	}
	c.CreatedAt = c.CreatedAt.UTC()
	if c.RefundedAt != nil {
		t := c.RefundedAt.UTC()
		c.RefundedAt = &t
	}
	return c, nil
}

func newUUID() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%08x-%04x-%04x-%04x-%012x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16]), nil
}

func isValidUUID(s string) bool {
	if len(s) != 36 {
		return false
	}
	for i := range 36 {
		switch i {
		case 8, 13, 18, 23:
			if s[i] != '-' {
				return false
			}
		default:
			c := s[i]
			if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')) {
				return false
			}
		}
	}
	return true
}
