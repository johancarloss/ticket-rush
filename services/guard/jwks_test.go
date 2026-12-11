package main

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"io"
	"log/slog"
	"math/big"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus/testutil"
)

// fakeKeycloak serves a JWKS that a test can change or take down while the Guard is running.
type fakeKeycloak struct {
	mu   sync.Mutex
	down bool
	keys map[string]*rsa.PrivateKey
	hits int
}

func (k *fakeKeycloak) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.hits++
	if k.down {
		http.Error(w, "keycloak unavailable", http.StatusServiceUnavailable)
		return
	}
	list := []map[string]string{}
	for kid, key := range k.keys {
		list = append(list, map[string]string{
			"kid": kid, "kty": "RSA", "use": "sig",
			"n": base64.RawURLEncoding.EncodeToString(key.N.Bytes()),
			"e": base64.RawURLEncoding.EncodeToString(big.NewInt(int64(key.E)).Bytes()),
		})
	}
	json.NewEncoder(w).Encode(map[string]any{"keys": list})
}

func (k *fakeKeycloak) set(down bool, keys map[string]*rsa.PrivateKey) {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.down, k.keys = down, keys
}

type outageFixture struct {
	*fixture
	keycloak *fakeKeycloak
	keySet   *keySet
}

func newOutageFixture(t *testing.T) *outageFixture {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	keycloak := &fakeKeycloak{keys: map[string]*rsa.PrivateKey{testKid: key}}
	server := httptest.NewServer(keycloak)
	t.Cleanup(server.Close)

	keys := newKeySet(server.URL)
	validator := &tokenValidator{keys: keys, issuer: testIssuer, audience: testAudience}
	telemetry := newMetrics()
	lim := &fakeLimiter{}
	handler := verifyHandler(slog.New(slog.NewTextHandler(io.Discard, nil)), validator, lim, telemetry)
	return &outageFixture{
		fixture:  &fixture{key: key, handler: handler, metrics: telemetry, limiter: lim},
		keycloak: keycloak,
		keySet:   keys,
	}
}

func TestVerifyAnswers503WhenKeysCannotBeFetched(t *testing.T) {
	f := newOutageFixture(t)
	f.keycloak.set(true, nil)

	rec := f.verify("Bearer " + f.sign(t, validClaims(), testKid))

	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503: Keycloak being down is not the buyer's fault (body %s)", rec.Code, rec.Body)
	}
	if rec.Header().Get("Retry-After") != "1" {
		t.Errorf("Retry-After = %q, want 1", rec.Header().Get("Retry-After"))
	}
	if rec.Header().Get("X-User-Id") != "" {
		t.Error("a request without verified keys must not carry X-User-Id")
	}
	if got := testutil.ToFloat64(f.metrics.decisions.WithLabelValues("keys_unavailable")); got != 1 {
		t.Errorf("keys_unavailable = %v, want 1", got)
	}
}

func TestVerifyKeeps503WhileRefetchIsThrottledAfterAFailure(t *testing.T) {
	f := newOutageFixture(t)
	f.keycloak.set(true, nil)
	f.verify("Bearer " + f.sign(t, validClaims(), testKid))

	// Second token inside the 30 s throttle: the keys are still unknown because Keycloak failed, not because the kid is fake.
	rec := f.verify("Bearer " + f.sign(t, validClaims(), testKid))

	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503 inside the throttle window after a failed fetch", rec.Code)
	}
	if f.keycloak.hits != 1 {
		t.Errorf("Keycloak called %d times, want 1: the throttle must still protect it", f.keycloak.hits)
	}
}

func TestVerifyUnknownKidWithKeycloakUpStays401(t *testing.T) {
	f := newOutageFixture(t)

	rec := f.verify("Bearer " + f.sign(t, validClaims(), "made-up-kid"))

	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401 for a kid Keycloak does not publish", rec.Code)
	}
}

func TestVerifyUsesCachedKeysWhileKeycloakIsDown(t *testing.T) {
	f := newOutageFixture(t)
	if rec := f.verify("Bearer " + f.sign(t, validClaims(), testKid)); rec.Code != http.StatusOK {
		t.Fatalf("warm-up status = %d, want 200", rec.Code)
	}
	f.keycloak.set(true, nil)

	rec := f.verify("Bearer " + f.sign(t, validClaims(), testKid))

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: a known key does not need Keycloak", rec.Code)
	}
}

func TestBackgroundRefreshPicksUpARotatedKey(t *testing.T) {
	f := newOutageFixture(t)
	f.verify("Bearer " + f.sign(t, validClaims(), testKid)) // loads the first key and starts the 30 s throttle

	rotated, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	f.keycloak.set(false, map[string]*rsa.PrivateKey{testKid: f.key, "rotated": rotated})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go f.keySet.keepFresh(ctx, 20*time.Millisecond, slog.New(slog.NewTextHandler(io.Discard, nil)))

	f.key = rotated
	deadline := time.Now().Add(2 * time.Second)
	for {
		rec := f.verify("Bearer " + f.sign(t, validClaims(), "rotated"))
		if rec.Code == http.StatusOK {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("rotated key still rejected (status %d) after the background refresh", rec.Code)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestBackgroundRefreshKeepsOldKeysWhenKeycloakFails(t *testing.T) {
	f := newOutageFixture(t)
	f.verify("Bearer " + f.sign(t, validClaims(), testKid))
	f.keycloak.set(true, nil)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go f.keySet.keepFresh(ctx, 10*time.Millisecond, slog.New(slog.NewTextHandler(io.Discard, nil)))
	time.Sleep(60 * time.Millisecond)

	rec := f.verify("Bearer " + f.sign(t, validClaims(), testKid))

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: a failed background refresh must not drop the keys we have", rec.Code)
	}
}
