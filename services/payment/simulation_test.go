package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestLoadSimulationConfigFromEnv(t *testing.T) {
	cfg, err := loadSimulationConfigFromEnv(func(string) string { return "" })
	if err != nil {
		t.Fatalf("unexpected error for empty env: %v", err)
	}
	if cfg.FailRate != 0 || cfg.LatencyMS != 0 || cfg.ErrorAfterChargeRate != 0 || cfg.DelayMS != defaultDelayMS {
		t.Fatalf("unexpected default config: %+v", cfg)
	}

	env := map[string]string{
		"PAYMENT_FAIL_RATE":               "0.25",
		"PAYMENT_LATENCY_MS":              "150",
		"PAYMENT_ERROR_AFTER_CHARGE_RATE": "0.1",
		"PAYMENT_DELAY_MS":                "500",
	}
	cfg, err = loadSimulationConfigFromEnv(func(k string) string { return env[k] })
	if err != nil {
		t.Fatalf("unexpected error for valid env: %v", err)
	}
	if cfg.FailRate != 0.25 || cfg.LatencyMS != 150 || cfg.ErrorAfterChargeRate != 0.1 || cfg.DelayMS != 500 {
		t.Fatalf("unexpected parsed config: %+v", cfg)
	}

	badCases := []struct {
		name string
		key  string
		val  string
	}{
		{"fail_rate negative", "PAYMENT_FAIL_RATE", "-0.1"},
		{"fail_rate over 1", "PAYMENT_FAIL_RATE", "1.1"},
		{"fail_rate NaN", "PAYMENT_FAIL_RATE", "NaN"},
		{"fail_rate non-numeric", "PAYMENT_FAIL_RATE", "abc"},
		{"latency negative", "PAYMENT_LATENCY_MS", "-1"},
		{"latency over max", "PAYMENT_LATENCY_MS", "60001"},
		{"latency float", "PAYMENT_LATENCY_MS", "10.5"},
		{"error_after_charge_rate over 1", "PAYMENT_ERROR_AFTER_CHARGE_RATE", "2"},
		{"delay_ms negative", "PAYMENT_DELAY_MS", "-5"},
		{"delay_ms over max", "PAYMENT_DELAY_MS", "70000"},
	}
	for _, tc := range badCases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := loadSimulationConfigFromEnv(func(k string) string {
				if k == tc.key {
					return tc.val
				}
				return ""
			})
			if err == nil {
				t.Fatalf("expected error for %s=%q", tc.key, tc.val)
			}
		})
	}
}

