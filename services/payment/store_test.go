package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

func testPGStore(t *testing.T) *pgStore {
	t.Helper()
	url := os.Getenv("PAYMENT_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("PAYMENT_TEST_DATABASE_URL not set; integration test skipped")
	}
	pool, err := pgxpool.New(context.Background(), url)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	s := &pgStore{pool: pool}
	if err := s.migrate(context.Background()); err != nil {
		t.Fatal(err)
	}
	return s
}

func uniqueID(t *testing.T, prefix string) string {
	t.Helper()
	b := make([]byte, 6)
	if _, err := rand.Read(b); err != nil {
		t.Fatal(err)
	}
	return prefix + "-" + hex.EncodeToString(b)
}

func TestPGConcurrentChargesCreateSingleRow(t *testing.T) {
	s := testPGStore(t)
	mux := newMux(newMetrics(), newAPI(s, nil, nil, nil), false)

	orderID := uniqueID(t, "order")
	key := uniqueID(t, "charge-key")
	body := `{"order_id":"` + orderID + `","amount_cents":40000,"currency":"BRL"}`

	var wg sync.WaitGroup
	var mu sync.Mutex
	createdIDs := make(map[string]struct{})
	inProgress := 0

	for range 10 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			rec := doRequest(mux, http.MethodPost, "/charges", key, body)
			switch rec.Code {
			case http.StatusCreated:
				var c charge
				if err := json.Unmarshal(rec.Body.Bytes(), &c); err != nil {
					t.Errorf("decode charge: %v", err)
					return
				}
				mu.Lock()
				createdIDs[c.ID] = struct{}{}
				mu.Unlock()
			case http.StatusConflict:
				if code := decodeErrorCode(t, rec); code != "request_in_progress" {
					t.Errorf("unexpected 409 error code: %s", code)
					return
				}
				mu.Lock()
				inProgress++
				mu.Unlock()
			default:
				t.Errorf("unexpected status %d: %s", rec.Code, rec.Body.String())
			}
		}()
	}
	wg.Wait()

	if len(createdIDs) != 1 {
		t.Fatalf("expected exactly 1 charge ID across concurrent calls, got %d (%v, in_progress=%d)", len(createdIDs), createdIDs, inProgress)
	}
	var expectedID string
	for id := range createdIDs {
		expectedID = id
	}

	var count int
	if err := s.pool.QueryRow(context.Background(), `SELECT count(*) FROM charges WHERE order_id = $1`, orderID).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 1 {
		t.Fatalf("expected 1 charge row in DB, got %d", count)
	}

	replay := doRequest(mux, http.MethodPost, "/charges", key, body)
	if replay.Code != http.StatusCreated {
		t.Fatalf("expected 201 on replay, got %d: %s", replay.Code, replay.Body.String())
	}
	if got := replay.Header().Get("Idempotent-Replayed"); got != "true" {
		t.Fatalf("expected Idempotent-Replayed: true, got %q", got)
	}
	var replayedCharge charge
	if err := json.Unmarshal(replay.Body.Bytes(), &replayedCharge); err != nil {
		t.Fatal(err)
	}
	if replayedCharge.ID != expectedID {
		t.Fatalf("expected replay charge ID %s, got %s", expectedID, replayedCharge.ID)
	}
}

