package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

func main() {
	healthcheck := flag.Bool("healthcheck", false, "check /health on the local server and exit")
	flag.Parse()

	port := envOr("PORT", "8080")

	if *healthcheck {
		os.Exit(runHealthcheck(port))
	}

	logger := slog.New(slog.NewJSONHandler(os.Stdout, nil))

	shutdownTracing, err := setupTracing(context.Background())
	if err != nil {
		logger.Error("tracing setup failed", "error", err)
		os.Exit(1)
	}
	telemetry := newMetrics()

	simCfg, err := loadSimulationConfigFromEnv(os.Getenv)
	if err != nil {
		logger.Error("invalid simulation configuration", "error", err)
		os.Exit(1)
	}
	evaluationMode := os.Getenv("EVALUATION_MODE") == "true"

	pool, err := pgxpool.New(context.Background(), mustEnv("DATABASE_URL"))
	if err != nil {
		logger.Error("invalid DATABASE_URL", "error", err)
		os.Exit(1)
	}
	defer pool.Close()

	st := &pgStore{pool: pool}
	migrateCtx, cancelMigrate := context.WithTimeout(context.Background(), 30*time.Second)
	err = st.migrate(migrateCtx)
	cancelMigrate()
	if err != nil {
		logger.Error("creating tables failed", "error", err)
		os.Exit(1)
	}

	server := &http.Server{
		Addr:              ":" + port,
		Handler:           traced(newMux(telemetry, newAPI(st, logger, newSimulator(simCfg), telemetry), evaluationMode)),
		ReadHeaderTimeout: 5 * time.Second,
	}

	go func() {
		logger.Info("payment listening", "port", port)
		if err := server.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			logger.Error("server failed", "error", err)
			os.Exit(1)
		}
	}()

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	<-ctx.Done()

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := server.Shutdown(shutdownCtx); err != nil {
		logger.Error("shutdown failed", "error", err)
	}
	if err := shutdownTracing(shutdownCtx); err != nil {
		logger.Error("tracing shutdown failed", "error", err)
	}
	logger.Info("payment stopped")
}

func newMux(m *metrics, a *api, evaluationMode bool) *http.ServeMux {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", handleHealth)
	mux.Handle("GET /metrics", m.handler())
	if a != nil {
		mux.HandleFunc("POST /charges", m.observeHTTP("/charges", a.handleCreateCharge))
		mux.HandleFunc("GET /charges", m.observeHTTP("/charges", a.handleListCharges))
		mux.HandleFunc("GET /charges/{charge_id}", m.observeHTTP("/charges/{charge_id}", a.handleGetCharge))
		mux.HandleFunc("POST /refunds", m.observeHTTP("/refunds", a.handleCreateRefund))
		mux.HandleFunc("GET /internal/simulation", m.observeHTTP("/internal/simulation", a.handleGetSimulation))
		mux.HandleFunc("PUT /internal/simulation", m.observeHTTP("/internal/simulation", a.handleUpdateSimulation))
		if evaluationMode {
			mux.HandleFunc("POST /internal/evaluation/reset", m.observeHTTP("/internal/evaluation/reset", a.handleEvaluationReset))
			mux.HandleFunc("GET /internal/evaluation/charges", m.observeHTTP("/internal/evaluation/charges", a.handleEvaluationListCharges))
		}
	}
	return mux
}

func handleHealth(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.Write([]byte(`{"status":"ok"}`))
}

func runHealthcheck(port string) int {
	return healthcheckURL("http://127.0.0.1:" + port + "/health")
}

func healthcheckURL(url string) int {
	client := http.Client{Timeout: 2 * time.Second}
	resp, err := client.Get(url)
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
