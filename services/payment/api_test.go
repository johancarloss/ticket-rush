package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"
)

type memKey struct {
	requestHash  string
	status       string
	responseCode int
	responseBody []byte
}

type memStore struct {
	mu      sync.Mutex
	charges map[string]charge
	refunds map[string]refund
	keys    map[string]memKey
}

func newMemStore() *memStore {
	return &memStore{
		charges: make(map[string]charge),
		refunds: make(map[string]refund),
		keys:    make(map[string]memKey),
	}
}

func compositeKey(scope, key string) string {
	return scope + ":" + key
}

func (m *memStore) claimKey(_ context.Context, scope, key, requestHash string) (idempotencyClaim, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	ck := compositeKey(scope, key)
	existing, ok := m.keys[ck]
	if !ok {
		m.keys[ck] = memKey{
			requestHash: requestHash,
			status:      "in_progress",
		}
		return idempotencyClaim{}, nil
	}
	if existing.requestHash != requestHash {
		return idempotencyClaim{}, errIdempotencyKeyReused
	}
	if existing.status == "in_progress" {
		return idempotencyClaim{}, errRequestInProgress
	}
	body := append([]byte(nil), existing.responseBody...)
	return idempotencyClaim{
		replayed:     true,
		statusCode:   existing.responseCode,
		responseBody: body,
	}, nil
}

func (m *memStore) releaseKey(_ context.Context, scope, key string) error {
	m.mu.Lock()
	defer m.mu.Unlock()

	ck := compositeKey(scope, key)
	if existing, ok := m.keys[ck]; ok && existing.status == "in_progress" {
		delete(m.keys, ck)
	}
	return nil
}

func (m *memStore) completeCharge(_ context.Context, key string, c charge, responseBody []byte) (charge, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	m.charges[c.ID] = c
	ck := compositeKey(scopeCharge, key)
	entry := m.keys[ck]
	entry.status = "completed"
	entry.responseCode = http.StatusCreated
	entry.responseBody = append([]byte(nil), responseBody...)
	m.keys[ck] = entry
	return c, nil
}

func (m *memStore) completeRefund(_ context.Context, key, chargeID, refundID string) (refund, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	ck := compositeKey(scopeRefund, key)
	c, ok := m.charges[chargeID]
	if !ok {
		delete(m.keys, ck)
		return refund{}, errChargeNotFound
	}
	switch c.Status {
	case chargeStatusDeclined:
		delete(m.keys, ck)
		return refund{}, errChargeNotRefundable
	case chargeStatusRefunded:
		delete(m.keys, ck)
		return refund{}, errChargeAlreadyRefunded
	}

	now := time.Now().UTC().Truncate(time.Microsecond)
	c.Status = chargeStatusRefunded
	c.RefundedAt = &now
	m.charges[chargeID] = c

	ref := refund{
		ID:          refundID,
		ChargeID:    chargeID,
		OrderID:     c.OrderID,
		AmountCents: c.AmountCents,
		Currency:    c.Currency,
		CreatedAt:   now,
	}
	m.refunds[refundID] = ref

	body, err := json.Marshal(ref)
	if err != nil {
		return refund{}, err
	}
	entry := m.keys[ck]
	entry.status = "completed"
	entry.responseCode = http.StatusCreated
	entry.responseBody = body
	m.keys[ck] = entry
	return ref, nil
}

func (m *memStore) listChargesByOrder(_ context.Context, orderID string) ([]charge, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	items := []charge{}
	for _, c := range m.charges {
		if c.OrderID == orderID {
			items = append(items, c)
		}
	}
	sort.Slice(items, func(i, j int) bool {
		if items[i].CreatedAt.Equal(items[j].CreatedAt) {
			return items[i].ID < items[j].ID
		}
		return items[i].CreatedAt.Before(items[j].CreatedAt)
	})
	return items, nil
}

func (m *memStore) listAllCharges(_ context.Context) ([]charge, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	items := make([]charge, 0, len(m.charges))
	for _, c := range m.charges {
		items = append(items, c)
	}
	sort.Slice(items, func(i, j int) bool {
		if items[i].CreatedAt.Equal(items[j].CreatedAt) {
			return items[i].ID < items[j].ID
		}
		return items[i].CreatedAt.Before(items[j].CreatedAt)
	})
	return items, nil
}

func (m *memStore) getCharge(_ context.Context, chargeID string) (charge, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	c, ok := m.charges[chargeID]
	if !ok {
		return charge{}, errChargeNotFound
	}
	return c, nil
}

