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
	"github.com/redis/go-redis/v9"
)

const (
	ticketsStream     = "tickets.issued"
	notificationGroup = "notification"
)

func main() {
	healthcheck := flag.Bool("healthcheck", false, "check /health on the local server and exit")
	flag.Parse()

	port := envOr("PORT", "8080")

	if *healthcheck {
		os.Exit(runHealthcheck(port))
	}

	logger := slog.New(slog.NewJSONHandler(os.Stdout, nil))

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

	mail := newSMTPMailer(envOr("SMTP_ADDR", "mailpit:1025"), envOr("SMTP_FROM", "no-reply@ticketrush.local"))

	redisClient := redis.NewClient(&redis.Options{Addr: envOr("REDIS_ADDR", "redis:6379")})
	defer redisClient.Close()

	consumerName, err := os.Hostname()
	if err != nil {
		logger.Error("hostname unavailable", "error", err)
		os.Exit(1)
	}
	tickets := newConsumer(redisClient, ticketsStream, notificationGroup, consumerName, notifyTicketIssued(logger, st, mail), st.ping, logger)

	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", handleHealth)
	mux.Handle("GET /metrics", newMetrics().handler())

	server := &http.Server{
		Addr:              ":" + port,
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
	}

	go func() {
		logger.Info("notification listening", "port", port)
		if err := server.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			logger.Error("server failed", "error", err)
			os.Exit(1)
		}
	}()

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	consumed := make(chan struct{})
	go func() {
		defer close(consumed)
		tickets.run(ctx)
	}()

	<-ctx.Done()

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := server.Shutdown(shutdownCtx); err != nil {
		logger.Error("shutdown failed", "error", err)
	}
	<-consumed
	logger.Info("notification stopped")
}

func notifyTicketIssued(logger *slog.Logger, st notificationStore, mail mailer) handler {
	return func(ctx context.Context, message redis.XMessage) error {
		payload, _ := message.Values["payload"].(string)
		event, err := parseTicketIssued(payload)
		if err != nil {
			return err
		}

		claimed, err := st.claimOrder(ctx, event.OrderID, event.Event.ID)
		if err != nil {
			return err
		}
		if !claimed {
			logger.Info("repeated order ignored",
				"message_id", message.ID,
				"order_id", event.OrderID,
				"event_id", event.Event.ID,
			)
			return nil
		}

		if err := mail.send(ctx, event); err != nil {
			_ = st.releaseOrder(context.WithoutCancel(ctx), event.OrderID)
			return err
		}

		logger.Info("confirmation email sent",
			"message_id", message.ID,
			"event_message_id", event.MessageID,
			"order_id", event.OrderID,
			"event_id", event.Event.ID,
			"seats", len(event.Seats),
			"trace_id", event.TraceID,
		)
		return nil
	}
}

func handleHealth(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.Write([]byte(`{"status":"ok"}`))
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