func TestPGConcurrentAndRepeatedRefundsCreateSingleRow(t *testing.T) {
	s := testPGStore(t)
	mux := newMux(newMetrics(), newAPI(s, nil, nil, nil), false)

	orderID := uniqueID(t, "order")
	chargeRec := doRequest(mux, http.MethodPost, "/charges", uniqueID(t, "charge"), `{"order_id":"`+orderID+`","amount_cents":25000,"currency":"BRL"}`)
	if chargeRec.Code != http.StatusCreated {
		t.Fatalf("create charge failed: %d %s", chargeRec.Code, chargeRec.Body.String())
	}
	var c charge
	if err := json.Unmarshal(chargeRec.Body.Bytes(), &c); err != nil {
		t.Fatal(err)
	}

	refundKey := uniqueID(t, "refund-key")
	refundBody := `{"charge_id":"` + c.ID + `"}`

	var wg sync.WaitGroup
	var mu sync.Mutex
	refundIDs := make(map[string]struct{})
	for range 10 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			rec := doRequest(mux, http.MethodPost, "/refunds", refundKey, refundBody)
			switch rec.Code {
			case http.StatusCreated:
				var ref refund
				if err := json.Unmarshal(rec.Body.Bytes(), &ref); err != nil {
					t.Errorf("decode refund: %v", err)
					return
				}
				mu.Lock()
				refundIDs[ref.ID] = struct{}{}
				mu.Unlock()
			case http.StatusConflict:
				if code := decodeErrorCode(t, rec); code != "request_in_progress" {
					t.Errorf("unexpected 409 error code: %s", code)
				}
			default:
				t.Errorf("unexpected status %d: %s", rec.Code, rec.Body.String())
			}
		}()
	}
	wg.Wait()

	if len(refundIDs) != 1 {
		t.Fatalf("expected 1 refund ID, got %d", len(refundIDs))
	}
	var expectedRefundID string
	for id := range refundIDs {
		expectedRefundID = id
	}

	replay := doRequest(mux, http.MethodPost, "/refunds", refundKey, refundBody)
	if replay.Code != http.StatusCreated || replay.Header().Get("Idempotent-Replayed") != "true" {
		t.Fatalf("expected 201 replayed, got %d (header=%q): %s", replay.Code, replay.Header().Get("Idempotent-Replayed"), replay.Body.String())
	}
	var replayedRefund refund
	if err := json.Unmarshal(replay.Body.Bytes(), &replayedRefund); err != nil {
		t.Fatal(err)
	}
	if replayedRefund.ID != expectedRefundID {
		t.Fatalf("expected refund ID %s, got %s", expectedRefundID, replayedRefund.ID)
	}

	other := doRequest(mux, http.MethodPost, "/refunds", uniqueID(t, "refund-other"), refundBody)
	if other.Code != http.StatusConflict || decodeErrorCode(t, other) != "charge_already_refunded" {
		t.Fatalf("expected 409 charge_already_refunded, got %d: %s", other.Code, other.Body.String())
	}

	var count int
	if err := s.pool.QueryRow(context.Background(), `SELECT count(*) FROM refunds WHERE charge_id = $1`, c.ID).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 1 {
		t.Fatalf("expected 1 refund row in DB, got %d", count)
	}
}

func TestPGIdempotencyKeyReusedWithDifferentBody(t *testing.T) {
	s := testPGStore(t)
	mux := newMux(newMetrics(), newAPI(s, nil, nil, nil), false)

	key := uniqueID(t, "reuse-key")
	orderID := uniqueID(t, "order")
	first := doRequest(mux, http.MethodPost, "/charges", key, `{"order_id":"`+orderID+`","amount_cents":10000,"currency":"BRL"}`)
	if first.Code != http.StatusCreated {
		t.Fatalf("expected 201, got %d", first.Code)
	}

	second := doRequest(mux, http.MethodPost, "/charges", key, `{"order_id":"`+orderID+`","amount_cents":20000,"currency":"BRL"}`)
	if second.Code != http.StatusConflict || decodeErrorCode(t, second) != "idempotency_key_reused" {
		t.Fatalf("expected 409 idempotency_key_reused, got %d: %s", second.Code, second.Body.String())
	}
}

