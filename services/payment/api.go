package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"time"
)

const (
	maxRequestBodyBytes = 1 << 20
)

type api struct {
	store   paymentStore
	logger  *slog.Logger
	sim     *simulator
	metrics *metrics
}

func newAPI(store paymentStore, logger *slog.Logger, sim *simulator, m *metrics) *api {
	if logger == nil {
		logger = slog.New(slog.NewJSONHandler(io.Discard, nil))
	}
	if sim == nil {
		sim = newSimulator(defaultSimulationConfig())
	}
	return &api{
		store:   store,
		logger:  logger,
		sim:     sim,
		metrics: m,
	}
}

func (a *api) handleCreateCharge(w http.ResponseWriter, r *http.Request) {
	started := time.Now()
	key, ok := readIdempotencyKey(w, r)
	if !ok {
		return
	}

	var req chargeRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}
	if msg := validateChargeRequest(req); msg != "" {
		writeError(w, http.StatusBadRequest, "invalid_request", msg)
		return
	}

	reqHash, err := hashRequest(req)
	if err != nil {
		a.metrics.recordCharge("error", started)
		a.logger.Error("hash charge request failed", "error", err)
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error, retry with the same Idempotency-Key")
		return
	}

	claim, err := a.store.claimKey(r.Context(), scopeCharge, key, reqHash)
	if err != nil {
		a.metrics.recordCharge("error", started)
		a.handleClaimError(w, key, err)
		return
	}
	if claim.replayed {
		a.metrics.recordCharge("replayed", started)
		w.Header().Set("Idempotent-Replayed", "true")
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(claim.statusCode)
		w.Write(claim.responseBody)
		return
	}

	if !sleepWithContext(r.Context(), a.sim.chargeDelay(req.Simulation)) {
		a.metrics.recordCharge("error", started)
		_ = a.store.releaseKey(context.WithoutCancel(r.Context()), scopeCharge, key)
		return
	}

	id, err := newUUID()
	if err != nil {
		a.metrics.recordCharge("error", started)
		_ = a.store.releaseKey(context.WithoutCancel(r.Context()), scopeCharge, key)
		a.logger.Error("generate charge id failed", "error", err)
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error, retry with the same Idempotency-Key")
		return
	}

	status := chargeStatusApproved
	var declineReason *string
	if a.sim.shouldDecline(req.Simulation) {
		status = chargeStatusDeclined
		reason := declineReasonCardDeclined
		declineReason = &reason
	}

	c := charge{
		ID:            id,
		OrderID:       req.OrderID,
		AmountCents:   req.AmountCents,
		Currency:      req.Currency,
		Status:        status,
		DeclineReason: declineReason,
		CreatedAt:     time.Now().UTC().Truncate(time.Microsecond),
	}

	body, err := json.Marshal(c)
	if err != nil {
		a.metrics.recordCharge("error", started)
		_ = a.store.releaseKey(context.WithoutCancel(r.Context()), scopeCharge, key)
		a.logger.Error("marshal charge failed", "error", err)
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error, retry with the same Idempotency-Key")
		return
	}

	if _, err := a.store.completeCharge(r.Context(), key, c, body); err != nil {
		a.metrics.recordCharge("error", started)
		_ = a.store.releaseKey(context.WithoutCancel(r.Context()), scopeCharge, key)
		a.logger.Error("complete charge failed", "error", err, "order_id", sanitizeLogValue(req.OrderID))
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error, retry with the same Idempotency-Key")
		return
	}

	if a.sim.shouldErrorAfterCharge(c.Status) {
		a.metrics.recordCharge("error_after_charge", started)
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error, retry with the same Idempotency-Key")
		return
	}

	a.metrics.recordCharge(c.Status, started)
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusCreated)
	w.Write(body)
}

func (a *api) handleListCharges(w http.ResponseWriter, r *http.Request) {
	orderID := r.URL.Query().Get("order_id")
	if len(orderID) < 1 || len(orderID) > 64 {
		writeError(w, http.StatusBadRequest, "invalid_request", "order_id query parameter must be between 1 and 64 characters")
		return
	}

	items, err := a.store.listChargesByOrder(r.Context(), orderID)
	if err != nil {
		a.logger.Error("list charges failed", "error", err, "order_id", sanitizeLogValue(orderID))
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
		return
	}
	if items == nil {
		items = []charge{}
	}

	writeJSON(w, http.StatusOK, struct {
		Items []charge `json:"items"`
	}{Items: items})
}

