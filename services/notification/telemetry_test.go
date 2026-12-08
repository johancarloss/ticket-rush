package main

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/redis/go-redis/v9"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/propagation"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
)

func TestNotificationMetricsExposeProcessedDuplicateFailedAndDLQ(t *testing.T) {
	client := newTestRedis(t)
	st := newFakeStore()
	mail := &fakeMailer{}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	m := newMetrics()

	c := fastConsumer(client, "replica-1", notifyTicketIssued(logger, st, mail, m), st.ping)
	c.metrics = m
	stop := start(t, c)

	publish(t, client, validPayload)
	publish(t, client, validPayload)
	eventually(t, func() bool { return mail.sentCount() == 1 })
	eventually(t, func() bool { return pendingCount(t, client) == 0 })

	stop()

	mailFail := &fakeMailer{failLeft: -1, failErr: errors.New("smtp down")}
	cFail := fastConsumer(client, "replica-2", notifyTicketIssued(logger, newFakeStore(), mailFail, m), st.ping)
	cFail.metrics = m
	start(t, cFail)

	publish(t, client, strings.Replace(validPayload, `"order_id": "7"`, `"order_id": "8"`, 1))
	eventually(t, func() bool { return len(deadMessages(t, client)) == 1 })
	eventually(t, func() bool { return pendingCount(t, client) == 0 })

	req := httptest.NewRequest(http.MethodGet, "/metrics", nil)
	rec := httptest.NewRecorder()
	m.handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 on /metrics, got %d", rec.Code)
	}
	body := rec.Body.String()

	wantSubstrings := []string{
		`notification_messages_total{result="processed"} 1`,
		`notification_messages_total{result="duplicate"} 1`,
		`notification_messages_total{result="failed"} 2`,
		`notification_messages_total{result="dlq"} 1`,
		`notification_event_lag_seconds_count 5`,
	}
	for _, want := range wantSubstrings {
		if !strings.Contains(body, want) {
			t.Errorf("expected /metrics to contain %q\nfull body:\n%s", want, body)
		}
	}
}

func TestNotificationStartEventSpanContinuesTraceparent(t *testing.T) {
	exporter := tracetest.NewInMemoryExporter()
	provider := sdktrace.NewTracerProvider(sdktrace.WithSyncer(exporter))
	prevProvider := otel.GetTracerProvider()
	prevPropagator := otel.GetTextMapPropagator()
	otel.SetTracerProvider(provider)
	otel.SetTextMapPropagator(propagation.NewCompositeTextMapPropagator(propagation.TraceContext{}, propagation.Baggage{}))
	t.Cleanup(func() {
		_ = provider.Shutdown(context.Background())
		otel.SetTracerProvider(prevProvider)
		otel.SetTextMapPropagator(prevPropagator)
	})

	st := newFakeStore()
	mail := &fakeMailer{}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	handle := notifyTicketIssued(logger, st, mail, newMetrics())

	err := handle(context.Background(), redis.XMessage{ID: "1-0", Values: map[string]any{"payload": validPayload}})
	if err != nil {
		t.Fatal(err)
	}

	spans := exporter.GetSpans()
	if len(spans) != 1 {
		t.Fatalf("expected 1 span, got %d", len(spans))
	}
	const wantTraceID = "4bf92f3577b34da6a3ce929d0e0e4736"
	if got := spans[0].SpanContext.TraceID().String(); got != wantTraceID {
		t.Fatalf("trace_id = %q, want %q", got, wantTraceID)
	}
	if spans[0].Name != "process TicketIssued" {
		t.Fatalf("span name = %q, want %q", spans[0].Name, "process TicketIssued")
	}
}