func TestPGListChargesByOrderOldestToNewest(t *testing.T) {
	s := testPGStore(t)
	mux := newMux(newMetrics(), newAPI(s, nil, nil, nil), false)

	orderID := uniqueID(t, "order")
	r1 := doRequest(mux, http.MethodPost, "/charges", uniqueID(t, "c1"), `{"order_id":"`+orderID+`","amount_cents":10000,"currency":"BRL","simulation":"decline"}`)
	time.Sleep(5 * time.Millisecond)
	r2 := doRequest(mux, http.MethodPost, "/charges", uniqueID(t, "c2"), `{"order_id":"`+orderID+`","amount_cents":10000,"currency":"BRL","simulation":"approve"}`)
	if r1.Code != http.StatusCreated || r2.Code != http.StatusCreated {
		t.Fatalf("failed to create charges: %d, %d", r1.Code, r2.Code)
	}
	var c1, c2 charge
	_ = json.Unmarshal(r1.Body.Bytes(), &c1)
	_ = json.Unmarshal(r2.Body.Bytes(), &c2)

	listRec := doRequest(mux, http.MethodGet, "/charges?order_id="+orderID, "", "")
	if listRec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", listRec.Code, listRec.Body.String())
	}
	var list struct {
		Items []charge `json:"items"`
	}
	if err := json.Unmarshal(listRec.Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	if len(list.Items) != 2 || list.Items[0].ID != c1.ID || list.Items[1].ID != c2.ID {
		t.Fatalf("expected [%s, %s], got %+v", c1.ID, c2.ID, list.Items)
	}
}

func TestPGEvaluationListAllChargesAndReset(t *testing.T) {
	s := testPGStore(t)
	mux := newMux(newMetrics(), newAPI(s, nil, nil, nil), true)

	orderID := uniqueID(t, "eval-order")
	chargeKey := uniqueID(t, "eval-charge")
	rCharge := doRequest(mux, http.MethodPost, "/charges", chargeKey, `{"order_id":"`+orderID+`","amount_cents":15000,"currency":"BRL"}`)
	if rCharge.Code != http.StatusCreated {
		t.Fatalf("create charge failed: %d %s", rCharge.Code, rCharge.Body.String())
	}
	var c charge
	if err := json.Unmarshal(rCharge.Body.Bytes(), &c); err != nil {
		t.Fatal(err)
	}

	rRefund := doRequest(mux, http.MethodPost, "/refunds", uniqueID(t, "eval-refund"), `{"charge_id":"`+c.ID+`"}`)
	if rRefund.Code != http.StatusCreated {
		t.Fatalf("create refund failed: %d %s", rRefund.Code, rRefund.Body.String())
	}

	all, err := s.listAllCharges(context.Background())
	if err != nil {
		t.Fatalf("listAllCharges failed: %v", err)
	}
	found := false
	for _, item := range all {
		if item.ID == c.ID && item.Status == chargeStatusRefunded {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("expected charge %s in listAllCharges output", c.ID)
	}

	rReset := doRequest(mux, http.MethodPost, "/internal/evaluation/reset", "", "")
	if rReset.Code != http.StatusNoContent {
		t.Fatalf("expected 204 on evaluation reset, got %d: %s", rReset.Code, rReset.Body.String())
	}

	rListAfter := doRequest(mux, http.MethodGet, "/internal/evaluation/charges", "", "")
	if rListAfter.Code != http.StatusOK {
		t.Fatalf("expected 200 on evaluation charges after reset, got %d: %s", rListAfter.Code, rListAfter.Body.String())
	}
	if rListAfter.Body.String() != `{"charges":[]}` {
		t.Fatalf("expected empty charges after reset, got %s", rListAfter.Body.String())
	}

	var refundsCount, keysCount int
	if err := s.pool.QueryRow(context.Background(), `SELECT count(*) FROM refunds`).Scan(&refundsCount); err != nil {
		t.Fatal(err)
	}
	if err := s.pool.QueryRow(context.Background(), `SELECT count(*) FROM idempotency_keys`).Scan(&keysCount); err != nil {
		t.Fatal(err)
	}
	if refundsCount != 0 || keysCount != 0 {
		t.Fatalf("expected 0 refunds and 0 idempotency_keys after reset, got refunds=%d keys=%d", refundsCount, keysCount)
	}
}