func (a *api) handleGetCharge(w http.ResponseWriter, r *http.Request) {
	chargeID := r.PathValue("charge_id")
	if !isValidUUID(chargeID) {
		writeError(w, http.StatusNotFound, "charge_not_found", fmt.Sprintf("no charge with id %s", chargeID))
		return
	}

	c, err := a.store.getCharge(r.Context(), chargeID)
	if errors.Is(err, errChargeNotFound) {
		writeError(w, http.StatusNotFound, "charge_not_found", fmt.Sprintf("no charge with id %s", chargeID))
		return
	}
	if err != nil {
		a.logger.Error("get charge failed", "error", err, "charge_id", sanitizeLogValue(chargeID))
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
		return
	}

	writeJSON(w, http.StatusOK, c)
}

func (a *api) handleCreateRefund(w http.ResponseWriter, r *http.Request) {
	key, ok := readIdempotencyKey(w, r)
	if !ok {
		return
	}

	var req refundRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}
	if !isValidUUID(req.ChargeID) {
		writeError(w, http.StatusBadRequest, "invalid_request", "charge_id must be a valid UUID")
		return
	}

	reqHash, err := hashRequest(req)
	if err != nil {
		a.metrics.recordRefund("error")
		a.logger.Error("hash refund request failed", "error", err)
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error, retry with the same Idempotency-Key")
		return
	}

	claim, err := a.store.claimKey(r.Context(), scopeRefund, key, reqHash)
	if err != nil {
		a.metrics.recordRefund("error")
		a.handleClaimError(w, key, err)
		return
	}
	if claim.replayed {
		a.metrics.recordRefund("replayed")
		w.Header().Set("Idempotent-Replayed", "true")
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(claim.statusCode)
		w.Write(claim.responseBody)
		return
	}

	if !sleepWithContext(r.Context(), a.sim.refundDelay()) {
		a.metrics.recordRefund("error")
		_ = a.store.releaseKey(context.WithoutCancel(r.Context()), scopeRefund, key)
		return
	}

	refundID, err := newUUID()
	if err != nil {
		a.metrics.recordRefund("error")
		_ = a.store.releaseKey(context.WithoutCancel(r.Context()), scopeRefund, key)
		a.logger.Error("generate refund id failed", "error", err)
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error, retry with the same Idempotency-Key")
		return
	}

	ref, err := a.store.completeRefund(r.Context(), key, req.ChargeID, refundID)
	if err != nil {
		switch {
		case errors.Is(err, errChargeNotFound):
			a.metrics.recordRefund("not_found")
			writeError(w, http.StatusNotFound, "charge_not_found", fmt.Sprintf("no charge with id %s", req.ChargeID))
		case errors.Is(err, errChargeNotRefundable):
			a.metrics.recordRefund("not_refundable")
			writeError(w, http.StatusUnprocessableEntity, "charge_not_refundable", "only approved charges can be refunded")
		case errors.Is(err, errChargeAlreadyRefunded):
			a.metrics.recordRefund("already_refunded")
			writeError(w, http.StatusConflict, "charge_already_refunded", fmt.Sprintf("charge %s was already refunded", req.ChargeID))
		default:
			a.metrics.recordRefund("error")
			_ = a.store.releaseKey(context.WithoutCancel(r.Context()), scopeRefund, key)
			a.logger.Error("complete refund failed", "error", err, "charge_id", sanitizeLogValue(req.ChargeID))
			writeError(w, http.StatusInternalServerError, "internal_error", "internal error, retry with the same Idempotency-Key")
		}
		return
	}

	a.metrics.recordRefund("refunded")
	writeJSON(w, http.StatusCreated, ref)
}

func (a *api) handleGetSimulation(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, a.sim.get())
}

