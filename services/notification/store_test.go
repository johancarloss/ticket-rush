package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"os"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
)

func testStore(t *testing.T) *pgStore {
	t.Helper()
	url := os.Getenv("NOTIFICATION_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("NOTIFICATION_TEST_DATABASE_URL not set; integration test skipped")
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

func TestRepeatedOrderIsClaimedOnce(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	orderID := uniqueID(t, "order")
	eventID := uniqueID(t, "show")

	first, err := s.claimOrder(ctx, orderID, eventID)
	if err != nil || !first {
		t.Fatalf("first claimOrder = %v, %v; want true, nil", first, err)
	}
	second, err := s.claimOrder(ctx, orderID, eventID)
	if err != nil || second {
		t.Fatalf("second claimOrder = %v, %v; want false, nil", second, err)
	}
}

func TestConcurrentClaimsForSameOrderSucceedOnce(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	orderID := uniqueID(t, "order")
	eventID := uniqueID(t, "show")

	var wg sync.WaitGroup
	var mu sync.Mutex
	claimed := 0
	for range 10 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			ok, err := s.claimOrder(ctx, orderID, eventID)
			if err != nil {
				t.Error(err)
				return
			}
			if ok {
				mu.Lock()
				claimed++
				mu.Unlock()
			}
		}()
	}
	wg.Wait()

	if claimed != 1 {
		t.Fatalf("%d concurrent claims succeeded, want 1", claimed)
	}
}

func TestReleaseOrderAllowsRetry(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	orderID := uniqueID(t, "order")
	eventID := uniqueID(t, "show")

	first, err := s.claimOrder(ctx, orderID, eventID)
	if err != nil || !first {
		t.Fatalf("first claimOrder = %v, %v; want true, nil", first, err)
	}
	if err := s.releaseOrder(ctx, orderID); err != nil {
		t.Fatalf("releaseOrder failed: %v", err)
	}
	retry, err := s.claimOrder(ctx, orderID, eventID)
	if err != nil || !retry {
		t.Fatalf("claimOrder after release = %v, %v; want true, nil", retry, err)
	}
}
