package main

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/redis/go-redis/v9"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/propagation"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
)

type syncRecorder struct {
	mu       sync.Mutex
	recorded map[string]bool
	err      error
}

func (r *syncRecorder) recordSale(_ context.Context, s sale) (bool, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.err != nil {
		return false, r.err
	}
	if r.recorded[s.OrderID] {
		return false, nil
	}
	r.recorded[s.OrderID] = true
	return true, nil
}

func TestStatsMetricsExposeConsumerAndHTTPSeries(t *testing.T) {
	client := newTestRedis(t)
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	m := newMetrics()

	rec := &syncRecorder{recorded: map[string]bool{}}
	c := fastConsumer(client, "replica-1", recordSaleHandler(logger, rec, m), alwaysReady)
	c.metrics = m
	stop := start(t, c)

	publish(t, client, validPayload)
	publish(t, client, validPayload)
	eventually(t, func() bool {
		rec.mu.Lock()
		defer rec.mu.Unlock()
		return len(rec.recorded) == 1
	})
	eventually(t, func() bool { return pendingCount(t, client) == 0 })
	stop()

	failRec := &syncRecorder{err: errors.New("db down")}
	cFail := fastConsumer(client, "replica-2", recordSaleHandler(logger, failRec, m), alwaysReady)
	cFail.metrics = m
	start(t, cFail)

	publish(t, client, strings.Replace(validPayload, `"order_id": "7"`, `"order_id": "8"`, 1))
	eventually(t, func() bool { return len(deadMessages(t, client)) == 1 })
	eventually(t, func() bool { return pendingCount(t, client) == 0 })

	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/stats/events/{event_id}", m.observeHTTP("/api/stats/events/{event_id}", eventSalesHandler(logger, showSales)))
	mux.Handle("GET /metrics", m.handler())

	httpReq := httptest.NewRequest(http.MethodGet, "/api/stats/events/show-2026-12-01", nil)
	httpReq.Header.Set("X-User-Id", "organizer-1")
	httpReq.Header.Set("X-User-Roles", "organizer")
	httpRec := httptest.NewRecorder()
	mux.ServeHTTP(httpRec, httpReq)
	if httpRec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", httpRec.Code)
	}

	metricsReq := httptest.NewRequest(http.MethodGet, "/metrics", nil)
	metricsRec := httptest.NewRecorder()
	mux.ServeHTTP(metricsRec, metricsReq)
	if metricsRec.Code != http.StatusOK {
		t.Fatalf("expected 200 on /metrics, got %d", metricsRec.Code)
	}
	body := metricsRec.Body.String()

	wantSubstrings := []string{
		`stats_messages_total{result="processed"} 1`,
		`stats_messages_total{result="duplicate"} 1`,
		`stats_messages_total{result="failed"} 2`,
		`stats_messages_total{result="dlq"} 1`,
		`stats_event_lag_seconds_count 5`,
		`stats_http_requests_total{method="GET",route="/api/stats/events/{event_id}",status="200"} 1`,
		`stats_http_request_duration_seconds_count{method="GET",route="/api/stats/events/{event_id}",status="200"} 1`,
	}
	for _, want := range wantSubstrings {
		if !strings.Contains(body, want) {
			t.Errorf("expected /metrics to contain %q\nfull body:\n%s", want, body)
		}
	}
	if strings.Contains(body, "show-2026-12-01") {
		t.Errorf("expected /metrics not to contain raw event_id")
	}
}

func TestStatsTraceContinuationForEventAndHTTP(t *testing.T) {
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

	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	sales := &fakeRecorder{recorded: map[string]bool{}}
	handle := recordSaleHandler(logger, sales, newMetrics())

	if err := handle(context.Background(), redis.XMessage{ID: "1-0", Values: map[string]any{"payload": validPayload}}); err != nil {
		t.Fatal(err)
	}

	const wantTraceID = "4bf92f3577b34da6a3ce929d0e0e4736"
	const traceparent = "00-" + wantTraceID + "-00f067aa0ba902b7-01"

	spans := exporter.GetSpans()
	if len(spans) != 1 {
		t.Fatalf("expected 1 event span, got %d", len(spans))
	}
	if got := spans[0].SpanContext.TraceID().String(); got != wantTraceID {
		t.Fatalf("event trace_id = %q, want %q", got, wantTraceID)
	}
	if spans[0].Name != "process TicketIssued" {
		t.Fatalf("event span name = %q, want %q", spans[0].Name, "process TicketIssued")
	}

	exporter.Reset()

	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", handleHealth)
	mux.HandleFunc("GET /api/stats/events/{event_id}", eventSalesHandler(logger, showSales))
	mux.Handle("GET /metrics", newMetrics().handler())
	h := traced(mux)

	for _, path := range []string{"/health", "/metrics"} {
		req := httptest.NewRequest(http.MethodGet, path, nil)
		req.Header.Set("traceparent", traceparent)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("%s returned %d", path, rec.Code)
		}
	}
	if got := len(exporter.GetSpans()); got != 0 {
		t.Fatalf("expected 0 spans for /health and /metrics, got %d", got)
	}

	req := httptest.NewRequest(http.MethodGet, "/api/stats/events/show-2026-12-01", nil)
	req.Header.Set("X-User-Id", "organizer-1")
	req.Header.Set("X-User-Roles", "organizer")
	req.Header.Set("traceparent", traceparent)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/stats/events/... returned %d", rec.Code)
	}

	httpSpans := exporter.GetSpans()
	if len(httpSpans) != 1 {
		t.Fatalf("expected 1 HTTP span, got %d", len(httpSpans))
	}
	if got := httpSpans[0].SpanContext.TraceID().String(); got != wantTraceID {
		t.Fatalf("http trace_id = %q, want %q", got, wantTraceID)
	}
}