func (a *api) handleUpdateSimulation(w http.ResponseWriter, r *http.Request) {
	var req simulationUpdateRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}
	cfg, msg := a.sim.update(req)
	if msg != "" {
		writeError(w, http.StatusBadRequest, "invalid_request", msg)
		return
	}
	writeJSON(w, http.StatusOK, cfg)
}

func (a *api) handleEvaluationReset(w http.ResponseWriter, r *http.Request) {
	if err := a.store.resetEvaluationData(r.Context()); err != nil {
		a.logger.Error("reset evaluation data failed", "error", err)
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

type evaluationCharge struct {
	ID          string `json:"id"`
	OrderID     string `json:"order_id"`
	AmountCents int64  `json:"amount_cents"`
	Status      string `json:"status"`
}

func (a *api) handleEvaluationListCharges(w http.ResponseWriter, r *http.Request) {
	charges, err := a.store.listAllCharges(r.Context())
	if err != nil {
		a.logger.Error("list evaluation charges failed", "error", err)
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
		return
	}
	out := make([]evaluationCharge, 0, len(charges))
	for _, c := range charges {
		out = append(out, evaluationCharge{
			ID:          c.ID,
			OrderID:     c.OrderID,
			AmountCents: c.AmountCents,
			Status:      c.Status,
		})
	}
	writeJSON(w, http.StatusOK, struct {
		Charges []evaluationCharge `json:"charges"`
	}{Charges: out})
}

func sleepWithContext(ctx context.Context, d time.Duration) bool {
	if d <= 0 {
		return true
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-timer.C:
		return true
	case <-ctx.Done():
		return false
	}
}

func (a *api) handleClaimError(w http.ResponseWriter, key string, err error) {
	switch {
	case errors.Is(err, errIdempotencyKeyReused):
		writeError(w, http.StatusConflict, "idempotency_key_reused", fmt.Sprintf("Idempotency-Key %s was already used with a different request body", key))
	case errors.Is(err, errRequestInProgress):
		w.Header().Set("Retry-After", "1")
		writeError(w, http.StatusConflict, "request_in_progress", fmt.Sprintf("a request with Idempotency-Key %s is still being processed", key))
	default:
		a.logger.Error("claim idempotency key failed", "error", err)
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error, retry with the same Idempotency-Key")
	}
}

func readIdempotencyKey(w http.ResponseWriter, r *http.Request) (string, bool) {
	key := r.Header.Get("Idempotency-Key")
	if key == "" {
		writeError(w, http.StatusBadRequest, "missing_idempotency_key", "Idempotency-Key header is required")
		return "", false
	}
	if len(key) > 255 {
		writeError(w, http.StatusBadRequest, "invalid_request", "Idempotency-Key header must be at most 255 characters")
		return "", false
	}
	return key, true
}

func validateChargeRequest(req chargeRequest) string {
	if len(req.OrderID) < 1 || len(req.OrderID) > 64 {
		return "order_id must be between 1 and 64 characters"
	}
	if req.AmountCents < 1 {
		return "amount_cents must be greater than zero"
	}
	if req.Currency != "BRL" {
		return "currency must be BRL"
	}
	switch req.Simulation {
	case "", "approve", "decline", "delay":
		return ""
	default:
		return "simulation must be one of approve, decline, delay"
	}
}

func decodeJSON(r *http.Request, dst any) error {
	dec := json.NewDecoder(io.LimitReader(r.Body, maxRequestBodyBytes))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return fmt.Errorf("invalid JSON body: %w", err)
	}
	var extra any
	if err := dec.Decode(&extra); !errors.Is(err, io.EOF) {
		return errors.New("request body must contain a single JSON object")
	}
	return nil
}

func hashRequest(v any) (string, error) {
	b, err := json.Marshal(v)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:]), nil
}

func sanitizeLogValue(s string) string {
	s = strings.ReplaceAll(s, "\n", "")
	return strings.ReplaceAll(s, "\r", "")
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	body, err := json.Marshal(payload)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	w.Write(body)
}

func writeError(w http.ResponseWriter, status int, code, message string) {
	body, _ := json.Marshal(struct {
		Error   string `json:"error"`
		Message string `json:"message"`
	}{
		Error:   code,
		Message: message,
	})
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	w.Write(body)
}