func TestSimulationEndpointsGetPutAndValidation(t *testing.T) {
	mux, _, _ := newTestMux(t)

	recGet := doRequest(mux, http.MethodGet, "/internal/simulation", "", "")
	if recGet.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", recGet.Code, recGet.Body.String())
	}
	var got simulationConfig
	if err := json.Unmarshal(recGet.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.FailRate != 0 || got.LatencyMS != 0 || got.ErrorAfterChargeRate != 0 || got.DelayMS != 40 {
		t.Fatalf("unexpected initial simulation config: %+v", got)
	}

	// PUT without delay_ms keeps existing delay_ms.
	recPut := doRequest(mux, http.MethodPut, "/internal/simulation", "", `{"fail_rate":0.2,"latency_ms":200,"error_after_charge_rate":0.05}`)
	if recPut.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", recPut.Code, recPut.Body.String())
	}
	if err := json.Unmarshal(recPut.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.FailRate != 0.2 || got.LatencyMS != 200 || got.ErrorAfterChargeRate != 0.05 || got.DelayMS != 40 {
		t.Fatalf("unexpected updated config without delay_ms: %+v", got)
	}

	// PUT with delay_ms updates it too.
	recPutDelay := doRequest(mux, http.MethodPut, "/internal/simulation", "", `{"fail_rate":1,"latency_ms":0,"error_after_charge_rate":0,"delay_ms":125}`)
	if recPutDelay.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", recPutDelay.Code, recPutDelay.Body.String())
	}
	if err := json.Unmarshal(recPutDelay.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.FailRate != 1 || got.LatencyMS != 0 || got.ErrorAfterChargeRate != 0 || got.DelayMS != 125 {
		t.Fatalf("unexpected updated config with delay_ms: %+v", got)
	}

	// Immediate effect: fail_rate=1 declines the next charge.
	recCharge := doRequest(mux, http.MethodPost, "/charges", "sim-immediate-1", `{"order_id":"o-1","amount_cents":1000,"currency":"BRL"}`)
	if recCharge.Code != http.StatusCreated {
		t.Fatalf("expected 201, got %d: %s", recCharge.Code, recCharge.Body.String())
	}
	var c charge
	if err := json.Unmarshal(recCharge.Body.Bytes(), &c); err != nil {
		t.Fatal(err)
	}
	if c.Status != chargeStatusDeclined || c.DeclineReason == nil || *c.DeclineReason != declineReasonCardDeclined {
		t.Fatalf("expected immediate decline with fail_rate=1, got %+v", c)
	}

	badBodies := []struct {
		name string
		body string
	}{
		{"malformed json", `{bad`},
		{"unknown field", `{"fail_rate":0,"latency_ms":0,"error_after_charge_rate":0,"extra":1}`},
		{"missing fail_rate", `{"latency_ms":0,"error_after_charge_rate":0}`},
		{"missing latency_ms", `{"fail_rate":0,"error_after_charge_rate":0}`},
		{"missing error_after_charge_rate", `{"fail_rate":0,"latency_ms":0}`},
		{"fail_rate negative", `{"fail_rate":-0.01,"latency_ms":0,"error_after_charge_rate":0}`},
		{"fail_rate over 1", `{"fail_rate":1.01,"latency_ms":0,"error_after_charge_rate":0}`},
		{"latency_ms negative", `{"fail_rate":0,"latency_ms":-1,"error_after_charge_rate":0}`},
		{"latency_ms over max", `{"fail_rate":0,"latency_ms":60001,"error_after_charge_rate":0}`},
		{"error_after_charge_rate negative", `{"fail_rate":0,"latency_ms":0,"error_after_charge_rate":-0.1}`},
		{"error_after_charge_rate over 1", `{"fail_rate":0,"latency_ms":0,"error_after_charge_rate":1.5}`},
		{"delay_ms negative", `{"fail_rate":0,"latency_ms":0,"error_after_charge_rate":0,"delay_ms":-1}`},
		{"delay_ms over max", `{"fail_rate":0,"latency_ms":0,"error_after_charge_rate":0,"delay_ms":60001}`},
	}
	for _, tc := range badBodies {
		t.Run(tc.name, func(t *testing.T) {
			rec := doRequest(mux, http.MethodPut, "/internal/simulation", "", tc.body)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("expected 400, got %d: %s", rec.Code, rec.Body.String())
			}
			if code := decodeErrorCode(t, rec); code != "invalid_request" {
				t.Fatalf("expected invalid_request, got %q", code)
			}
		})
	}
}

func TestGlobalFailRateSample1000Charges(t *testing.T) {
	mux, _, _ := newTestMux(t)

	recPut := doRequest(mux, http.MethodPut, "/internal/simulation", "", `{"fail_rate":0.2,"latency_ms":0,"error_after_charge_rate":0}`)
	if recPut.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", recPut.Code, recPut.Body.String())
	}

	declined := 0
	for i := range 1000 {
		key := fmt.Sprintf("sample-%d", i)
		body := fmt.Sprintf(`{"order_id":"order-%d","amount_cents":1000,"currency":"BRL"}`, i)
		rec := doRequest(mux, http.MethodPost, "/charges", key, body)
		if rec.Code != http.StatusCreated {
			t.Fatalf("charge %d: expected 201, got %d: %s", i, rec.Code, rec.Body.String())
		}
		var c charge
		if err := json.Unmarshal(rec.Body.Bytes(), &c); err != nil {
			t.Fatal(err)
		}
		if c.Status == chargeStatusDeclined {
			declined++
		}
	}

	if declined < 150 || declined > 250 {
		t.Fatalf("expected 150..250 declined charges out of 1000 for fail_rate=0.2, got %d", declined)
	}
}

