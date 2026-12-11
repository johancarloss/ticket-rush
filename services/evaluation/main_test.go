package main

import (
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

const testKey = "chave-de-teste"

var testNow = time.Date(2026, 12, 2, 15, 0, 0, 0, time.UTC)

// fakeService records the calls it gets and answers each route with a canned status and body.
type fakeService struct {
	mu      sync.Mutex
	calls   []string
	bodies  map[string]string
	answers map[string]string
	status  int
}

func newFake(t *testing.T, answers map[string]string) (*fakeService, string) {
	f := &fakeService{bodies: map[string]string{}, answers: answers, status: http.StatusOK}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		route := r.Method + " " + r.URL.Path
		f.mu.Lock()
		f.calls = append(f.calls, route)
		f.bodies[route] = string(body)
		status := f.status
		f.mu.Unlock()
		w.WriteHeader(status)
		w.Write([]byte(f.answers[route]))
	}))
	t.Cleanup(server.Close)
	return f, server.URL
}

type harness struct {
	inventory, checkout, payment *fakeService
	handler                      http.Handler
}

func newHarness(t *testing.T, orders, charges string) *harness {
	h := &harness{}
	var inv, chk, pay string
	h.inventory, inv = newFake(t, nil)
	h.checkout, chk = newFake(t, map[string]string{"GET /internal/evaluation/orders": orders})
	h.payment, pay = newFake(t, map[string]string{"GET /internal/evaluation/charges": charges})
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	h.handler = routes(logger, testKey, newBackends(inv, chk, pay), func() time.Time { return testNow })
	return h
}

func (h *harness) do(method, path, body string, withKey bool) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	if withKey {
		req.Header.Set("X-Chave-Teste", testKey)
	}
	rec := httptest.NewRecorder()
	h.handler.ServeHTTP(rec, req)
	return rec
}

func TestRoutesRequireTheTestKey(t *testing.T) {
	h := newHarness(t, `{"orders":[]}`, `{"charges":[]}`)
	for _, r := range []struct{ method, path string }{
		{"POST", "/api/_teste/reset"}, {"POST", "/api/_teste/carga"}, {"GET", "/api/_teste/vendas?evento_id=E1"},
	} {
		if rec := h.do(r.method, r.path, "{}", false); rec.Code != http.StatusForbidden {
			t.Errorf("%s %s without key = %d, want 403", r.method, r.path, rec.Code)
		}
		req := httptest.NewRequest(r.method, r.path, strings.NewReader("{}"))
		req.Header.Set("X-Chave-Teste", "outra")
		rec := httptest.NewRecorder()
		h.handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Errorf("%s %s with wrong key = %d, want 403", r.method, r.path, rec.Code)
		}
	}
	if n := len(h.inventory.calls) + len(h.checkout.calls) + len(h.payment.calls); n != 0 {
		t.Fatalf("%d backend calls without a valid key", n)
	}
}

func TestResetCallsEveryService(t *testing.T) {
	h := newHarness(t, "", "")
	if rec := h.do("POST", "/api/_teste/reset", "", true); rec.Code != http.StatusNoContent {
		t.Fatalf("status = %d, want 204", rec.Code)
	}
	for name, f := range map[string]*fakeService{"inventory": h.inventory, "checkout": h.checkout, "payment": h.payment} {
		if len(f.calls) != 1 || f.calls[0] != "POST /internal/evaluation/reset" {
			t.Errorf("%s calls = %v", name, f.calls)
		}
	}
}

func TestResetNamesTheServiceThatFailed(t *testing.T) {
	h := newHarness(t, "", "")
	h.checkout.status = http.StatusInternalServerError
	rec := h.do("POST", "/api/_teste/reset", "", true)
	if rec.Code != http.StatusBadGateway || !strings.Contains(rec.Body.String(), "checkout") {
		t.Fatalf("status = %d, body = %s; want 502 naming the checkout", rec.Code, rec.Body)
	}
}