func (m *memStore) resetEvaluationData(_ context.Context) error {
	m.mu.Lock()
	defer m.mu.Unlock()

	m.charges = make(map[string]charge)
	m.refunds = make(map[string]refund)
	m.keys = make(map[string]memKey)
	return nil
}

func newTestMux(t *testing.T) (*http.ServeMux, *api, *memStore) {
	t.Helper()
	st := newMemStore()
	sim := newSimulator(simulationConfig{DelayMS: 40})
	m := newMetrics()
	a := newAPI(st, nil, sim, m)
	return newMux(m, a, false), a, st
}

func doRequest(mux *http.ServeMux, method, target, key, body string) *httptest.ResponseRecorder {
	var reader *bytes.Reader
	if body != "" {
		reader = bytes.NewReader([]byte(body))
	} else {
		reader = bytes.NewReader(nil)
	}
	req := httptest.NewRequest(method, target, reader)
	if key != "" {
		req.Header.Set("Idempotency-Key", key)
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	return rec
}

func decodeErrorCode(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	var payload struct {
		Error   string `json:"error"`
		Message string `json:"message"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatalf("failed to decode error JSON %q: %v", rec.Body.String(), err)
	}
	if payload.Message == "" {
		t.Fatalf("expected non-empty error message in %q", rec.Body.String())
	}
	return payload.Error
}

func TestCreateChargeApprovedDeclinedAndDelay(t *testing.T) {
	mux, _, _ := newTestMux(t)

	rec := doRequest(mux, http.MethodPost, "/charges", "charge-1", `{"order_id":"7","amount_cents":40000,"currency":"BRL"}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("expected 201, got %d: %s", rec.Code, rec.Body.String())
	}
	if got := rec.Header().Get("Idempotent-Replayed"); got != "" {
		t.Fatalf("expected no Idempotent-Replayed header on first call, got %q", got)
	}
	var c charge
	if err := json.Unmarshal(rec.Body.Bytes(), &c); err != nil {
		t.Fatal(err)
	}
	if !isValidUUID(c.ID) || c.Status != chargeStatusApproved || c.DeclineReason != nil || c.RefundedAt != nil {
		t.Fatalf("unexpected charge: %+v", c)
	}

	recApprove := doRequest(mux, http.MethodPost, "/charges", "charge-2", `{"order_id":"8","amount_cents":1000,"currency":"BRL","simulation":"approve"}`)
	if recApprove.Code != http.StatusCreated {
		t.Fatalf("expected 201, got %d: %s", recApprove.Code, recApprove.Body.String())
	}
	var cApprove charge
	if err := json.Unmarshal(recApprove.Body.Bytes(), &cApprove); err != nil {
		t.Fatal(err)
	}
	if cApprove.Status != chargeStatusApproved || cApprove.DeclineReason != nil {
		t.Fatalf("expected approved charge, got %+v", cApprove)
	}

	recDecline := doRequest(mux, http.MethodPost, "/charges", "charge-3", `{"order_id":"9","amount_cents":20000,"currency":"BRL","simulation":"decline"}`)
	if recDecline.Code != http.StatusCreated {
		t.Fatalf("expected 201, got %d: %s", recDecline.Code, recDecline.Body.String())
	}
	var cDecline charge
	if err := json.Unmarshal(recDecline.Body.Bytes(), &cDecline); err != nil {
		t.Fatal(err)
	}
	if cDecline.Status != chargeStatusDeclined || cDecline.DeclineReason == nil || *cDecline.DeclineReason != declineReasonCardDeclined {
		t.Fatalf("expected declined charge with card_declined, got %+v", cDecline)
	}

	start := time.Now()
	recDelay := doRequest(mux, http.MethodPost, "/charges", "charge-4", `{"order_id":"10","amount_cents":30000,"currency":"BRL","simulation":"delay"}`)
	elapsed := time.Since(start)
	if recDelay.Code != http.StatusCreated {
		t.Fatalf("expected 201, got %d: %s", recDelay.Code, recDelay.Body.String())
	}
	if elapsed < 40*time.Millisecond {
		t.Fatalf("expected delay of at least 40ms, took %v", elapsed)
	}
	var cDelay charge
	if err := json.Unmarshal(recDelay.Body.Bytes(), &cDelay); err != nil {
		t.Fatal(err)
	}
	if cDelay.Status != chargeStatusApproved {
		t.Fatalf("expected delayed charge to be approved, got %+v", cDelay)
	}
}

func TestCreateChargeIdempotencyReplayReusedAndInProgress(t *testing.T) {
	mux, a, _ := newTestMux(t)
	body := `{"order_id":"7","amount_cents":40000,"currency":"BRL"}`

	first := doRequest(mux, http.MethodPost, "/charges", "charge-7", body)
	if first.Code != http.StatusCreated {
		t.Fatalf("expected 201, got %d", first.Code)
	}

	replay := doRequest(mux, http.MethodPost, "/charges", "charge-7", body)
	if replay.Code != http.StatusCreated {
		t.Fatalf("expected 201 on replay, got %d: %s", replay.Code, replay.Body.String())
	}
	if got := replay.Header().Get("Idempotent-Replayed"); got != "true" {
		t.Fatalf("expected Idempotent-Replayed: true, got %q", got)
	}
	if replay.Body.String() != first.Body.String() {
		t.Fatalf("expected identical replay body\nfirst:  %s\nreplay: %s", first.Body.String(), replay.Body.String())
	}

	reused := doRequest(mux, http.MethodPost, "/charges", "charge-7", `{"order_id":"7","amount_cents":50000,"currency":"BRL"}`)
	if reused.Code != http.StatusConflict {
		t.Fatalf("expected 409, got %d", reused.Code)
	}
	if code := decodeErrorCode(t, reused); code != "idempotency_key_reused" {
		t.Fatalf("expected idempotency_key_reused, got %q", code)
	}

	a.sim.mu.Lock()
	a.sim.cfg.DelayMS = 120
	a.sim.mu.Unlock()
	delayBody := `{"order_id":"11","amount_cents":15000,"currency":"BRL","simulation":"delay"}`
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		done <- doRequest(mux, http.MethodPost, "/charges", "charge-11", delayBody)
	}()

	time.Sleep(25 * time.Millisecond)
	inFlight := doRequest(mux, http.MethodPost, "/charges", "charge-11", delayBody)
	if inFlight.Code != http.StatusConflict {
		t.Fatalf("expected 409 for in-progress request, got %d: %s", inFlight.Code, inFlight.Body.String())
	}
	if code := decodeErrorCode(t, inFlight); code != "request_in_progress" {
		t.Fatalf("expected request_in_progress, got %q", code)
	}
	if got := inFlight.Header().Get("Retry-After"); got != "1" {
		t.Fatalf("expected Retry-After: 1, got %q", got)
	}

	firstDelay := <-done
	if firstDelay.Code != http.StatusCreated {
		t.Fatalf("expected first delayed request to succeed with 201, got %d", firstDelay.Code)
	}
}