func TestPerRequestSimulationOverridesGlobalFailRate(t *testing.T) {
	mux, _, _ := newTestMux(t)

	// Global fail_rate = 1.0, per-request approve and delay must still approve.
	recPut := doRequest(mux, http.MethodPut, "/internal/simulation", "", `{"fail_rate":1,"latency_ms":0,"error_after_charge_rate":0,"delay_ms":0}`)
	if recPut.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", recPut.Code)
	}

	for _, sim := range []string{"approve", "delay"} {
		rec := doRequest(mux, http.MethodPost, "/charges", "override-"+sim, `{"order_id":"o-1","amount_cents":1000,"currency":"BRL","simulation":"`+sim+`"}`)
		if rec.Code != http.StatusCreated {
			t.Fatalf("simulation=%s: expected 201, got %d: %s", sim, rec.Code, rec.Body.String())
		}
		var c charge
		if err := json.Unmarshal(rec.Body.Bytes(), &c); err != nil {
			t.Fatal(err)
		}
		if c.Status != chargeStatusApproved {
			t.Fatalf("simulation=%s: expected approved, got %+v", sim, c)
		}
	}

	// Global fail_rate = 0.0, per-request decline must still decline.
	recPut0 := doRequest(mux, http.MethodPut, "/internal/simulation", "", `{"fail_rate":0,"latency_ms":0,"error_after_charge_rate":0,"delay_ms":0}`)
	if recPut0.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", recPut0.Code)
	}
	recDecline := doRequest(mux, http.MethodPost, "/charges", "override-decline", `{"order_id":"o-2","amount_cents":1000,"currency":"BRL","simulation":"decline"}`)
	if recDecline.Code != http.StatusCreated {
		t.Fatalf("expected 201, got %d", recDecline.Code)
	}
	var cDecline charge
	if err := json.Unmarshal(recDecline.Body.Bytes(), &cDecline); err != nil {
		t.Fatal(err)
	}
	if cDecline.Status != chargeStatusDeclined {
		t.Fatalf("expected declined, got %+v", cDecline)
	}
}

func TestErrorAfterChargeRateCommitsAndReplaysOnRetry(t *testing.T) {
	mux, _, _ := newTestMux(t)

	recPut := doRequest(mux, http.MethodPut, "/internal/simulation", "", `{"fail_rate":0,"latency_ms":0,"error_after_charge_rate":1}`)
	if recPut.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", recPut.Code)
	}

	body := `{"order_id":"order-err-after","amount_cents":25000,"currency":"BRL"}`
	first := doRequest(mux, http.MethodPost, "/charges", "charge-err-after", body)
	if first.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 on first call, got %d: %s", first.Code, first.Body.String())
	}
	if code := decodeErrorCode(t, first); code != "internal_error" {
		t.Fatalf("expected internal_error, got %q", code)
	}

	// The charge was committed as approved and is visible via GET /charges?order_id=...
	listRec := doRequest(mux, http.MethodGet, "/charges?order_id=order-err-after", "", "")
	if listRec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", listRec.Code, listRec.Body.String())
	}
	var list struct {
		Items []charge `json:"items"`
	}
	if err := json.Unmarshal(listRec.Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	if len(list.Items) != 1 || list.Items[0].Status != chargeStatusApproved {
		t.Fatalf("expected 1 approved charge in store, got %+v", list.Items)
	}

	// Retry with the same Idempotency-Key replays the saved 201 response.
	retry := doRequest(mux, http.MethodPost, "/charges", "charge-err-after", body)
	if retry.Code != http.StatusCreated {
		t.Fatalf("expected 201 on retry, got %d: %s", retry.Code, retry.Body.String())
	}
	if got := retry.Header().Get("Idempotent-Replayed"); got != "true" {
		t.Fatalf("expected Idempotent-Replayed: true, got %q", got)
	}
	var replayed charge
	if err := json.Unmarshal(retry.Body.Bytes(), &replayed); err != nil {
		t.Fatal(err)
	}
	if replayed.ID != list.Items[0].ID || replayed.Status != chargeStatusApproved {
		t.Fatalf("expected replayed charge %s, got %+v", list.Items[0].ID, replayed)
	}

	// Declined charges do not trigger error_after_charge_rate.
	declined := doRequest(mux, http.MethodPost, "/charges", "charge-declined-no-500", `{"order_id":"order-declined","amount_cents":1000,"currency":"BRL","simulation":"decline"}`)
	if declined.Code != http.StatusCreated {
		t.Fatalf("expected 201 for declined charge even with error_after_charge_rate=1, got %d: %s", declined.Code, declined.Body.String())
	}
}

