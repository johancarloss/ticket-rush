package main

import (
	"context"
	"fmt"
	"log/slog"

	"github.com/redis/go-redis/v9"
	"go.opentelemetry.io/otel/codes"
)

// saleRecorder is the part of the store the consumer needs, so the handler can be tested without Postgres.
type saleRecorder interface {
	recordSale(ctx context.Context, sale sale) (bool, error)
}

func recordSaleHandler(logger *slog.Logger, sales saleRecorder, m *metrics) handler {
	return func(ctx context.Context, message redis.XMessage) error {
		payload, _ := message.Values["payload"].(string)
		sale, err := parseSale(payload)
		if err != nil {
			return err
		}
		ctx, span := startEventSpan(ctx, sale.Traceparent)
		defer span.End()

		m.observeEventLag(sale.OccurredAt)

		recorded, err := sales.recordSale(ctx, sale)
		if err != nil {
			span.RecordError(err)
			span.SetStatus(codes.Error, err.Error())
			return fmt.Errorf("recording sale: %w", err)
		}
		if !recorded {
			m.recordMessage("duplicate")
			logger.Info("repeated order ignored", "message_id", message.ID, "order_id", sale.OrderID, "event_id", sale.EventID)
			return nil
		}
		m.recordMessage("processed")
		logger.Info("sale recorded", "message_id", message.ID, "order_id", sale.OrderID, "event_id", sale.EventID,
			"tickets", sale.Tickets, "amount_cents", sale.AmountCents)
		return nil
	}
}
