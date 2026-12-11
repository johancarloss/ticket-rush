// evaluation answers the test routes of the course's evaluation kit (/_teste/reset, /_teste/carga, /_teste/vendas)
// by calling internal routes of the Inventory, the Checkout and the Payment (ADR-011, docs/contracts/EVALUATION.md).
// It keeps no state and only runs with the "evaluation" Compose profile.
package main

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"
)

// The kit's carga.json has about 4.4 MB; the national-scale data of the kit's README passes 100 MB.
const maxLoadBytes = 256 << 20

func main() {
	healthcheck := flag.Bool("healthcheck", false, "check /health on the local server and exit")
	flag.Parse()
	port := envOr("PORT", "8080")
	if *healthcheck {
		os.Exit(runHealthcheck(port))
	}

	logger := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	key := mustEnv("EVALUATION_KEY")
	back := newBackends(
		envOr("INVENTORY_URL", "http://inventory:8080"),
		envOr("CHECKOUT_URL", "http://checkout:8080"),
		envOr("PAYMENT_URL", "http://payment:8080"),
	)

	server := &http.Server{
		Addr:              ":" + port,
		Handler:           routes(logger, key, back, time.Now),
		ReadHeaderTimeout: 5 * time.Second,
	}
	go func() {
		logger.Info("evaluation listening", "port", port)
		if err := server.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			logger.Error("server failed", "error", err)
			os.Exit(1)
		}
	}()

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	<-ctx.Done()
	shutdown, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := server.Shutdown(shutdown); err != nil {
		logger.Error("shutdown failed", "error", err)
	}
}

func routes(logger *slog.Logger, key string, back *backends, now func() time.Time) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	})
	mux.Handle("POST /api/_teste/reset", requireKey(key, func(w http.ResponseWriter, r *http.Request) {
		if err := back.reset(r.Context()); err != nil {
			fail(w, logger, "reset", err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	mux.Handle("POST /api/_teste/carga", requireKey(key, func(w http.ResponseWriter, r *http.Request) {
		var in kitLoad
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxLoadBytes)).Decode(&in); err != nil {
			writeJSON(w, http.StatusBadRequest, errorBody("invalid_load", "body is not the kit's carga.json: "+err.Error()))
			return
		}
		load, err := toInventoryLoad(in)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, errorBody("invalid_load", err.Error()))
			return
		}
		started := time.Now()
		if err := back.load(r.Context(), load, in.Config.PaymentDelayMS); err != nil {
			fail(w, logger, "load", err)
			return
		}
		seats := 0
		for _, v := range load.Venues {
			for _, s := range v.Sectors {
				seats += len(s.SeatIDs)
			}
		}
		logger.Info("load done", "events", len(load.Events), "seats", seats, "hold_ttl_seconds", load.HoldTTLSeconds,
			"duration_ms", time.Since(started).Milliseconds())
		writeJSON(w, http.StatusCreated, map[string]int{"eventos": len(load.Events), "assentos": seats})
	}))
	mux.Handle("GET /api/_teste/vendas", requireKey(key, func(w http.ResponseWriter, r *http.Request) {
		eventID := r.URL.Query().Get("evento_id")
		if eventID == "" {
			writeJSON(w, http.StatusBadRequest, errorBody("missing_event", "evento_id is required"))
			return
		}
		orders, err := back.orders(r.Context(), eventID)
		if err != nil {
			fail(w, logger, "sales", err)
			return
		}
		charges, err := back.charges(r.Context())
		if err != nil {
			fail(w, logger, "sales", err)
			return
		}
		writeJSON(w, http.StatusOK, buildSales(eventID, orders, charges, now()))
	}))
	return mux
}

// requireKey lets the request through only with the X-Chave-Teste header the kit's adapter sends.
func requireKey(key string, next http.HandlerFunc) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if subtle.ConstantTimeCompare([]byte(r.Header.Get("X-Chave-Teste")), []byte(key)) != 1 {
			writeJSON(w, http.StatusForbidden, errorBody("forbidden", "missing or wrong X-Chave-Teste"))
			return
		}
		next(w, r)
	})
}

func fail(w http.ResponseWriter, logger *slog.Logger, operation string, err error) {
	logger.Error(operation+" failed", "error", err.Error())
	var be *backendError
	if errors.As(err, &be) {
		writeJSON(w, http.StatusBadGateway, errorBody("backend_failed", err.Error()))
		return
	}
	writeJSON(w, http.StatusInternalServerError, errorBody("internal_error", err.Error()))
}

func errorBody(code, message string) map[string]string {
	return map[string]string{"error": code, "message": message}
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(body)
}

func runHealthcheck(port string) int {
	client := http.Client{Timeout: 2 * time.Second}
	resp, err := client.Get("http://127.0.0.1:" + port + "/health")
	if err != nil {
		return 1
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return 1
	}
	return 0
}

func mustEnv(key string) string {
	value := os.Getenv(key)
	if value == "" {
		fmt.Fprintf(os.Stderr, "missing required environment variable %s\n", key)
		os.Exit(1)
	}
	return value
}

func envOr(key, fallback string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return fallback
}