func TestLatencyJitterBoundsAndRefundDelay(t *testing.T) {
	sim := newSimulator(simulationConfig{LatencyMS: 100, DelayMS: 250})

	sim.rng = func() float64 { return 0.0 }
	if d := sim.chargeDelay(""); d != 50*time.Millisecond {
		t.Fatalf("expected 50ms at rng=0, got %v", d)
	}
	if d := sim.refundDelay(); d != 50*time.Millisecond {
		t.Fatalf("expected 50ms refund delay at rng=0, got %v", d)
	}

	sim.rng = func() float64 { return 0.5 }
	if d := sim.chargeDelay(""); d != 100*time.Millisecond {
		t.Fatalf("expected 100ms at rng=0.5, got %v", d)
	}

	sim.rng = func() float64 { return 0.999999 }
	if d := sim.chargeDelay(""); d < 149*time.Millisecond || d > 150*time.Millisecond {
		t.Fatalf("expected ~150ms at rng~1, got %v", d)
	}

	// Per-request delay uses delay_ms rather than jittered latency_ms.
	if d := sim.chargeDelay("delay"); d != 250*time.Millisecond {
		t.Fatalf("expected 250ms for simulation=delay, got %v", d)
	}

	// Real wall-clock refund delay + context cancel releasing in_progress key.
	st := newMemStore()
	liveSim := newSimulator(simulationConfig{LatencyMS: 60})
	liveSim.rng = func() float64 { return 0.5 } // deterministic 60ms
	m := newMetrics()
	mux := newMux(m, newAPI(st, nil, liveSim, m), false)

	// Create a charge first with 0 latency.
	liveSim.mu.Lock()
	liveSim.cfg.LatencyMS = 0
	liveSim.mu.Unlock()
	recCharge := doRequest(mux, http.MethodPost, "/charges", "c-ref-delay", `{"order_id":"o-ref","amount_cents":1000,"currency":"BRL"}`)
	var c charge
	_ = json.Unmarshal(recCharge.Body.Bytes(), &c)

	// Cancel refund mid-delay and verify key is released for retry.
	liveSim.mu.Lock()
	liveSim.cfg.LatencyMS = 200
	liveSim.mu.Unlock()
	ctx, cancel := context.WithCancel(context.Background())
	req := httptest.NewRequest(http.MethodPost, "/refunds", strings.NewReader(`{"charge_id":"`+c.ID+`"}`)).WithContext(ctx)
	req.Header.Set("Idempotency-Key", "ref-cancel-1")
	recCancel := httptest.NewRecorder()
	go func() {
		time.Sleep(20 * time.Millisecond)
		cancel()
	}()
	mux.ServeHTTP(recCancel, req)

	liveSim.mu.Lock()
	liveSim.cfg.LatencyMS = 40
	liveSim.mu.Unlock()
	start := time.Now()
	recRefund := doRequest(mux, http.MethodPost, "/refunds", "ref-cancel-1", `{"charge_id":"`+c.ID+`"}`)
	elapsed := time.Since(start)
	if recRefund.Code != http.StatusCreated {
		t.Fatalf("expected 201 on refund retry after cancel, got %d: %s", recRefund.Code, recRefund.Body.String())
	}
	if elapsed < 40*time.Millisecond {
		t.Fatalf("expected refund delay >= 40ms, took %v", elapsed)
	}
}

