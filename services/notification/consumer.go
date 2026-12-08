package main

import (
	"context"
	"errors"
	"log/slog"
	"strconv"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
)

type handler func(ctx context.Context, message redis.XMessage) error

type consumer struct {
	client      *redis.Client
	stream      string
	deadStream  string
	group       string
	name        string
	handle      handler
	ready       func(context.Context) error
	logger      *slog.Logger
	metrics     *metrics
	maxAttempts int64
	minIdle     time.Duration
	block       time.Duration
	batch       int64
	retryMin    time.Duration
	retryMax    time.Duration
}

func newConsumer(client *redis.Client, stream, group, name string, handle handler, ready func(context.Context) error,
	logger *slog.Logger) *consumer {
	return &consumer{
		client:      client,
		stream:      stream,
		deadStream:  stream + ".dead",
		group:       group,
		name:        name,
		handle:      handle,
		ready:       ready,
		logger:      logger.With("stream", stream, "group", group, "consumer", name),
		maxAttempts: 3,
		minIdle:     5 * time.Second,
		block:       2 * time.Second,
		batch:       10,
		retryMin:    500 * time.Millisecond,
		retryMax:    10 * time.Second,
	}
}

func (c *consumer) run(ctx context.Context) {
	wait := c.retryMin
	for ctx.Err() == nil {
		started := time.Now()
		err := c.consume(ctx)
		if err == nil || ctx.Err() != nil {
			return
		}
		if time.Since(started) > c.retryMax {
			wait = c.retryMin
		}
		c.logger.Warn("consumer paused", "error", err.Error(), "retry_in", wait.String())
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
		wait = min(wait*2, c.retryMax)
	}
}

func (c *consumer) consume(ctx context.Context) error {
	if err := c.ensureGroup(ctx); err != nil {
		return err
	}
	c.logger.Info("consumer started")
	for ctx.Err() == nil {
		if err := c.ready(ctx); err != nil {
			return err
		}
		if err := c.retryPending(ctx); err != nil {
			return err
		}
		messages, err := c.readNew(ctx)
		if err != nil {
			return err
		}
		c.processAll(ctx, messages, func(redis.XMessage) int64 { return 1 })
	}
	return nil
}

func (c *consumer) ensureGroup(ctx context.Context) error {
	err := c.client.XGroupCreateMkStream(ctx, c.stream, c.group, "0").Err()
	if err != nil && !strings.HasPrefix(err.Error(), "BUSYGROUP") {
		return err
	}
	return nil
}

func (c *consumer) readNew(ctx context.Context) ([]redis.XMessage, error) {
	streams, err := c.client.XReadGroup(ctx, &redis.XReadGroupArgs{
		Group:    c.group,
		Consumer: c.name,
		Streams:  []string{c.stream, ">"},
		Count:    c.batch,
		Block:    c.block,
	}).Result()
	if errors.Is(err, redis.Nil) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return streams[0].Messages, nil
}

// XPENDING returns the delivery count, which XAUTOCLAIM does not; XCLAIM with the same minIdle
// ensures two replicas never claim the same message.
func (c *consumer) retryPending(ctx context.Context) error {
	pending, err := c.client.XPendingExt(ctx, &redis.XPendingExtArgs{
		Stream: c.stream,
		Group:  c.group,
		Idle:   c.minIdle,
		Start:  "-",
		End:    "+",
		Count:  c.batch,
	}).Result()
	if err != nil {
		return err
	}
	if len(pending) == 0 {
		return nil
	}

	deliveries := make(map[string]int64, len(pending))
	ids := make([]string, 0, len(pending))
	for _, entry := range pending {
		deliveries[entry.ID] = entry.RetryCount
		ids = append(ids, entry.ID)
	}
	claimed, err := c.client.XClaim(ctx, &redis.XClaimArgs{
		Stream:   c.stream,
		Group:    c.group,
		Consumer: c.name,
		MinIdle:  c.minIdle,
		Messages: ids,
	}).Result()
	if err != nil {
		return err
	}
	c.processAll(ctx, claimed, func(message redis.XMessage) int64 { return deliveries[message.ID] + 1 })
	return nil
}

func (c *consumer) processAll(ctx context.Context, messages []redis.XMessage, attemptOf func(redis.XMessage) int64) {
	work := context.WithoutCancel(ctx)
	for _, message := range messages {
		c.process(work, message, attemptOf(message))
	}
}

func (c *consumer) process(ctx context.Context, message redis.XMessage, attempt int64) {
	if attempt > c.maxAttempts {
		c.deadLetter(ctx, message, attempt-1, errors.New("delivered too many times without finishing"))
		return
	}
	err := c.handle(ctx, message)
	if err == nil {
		if err := c.client.XAck(ctx, c.stream, c.group, message.ID).Err(); err != nil {
			c.logger.Error("ack failed", "message_id", message.ID, "error", err.Error())
		}
		return
	}
	if attempt >= c.maxAttempts {
		c.deadLetter(ctx, message, attempt, err)
		return
	}
	c.metrics.recordMessage("failed")
	c.logger.Warn("message failed, will retry", "message_id", message.ID, "attempt", attempt, "error", err.Error())
}

func (c *consumer) deadLetter(ctx context.Context, message redis.XMessage, attempts int64, cause error) {
	payload, _ := message.Values["payload"].(string)
	_, err := c.client.TxPipelined(ctx, func(pipe redis.Pipeliner) error {
		pipe.XAdd(ctx, &redis.XAddArgs{Stream: c.deadStream, Values: map[string]any{
			"payload":   payload,
			"source_id": message.ID,
			"group":     c.group,
			"attempts":  strconv.FormatInt(attempts, 10),
			"error":     cause.Error(),
		}})
		pipe.XAck(ctx, c.stream, c.group, message.ID)
		return nil
	})
	if err != nil {
		c.logger.Error("dead-letter failed", "message_id", message.ID, "error", err.Error())
		return
	}
	c.metrics.recordMessage("dlq")
	c.logger.Error("message sent to dead-letter stream", "message_id", message.ID, "dead_stream", c.deadStream,
		"attempts", attempts, "error", cause.Error())
}
