package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/propagation"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
)

func TestPaymentMetricsExposedAfterChargesAndRefunds(t *testing.T) {
	mux, _, _ := newTestMux(t)

	recApprove := doRequest(mux, http.MethodPost, "/charges", "m-approve", `{"order_id":"1","amount_cents":1000,"currency":"BRL"}`)
	if recApprove.Code != http.StatusCreated {
		t.Fatalf("expected 201, got %d", recApprove.Code)
	}
	var approved charge
	if err := json.Unmarshal(recApprove.Body.Bytes(), &approved); err != nil {
		t.Fatal(err)
	}

	recReplay := doRequest(mux, http.MethodPost, "/charges", "m-approve", `{"order_id":"1","amount_cents":1000,"currency":"BRL"}`)
	if recReplay.Code != http.StatusCreated {
		t.Fatalf("expected 201 on replay, got %d", recReplay.Code)
	}

	recDecline := doRequest(mux, http.MethodPost, "/charges", "m-decline", `{"order_id":"2","amount_cents":2000,"currency":"BRL","simulation":"decline"}`)
	if recDecline.Code != http.StatusCreated {
		t.Fatalf("expected 201 on decline, got %d", recDecline.Code)
	}

	recGet := doRequest(mux, http.MethodGet, "/charges/"+approved.ID, "", "")
	if recGet.Code != http.StatusOK {
		t.Fatalf("expected 200 on get charge, got %d", recGet.Code)
	}

	recRefund := doRequest(mux, http.MethodPost, "/refunds", "m-refund", `{"charge_id":"`+approved.ID+`"}`)
	if recRefund.Code != http.StatusCreated {
		t.Fatalf("expected 201 on refund, got %d", recRefund.Code)
	}

	recMetrics := doRequest(mux, http.MethodGet, "/metrics", "", "")
	if recMetrics.Code != http.StatusOK {
		t.Fatalf("expected 200 on /metrics, got %d", recMetrics.Code)
	}
	body := recMetrics.Body.String()

	wantSubstrings := []string{
		`payment_charges_total{result="approved"} 1`,
		`payment_charges_total{result="declined"} 1`,
		`payment_charges_total{result="replayed"} 1`,
		`payment_charge_duration_seconds_count 3`,
		`payment_refunds_total{result="refunded"} 1`,
		`payment_http_requests_total{method="POST",route="/charges",status="201"} 3`,
		`payment_http_requests_total{method="GET",route="/charges/{charge_id}",status="200"} 1`,
		`payment_http_request_duration_seconds_count{method="POST",route="/charges",status="201"} 3`,
	}
	for _, want := range wantSubstrings {
		if !strings.Contains(body, want) {
			t.Errorf("expected /metrics to contain %q\nfull body:\n%s", want, body)
		}
	}
	if strings.Contains(body, approved.ID) {
		t.Errorf("expected /metrics not to contain raw charge ID %q", approved.ID)
	}
}

func TestPaymentTracedContinuesTraceparentAndSkipsProbes(t *testing.T) {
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

	mux, _, _ := newTestMux(t)
	h := traced(mux)

	const wantTraceID = "4bf92f3577b34da6a3ce929d0e0e4736"
	const traceparent = "00-" + wantTraceID + "-00f067aa0ba902b7-01"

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

	req := httptest.NewRequest(http.MethodPost, "/charges", strings.NewReader(`{"order_id":"9","amount_cents":1000,"currency":"BRL"}`))
	req.Header.Set("Idempotency-Key", "trace-1")
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("traceparent", traceparent)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("POST /charges returned %d", rec.Code)
	}

	spans := exporter.GetSpans()
	if len(spans) != 1 {
		t.Fatalf("expected 1 span, got %d", len(spans))
	}
	if got := spans[0].SpanContext.TraceID().String(); got != wantTraceID {
		t.Fatalf("trace_id = %q, want %q", got, wantTraceID)
	}
}