func TestEvaluationRoutesGatedByEvaluationMode(t *testing.T) {
	stDisabled := newMemStore()
	mDisabled := newMetrics()
	muxDisabled := newMux(mDisabled, newAPI(stDisabled, nil, nil, mDisabled), false)

	if rec := doRequest(muxDisabled, http.MethodPost, "/internal/evaluation/reset", "", ""); rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for /internal/evaluation/reset when EVALUATION_MODE=false, got %d", rec.Code)
	}
	if rec := doRequest(muxDisabled, http.MethodGet, "/internal/evaluation/charges", "", ""); rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for /internal/evaluation/charges when EVALUATION_MODE=false, got %d", rec.Code)
	}

	stEnabled := newMemStore()
	mEnabled := newMetrics()
	muxEnabled := newMux(mEnabled, newAPI(stEnabled, nil, nil, mEnabled), true)

	recEmpty := doRequest(muxEnabled, http.MethodGet, "/internal/evaluation/charges", "", "")
	if recEmpty.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", recEmpty.Code, recEmpty.Body.String())
	}
	if recEmpty.Body.String() != `{"charges":[]}` {
		t.Fatalf("expected {\"charges\":[]}, got %s", recEmpty.Body.String())
	}

	r1 := doRequest(muxEnabled, http.MethodPost, "/charges", "ev-1", `{"order_id":"7","amount_cents":45000,"currency":"BRL"}`)
	r2 := doRequest(muxEnabled, http.MethodPost, "/charges", "ev-2", `{"order_id":"8","amount_cents":20000,"currency":"BRL","simulation":"decline"}`)
	if r1.Code != http.StatusCreated || r2.Code != http.StatusCreated {
		t.Fatalf("failed to create charges: %d, %d", r1.Code, r2.Code)
	}
	var c1, c2 charge
	_ = json.Unmarshal(r1.Body.Bytes(), &c1)
	_ = json.Unmarshal(r2.Body.Bytes(), &c2)

	recList := doRequest(muxEnabled, http.MethodGet, "/internal/evaluation/charges", "", "")
	if recList.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", recList.Code, recList.Body.String())
	}
	var payload struct {
		Charges []evaluationCharge `json:"charges"`
	}
	if err := json.Unmarshal(recList.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if len(payload.Charges) != 2 {
		t.Fatalf("expected 2 charges, got %+v", payload.Charges)
	}
	if payload.Charges[0] != (evaluationCharge{ID: c1.ID, OrderID: "7", AmountCents: 45000, Status: chargeStatusApproved}) {
		t.Fatalf("unexpected first charge: %+v", payload.Charges[0])
	}
	if payload.Charges[1] != (evaluationCharge{ID: c2.ID, OrderID: "8", AmountCents: 20000, Status: chargeStatusDeclined}) {
		t.Fatalf("unexpected second charge: %+v", payload.Charges[1])
	}

	recReset := doRequest(muxEnabled, http.MethodPost, "/internal/evaluation/reset", "", "")
	if recReset.Code != http.StatusNoContent {
		t.Fatalf("expected 204, got %d: %s", recReset.Code, recReset.Body.String())
	}

	recAfter := doRequest(muxEnabled, http.MethodGet, "/internal/evaluation/charges", "", "")
	if recAfter.Code != http.StatusOK || recAfter.Body.String() != `{"charges":[]}` {
		t.Fatalf("expected empty charges after reset, got %d %s", recAfter.Code, recAfter.Body.String())
	}

	// Previously used idempotency key is cleared and can be reused with a different body.
	recReuse := doRequest(muxEnabled, http.MethodPost, "/charges", "ev-1", `{"order_id":"99","amount_cents":1000,"currency":"BRL"}`)
	if recReuse.Code != http.StatusCreated {
		t.Fatalf("expected 201 after reset cleared idempotency keys, got %d: %s", recReuse.Code, recReuse.Body.String())
	}
}
