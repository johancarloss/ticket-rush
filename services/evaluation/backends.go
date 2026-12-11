package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"time"
)

// backends calls the internal evaluation routes of the other services (docs/contracts/EVALUATION.md).
type backends struct {
	inventory string
	checkout  string
	payment   string
	http      *http.Client
}

func newBackends(inventory, checkout, payment string) *backends {
	// Loading 21 thousand seats can take a few seconds; the kit itself waits for the answer.
	return &backends{inventory: inventory, checkout: checkout, payment: payment, http: &http.Client{Timeout: 120 * time.Second}}
}

// backendError says which service failed, so the kit's error message points at the right place.
type backendError struct {
	service string
	err     error
}

func (e *backendError) Error() string { return e.service + ": " + e.err.Error() }

func (b *backends) call(ctx context.Context, service, method, rawURL string, body, out any) error {
	var reader io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return &backendError{service, err}
		}
		reader = bytes.NewReader(data)
	}
	req, err := http.NewRequestWithContext(ctx, method, rawURL, reader)
	if err != nil {
		return &backendError{service, err}
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := b.http.Do(req)
	if err != nil {
		return &backendError{service, err}
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		detail, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return &backendError{service, fmt.Errorf("%s %s: %d %s", method, req.URL.Path, resp.StatusCode, bytes.TrimSpace(detail))}
	}
	if out == nil {
		return nil
	}
	if err := json.NewDecoder(resp.Body).Decode(out); err != nil {
		return &backendError{service, fmt.Errorf("invalid answer from %s: %w", req.URL.Path, err)}
	}
	return nil
}

func (b *backends) reset(ctx context.Context) error {
	errs := make(chan error, 3)
	for service, base := range map[string]string{"inventory": b.inventory, "checkout": b.checkout, "payment": b.payment} {
		go func() { errs <- b.call(ctx, service, http.MethodPost, base+"/internal/evaluation/reset", nil, nil) }()
	}
	var first error
	for range 3 {
		if err := <-errs; err != nil && first == nil {
			first = err
		}
	}
	return first
}

func (b *backends) load(ctx context.Context, inventory inventoryLoad, paymentDelayMS int) error {
	if err := b.call(ctx, "inventory", http.MethodPost, b.inventory+"/internal/evaluation/load", inventory, nil); err != nil {
		return err
	}
	// Declines come from each payment's "simulation" field, so the global failure knobs are turned off.
	simulation := map[string]int{"fail_rate": 0, "latency_ms": 0, "error_after_charge_rate": 0, "delay_ms": paymentDelayMS}
	return b.call(ctx, "payment", http.MethodPut, b.payment+"/internal/simulation", simulation, nil)
}

func (b *backends) orders(ctx context.Context, eventID string) ([]order, error) {
	var body struct {
		Orders []order `json:"orders"`
	}
	err := b.call(ctx, "checkout", http.MethodGet, b.checkout+"/internal/evaluation/orders?event_id="+url.QueryEscape(eventID), nil, &body)
	return body.Orders, err
}

func (b *backends) charges(ctx context.Context) ([]charge, error) {
	var body struct {
		Charges []charge `json:"charges"`
	}
	err := b.call(ctx, "payment", http.MethodGet, b.payment+"/internal/evaluation/charges", nil, &body)
	return body.Charges, err
}