func TestCreateChargeDelayCanceledReleasesKey(t *testing.T) {
	mux, a, _ := newTestMux(t)
	a.sim.mu.Lock()
	a.sim.cfg.DelayMS = 200
	a.sim.mu.Unlock()

	ctx, cancel := context.WithCancel(context.Background())
	req := httptest.NewRequest(http.MethodPost, "/charges", strings.NewReader(`{"order_id":"12","amount_cents":1000,"currency":"BRL","simulation":"delay"}`)).WithContext(ctx)
	req.Header.Set("Idempotency-Key", "charge-12")
	rec := httptest.NewRecorder()

	go func() {
		time.Sleep(20 * time.Millisecond)
		cancel()
	}()
	mux.ServeHTTP(rec, req)

	a.sim.mu.Lock()
	a.sim.cfg.DelayMS = 0
	a.sim.mu.Unlock()
	retry := doRequest(mux, http.MethodPost, "/charges", "charge-12", `{"order_id":"12","amount_cents":1000,"currency":"BRL","simulation":"delay"}`)
	if retry.Code != http.StatusCreated {
		t.Fatalf("expected 201 on retry after cancel, got %d: %s", retry.Code, retry.Body.String())
	}
}

func TestCreateChargeValidation(t *testing.T) {
	mux, _, _ := newTestMux(t)

	cases := []struct {
		name     string
		key      string
		body     string
		wantCode string
	}{
		{name: "missing key", key: "", body: `{"order_id":"1","amount_cents":100,"currency":"BRL"}`, wantCode: "missing_idempotency_key"},
		{name: "key too long", key: strings.Repeat("a", 256), body: `{"order_id":"1","amount_cents":100,"currency":"BRL"}`, wantCode: "invalid_request"},
		{name: "malformed json", key: "k1", body: `{bad`, wantCode: "invalid_request"},
		{name: "unknown field", key: "k2", body: `{"order_id":"1","amount_cents":100,"currency":"BRL","extra":true}`, wantCode: "invalid_request"},
		{name: "trailing json", key: "k3", body: `{"order_id":"1","amount_cents":100,"currency":"BRL"}{}`, wantCode: "invalid_request"},
		{name: "empty order_id", key: "k4", body: `{"order_id":"","amount_cents":100,"currency":"BRL"}`, wantCode: "invalid_request"},
		{name: "long order_id", key: "k5", body: `{"order_id":"` + strings.Repeat("x", 65) + `","amount_cents":100,"currency":"BRL"}`, wantCode: "invalid_request"},
		{name: "zero amount", key: "k6", body: `{"order_id":"1","amount_cents":0,"currency":"BRL"}`, wantCode: "invalid_request"},
		{name: "negative amount", key: "k7", body: `{"order_id":"1","amount_cents":-50,"currency":"BRL"}`, wantCode: "invalid_request"},
		{name: "wrong currency", key: "k8", body: `{"order_id":"1","amount_cents":100,"currency":"USD"}`, wantCode: "invalid_request"},
		{name: "invalid simulation", key: "k9", body: `{"order_id":"1","amount_cents":100,"currency":"BRL","simulation":"timeout"}`, wantCode: "invalid_request"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := doRequest(mux, http.MethodPost, "/charges", tc.key, tc.body)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("expected 400, got %d: %s", rec.Code, rec.Body.String())
			}
			if got := decodeErrorCode(t, rec); got != tc.wantCode {
				t.Fatalf("expected error %q, got %q", tc.wantCode, got)
			}
		})
	}
}