const kitFile = `{
 "config": {"ttl_reserva_segundos": 20, "atraso_pagamento_ms": 3000},
 "locais": [{"local_id": "SALA", "nome": "Sala VIP", "setores": [
   {"setor": "VIP", "preco": 120000, "filas": 1, "assentos_por_fila": 2, "assentos": ["SALA-VIP-01-001", "SALA-VIP-01-002"]},
   {"setor": "B", "preco": 50000, "filas": 1, "assentos_por_fila": 1, "assentos": ["SALA-B-01-001"]}]}],
 "eventos": [{"evento_id": "E4", "nome": "Noite VIP", "local_id": "SALA", "data": "2026-12-12T20:00:00-03:00"}],
 "usuarios": [{"usuario_id": "U000001", "nome": "Ana", "email": "u1@teste.ufpb.br"}]
}`

func TestLoadConvertsTheKitFile(t *testing.T) {
	h := newHarness(t, "", "")
	rec := h.do("POST", "/api/_teste/carga", kitFile, true)
	if rec.Code != http.StatusCreated {
		t.Fatalf("status = %d, body = %s", rec.Code, rec.Body)
	}

	var load inventoryLoad
	if err := json.Unmarshal([]byte(h.inventory.bodies["POST /internal/evaluation/load"]), &load); err != nil {
		t.Fatal(err)
	}
	if load.HoldTTLSeconds != 20 || len(load.Venues) != 1 || len(load.Venues[0].Sectors) != 2 {
		t.Fatalf("load = %+v", load)
	}
	vip := load.Venues[0].Sectors[0]
	if vip.Sector != "VIP" || vip.PriceCents != 120000 || len(vip.SeatIDs) != 2 {
		t.Errorf("sector = %+v", vip)
	}
	if ev := load.Events[0]; ev.ID != "E4" || ev.VenueID != "SALA" || ev.StartsAt != "2026-12-12T23:00:00Z" {
		t.Errorf("event = %+v, want the date in UTC", ev)
	}

	var simulation map[string]int
	json.Unmarshal([]byte(h.payment.bodies["PUT /internal/simulation"]), &simulation)
	if simulation["delay_ms"] != 3000 || simulation["fail_rate"] != 0 {
		t.Errorf("simulation = %v, want delay_ms 3000 and no global failures", simulation)
	}
	if !strings.Contains(rec.Body.String(), `"assentos":3`) {
		t.Errorf("body = %s, want the seat count", rec.Body)
	}
}

func TestLoadRejectsAFileThatIsNotTheKits(t *testing.T) {
	h := newHarness(t, "", "")
	for _, body := range []string{`{"locais": []}`, `not json`, `{"config":{"ttl_reserva_segundos":0},"locais":[{"local_id":"X"}],"eventos":[{"evento_id":"E1","local_id":"X"}]}`} {
		if rec := h.do("POST", "/api/_teste/carga", body, true); rec.Code != http.StatusBadRequest {
			t.Errorf("body %q: status = %d, want 400", body, rec.Code)
		}
	}
	if len(h.inventory.calls) != 0 {
		t.Fatalf("inventory called with an invalid file: %v", h.inventory.calls)
	}
}

