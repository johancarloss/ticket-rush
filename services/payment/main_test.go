package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestHealthEndpoint(t *testing.T) {
	mux := newMux(newMetrics(), nil, false)
	req := httptest.NewRequest(http.MethodGet, "/health", nil)
	rec := httptest.NewRecorder()

	mux.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected status 200, got %d", rec.Code)
	}
	if got := rec.Header().Get("Content-Type"); got != "application/json" {
		t.Fatalf("expected Content-Type application/json, got %q", got)
	}
	if got := rec.Body.String(); got != `{"status":"ok"}` {
		t.Fatalf("expected body {\"status\":\"ok\"}, got %q", got)
	}
}

func TestMetricsEndpoint(t *testing.T) {
	mux := newMux(newMetrics(), nil, false)
	req := httptest.NewRequest(http.MethodGet, "/metrics", nil)
	rec := httptest.NewRecorder()

	mux.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected status 200, got %d", rec.Code)
	}
	if !strings.Contains(rec.Body.String(), "go_goroutines") {
		t.Fatalf("expected go_goroutines metric in /metrics output")
	}
}

func TestHealthcheckURL(t *testing.T) {
	okServer := httptest.NewServer(newMux(newMetrics(), nil, false))
	defer okServer.Close()

	if code := healthcheckURL(okServer.URL + "/health"); code != 0 {
		t.Fatalf("expected exit code 0 on 200 response, got %d", code)
	}

	failServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer failServer.Close()

	if code := healthcheckURL(failServer.URL + "/health"); code != 1 {
		t.Fatalf("expected exit code 1 on non-200 response, got %d", code)
	}

	unreachable := httptest.NewServer(http.NotFoundHandler())
	unreachableURL := unreachable.URL + "/health"
	unreachable.Close()

	if code := healthcheckURL(unreachableURL); code != 1 {
		t.Fatalf("expected exit code 1 on unreachable server, got %d", code)
	}
}