func TestListAndGetCharges(t *testing.T) {
	mux, _, _ := newTestMux(t)

	recBad := doRequest(mux, http.MethodGet, "/charges", "", "")
	if recBad.Code != http.StatusBadRequest || decodeErrorCode(t, recBad) != "invalid_request" {
		t.Fatalf("expected 400 invalid_request, got %d: %s", recBad.Code, recBad.Body.String())
	}

	recEmpty := doRequest(mux, http.MethodGet, "/charges?order_id=missing", "", "")
	if recEmpty.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", recEmpty.Code)
	}
	if recEmpty.Body.String() != `{"items":[]}` {
		t.Fatalf("expected {\"items\":[]}, got %s", recEmpty.Body.String())
	}

	r1 := doRequest(mux, http.MethodPost, "/charges", "c-order-7-1", `{"order_id":"7","amount_cents":10000,"currency":"BRL","simulation":"decline"}`)
	time.Sleep(2 * time.Millisecond)
	r2 := doRequest(mux, http.MethodPost, "/charges", "c-order-7-2", `{"order_id":"7","amount_cents":10000,"currency":"BRL","simulation":"approve"}`)
	if r1.Code != http.StatusCreated || r2.Code != http.StatusCreated {
		t.Fatalf("failed to create charges: %d, %d", r1.Code, r2.Code)
	}
	var c1, c2 charge
	_ = json.Unmarshal(r1.Body.Bytes(), &c1)
	_ = json.Unmarshal(r2.Body.Bytes(), &c2)

	recList := doRequest(mux, http.MethodGet, "/charges?order_id=7", "", "")
	if recList.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", recList.Code)
	}
	var list struct {
		Items []charge `json:"items"`
	}
	if err := json.Unmarshal(recList.Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	if len(list.Items) != 2 || list.Items[0].ID != c1.ID || list.Items[1].ID != c2.ID {
		t.Fatalf("expected [%s, %s], got %+v", c1.ID, c2.ID, list.Items)
	}

	recGet := doRequest(mux, http.MethodGet, "/charges/"+c2.ID, "", "")
	if recGet.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", recGet.Code, recGet.Body.String())
	}
	var got charge
	if err := json.Unmarshal(recGet.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.ID != c2.ID || got.Status != chargeStatusApproved {
		t.Fatalf("unexpected charge from GET: %+v", got)
	}

	for _, id := range []string{"not-a-uuid", "3f2b8c1e-9a4d-4e7b-8c21-5d6f7a8b9c0d"} {
		rec404 := doRequest(mux, http.MethodGet, "/charges/"+id, "", "")
		if rec404.Code != http.StatusNotFound || decodeErrorCode(t, rec404) != "charge_not_found" {
			t.Fatalf("expected 404 charge_not_found for %q, got %d: %s", id, rec404.Code, rec404.Body.String())
		}
	}
}