func TestSalesBuildsTheKitFormat(t *testing.T) {
	orders := `{"orders": [
	 {"order_id": "1", "user_id": "U1", "status": "CONFIRMED", "seat_ids": ["A-1", "A-2"], "idempotency_key": "I1-r", "held": true},
	 {"order_id": "2", "user_id": "U2", "status": "RESERVED", "seat_ids": ["A-3"], "idempotency_key": "I2-r", "expires_at": "2026-12-02T15:00:30Z", "held": true},
	 {"order_id": "3", "user_id": "U3", "status": "RESERVED", "seat_ids": ["A-4"], "idempotency_key": "I3-r", "expires_at": "2026-12-02T14:59:00Z", "held": true},
	 {"order_id": "4", "user_id": "U4", "status": "CANCELLED", "cancel_reason": "payment_declined", "seat_ids": ["A-5"], "idempotency_key": "I4-r", "held": true},
	 {"order_id": "5", "user_id": "U5", "status": "CANCELLED", "cancel_reason": "seat_unavailable", "seat_ids": ["A-1"], "idempotency_key": "I5-r", "held": false},
	 {"order_id": "6", "user_id": "U6", "status": "AWAITING_REFUND", "seat_ids": ["A-6"], "idempotency_key": "I6-r", "held": true}
	]}`
	charges := `{"charges": [
	 {"id": "c1", "order_id": "1", "amount_cents": 90000, "status": "approved"},
	 {"id": "c4", "order_id": "4", "amount_cents": 45000, "status": "declined"},
	 {"id": "c6", "order_id": "6", "amount_cents": 45000, "status": "refunded"},
	 {"id": "c9", "order_id": "99", "amount_cents": 45000, "status": "approved"}
	]}`
	h := newHarness(t, orders, charges)
	rec := h.do("GET", "/api/_teste/vendas?evento_id=E1", "", true)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", rec.Code, rec.Body)
	}
	if h.checkout.calls[0] != "GET /internal/evaluation/orders" {
		t.Errorf("checkout calls = %v", h.checkout.calls)
	}

	var got sales
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.EventID != "E1" || len(got.Sold) != 2 || got.Sold[0].ReservationID != "1" || got.Sold[1].SeatID != "A-2" || got.Sold[0].UserID != "U1" {
		t.Errorf("vendas = %+v, want the two seats of order 1", got.Sold)
	}
	if len(got.Charges) != 1 || got.Charges[0].ReservationID != "1" || got.Charges[0].Value != 90000 {
		t.Errorf("pagamentos_aprovados = %+v, want only the approved charge of an order of this event", got.Charges)
	}
	status := map[string]string{}
	for _, r := range got.Reservations {
		status[r.ReservationID] = r.Status
	}
	want := map[string]string{"1": "confirmada", "2": "reservada", "3": "expirada", "4": "recusada", "6": "pendente"}
	if len(status) != len(want) {
		t.Errorf("reservas = %v, want %v (order 5 never held a seat)", status, want)
	}
	for id, s := range want {
		if status[id] != s {
			t.Errorf("order %s: status %q, want %q", id, status[id], s)
		}
	}
}

func TestSalesEmptyListsAreArrays(t *testing.T) {
	h := newHarness(t, `{"orders":[]}`, `{"charges":[]}`)
	body := h.do("GET", "/api/_teste/vendas?evento_id=E2", "", true).Body.String()
	for _, field := range []string{`"vendas":[]`, `"pagamentos_aprovados":[]`, `"reservas":[]`} {
		if !strings.Contains(body, field) {
			t.Errorf("body = %s, want %s (the kit iterates over the lists)", body, field)
		}
	}
	if rec := h.do("GET", "/api/_teste/vendas", "", true); rec.Code != http.StatusBadRequest {
		t.Errorf("without evento_id: status = %d, want 400", rec.Code)
	}
}

// Converts the kit's real data file when KIT_CARGA points to it (it is 4.4 MB and stays out of the repository).
func TestRealKitFile(t *testing.T) {
	path := os.Getenv("KIT_CARGA")
	if path == "" {
		t.Skip("set KIT_CARGA to the kit's dados/carga.json")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var in kitLoad
	if err := json.Unmarshal(data, &in); err != nil {
		t.Fatal(err)
	}
	load, err := toInventoryLoad(in)
	if err != nil {
		t.Fatal(err)
	}
	seats, sectors := 0, 0
	for _, v := range load.Venues {
		sectors += len(v.Sectors)
		for _, s := range v.Sectors {
			seats += len(s.SeatIDs)
		}
	}
	if len(load.Venues) != 4 || sectors != 13 || seats != 21450 || len(load.Events) != 5 || load.HoldTTLSeconds != 20 {
		t.Fatalf("venues=%d sectors=%d seats=%d events=%d ttl=%d; want 4, 13, 21450, 5, 20 (kit README)",
			len(load.Venues), sectors, seats, len(load.Events), load.HoldTTLSeconds)
	}
}