func TestCreateRefundFlows(t *testing.T) {
	mux, _, _ := newTestMux(t)

	recApproved := doRequest(mux, http.MethodPost, "/charges", "shared-key", `{"order_id":"7","amount_cents":40000,"currency":"BRL"}`)
	var approved charge
	_ = json.Unmarshal(recApproved.Body.Bytes(), &approved)

	recDeclined := doRequest(mux, http.MethodPost, "/charges", "charge-declined", `{"order_id":"8","amount_cents":20000,"currency":"BRL","simulation":"decline"}`)
	var declined charge
	_ = json.Unmarshal(recDeclined.Body.Bytes(), &declined)

	recNoKey := doRequest(mux, http.MethodPost, "/refunds", "", `{"charge_id":"`+approved.ID+`"}`)
	if recNoKey.Code != http.StatusBadRequest || decodeErrorCode(t, recNoKey) != "missing_idempotency_key" {
		t.Fatalf("expected 400 missing_idempotency_key, got %d: %s", recNoKey.Code, recNoKey.Body.String())
	}

	recBadID := doRequest(mux, http.MethodPost, "/refunds", "ref-bad", `{"charge_id":"not-a-uuid"}`)
	if recBadID.Code != http.StatusBadRequest || decodeErrorCode(t, recBadID) != "invalid_request" {
		t.Fatalf("expected 400 invalid_request, got %d: %s", recBadID.Code, recBadID.Body.String())
	}

	recNotFound := doRequest(mux, http.MethodPost, "/refunds", "ref-404", `{"charge_id":"3f2b8c1e-9a4d-4e7b-8c21-5d6f7a8b9c0d"}`)
	if recNotFound.Code != http.StatusNotFound || decodeErrorCode(t, recNotFound) != "charge_not_found" {
		t.Fatalf("expected 404 charge_not_found, got %d: %s", recNotFound.Code, recNotFound.Body.String())
	}

	recDeclinedRef := doRequest(mux, http.MethodPost, "/refunds", "ref-declined", `{"charge_id":"`+declined.ID+`"}`)
	if recDeclinedRef.Code != http.StatusUnprocessableEntity || decodeErrorCode(t, recDeclinedRef) != "charge_not_refundable" {
		t.Fatalf("expected 422 charge_not_refundable, got %d: %s", recDeclinedRef.Code, recDeclinedRef.Body.String())
	}

	refBody := `{"charge_id":"` + approved.ID + `"}`
	recRef := doRequest(mux, http.MethodPost, "/refunds", "shared-key", refBody)
	if recRef.Code != http.StatusCreated {
		t.Fatalf("expected 201, got %d: %s", recRef.Code, recRef.Body.String())
	}
	var ref refund
	if err := json.Unmarshal(recRef.Body.Bytes(), &ref); err != nil {
		t.Fatal(err)
	}
	if !isValidUUID(ref.ID) || ref.ChargeID != approved.ID || ref.OrderID != "7" || ref.AmountCents != 40000 || ref.Currency != "BRL" {
		t.Fatalf("unexpected refund: %+v", ref)
	}

	recGet := doRequest(mux, http.MethodGet, "/charges/"+approved.ID, "", "")
	var updated charge
	_ = json.Unmarshal(recGet.Body.Bytes(), &updated)
	if updated.Status != chargeStatusRefunded || updated.RefundedAt == nil {
		t.Fatalf("expected refunded charge with refunded_at, got %+v", updated)
	}

	recReplay := doRequest(mux, http.MethodPost, "/refunds", "shared-key", refBody)
	if recReplay.Code != http.StatusCreated {
		t.Fatalf("expected 201 on refund replay, got %d: %s", recReplay.Code, recReplay.Body.String())
	}
	if got := recReplay.Header().Get("Idempotent-Replayed"); got != "true" {
		t.Fatalf("expected Idempotent-Replayed: true, got %q", got)
	}
	if recReplay.Body.String() != recRef.Body.String() {
		t.Fatalf("expected identical refund replay body\nfirst:  %s\nreplay: %s", recRef.Body.String(), recReplay.Body.String())
	}

	recReused := doRequest(mux, http.MethodPost, "/refunds", "shared-key", `{"charge_id":"`+declined.ID+`"}`)
	if recReused.Code != http.StatusConflict || decodeErrorCode(t, recReused) != "idempotency_key_reused" {
		t.Fatalf("expected 409 idempotency_key_reused, got %d: %s", recReused.Code, recReused.Body.String())
	}

	recAlready := doRequest(mux, http.MethodPost, "/refunds", "refund-other-key", refBody)
	if recAlready.Code != http.StatusConflict || decodeErrorCode(t, recAlready) != "charge_already_refunded" {
		t.Fatalf("expected 409 charge_already_refunded, got %d: %s", recAlready.Code, recAlready.Body.String())
	}
}
