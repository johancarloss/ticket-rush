package main

import (
	"context"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math/big"
	"net/http"
	"sync"
	"time"
)

// keySet keeps Keycloak's public keys in memory. Tokens are verified locally, so Keycloak is only
// contacted when a token arrives signed with a key we do not know yet, plus a periodic background refresh.
type keySet struct {
	url         string
	client      *http.Client
	minInterval time.Duration

	mu        sync.Mutex
	keys      map[string]*rsa.PublicKey
	lastFetch time.Time
	lastErr   error
}

func newKeySet(url string) *keySet {
	return &keySet{
		url:         url,
		client:      &http.Client{Timeout: 5 * time.Second},
		minInterval: 30 * time.Second,
		keys:        map[string]*rsa.PublicKey{},
	}
}

var (
	errUnknownKey = errors.New("unknown signing key")
	// errKeysUnavailable means Keycloak could not be asked, so the token was not judged at all (ADR-012: answer 503, not 401).
	errKeysUnavailable = errors.New("signing keys unavailable")
)

func (ks *keySet) key(kid string) (*rsa.PublicKey, error) {
	ks.mu.Lock()
	defer ks.mu.Unlock()

	if key, ok := ks.keys[kid]; ok {
		return key, nil
	}
	// Limits refetches so a flood of tokens with made-up key IDs cannot hammer Keycloak.
	if time.Since(ks.lastFetch) < ks.minInterval {
		if ks.lastErr != nil {
			return nil, ks.lastErr
		}
		return nil, errUnknownKey
	}
	ks.lastFetch = time.Now()
	keys, err := ks.fetch(context.Background())
	ks.lastErr = err
	if err != nil {
		return nil, err
	}
	ks.keys = keys
	if key, ok := ks.keys[kid]; ok {
		return key, nil
	}
	return nil, errUnknownKey
}

// keepFresh refreshes the keys every interval, so a key rotated by Keycloak is known before tokens signed with it
// arrive. A failed refresh keeps the keys already in memory; tokens signed with them keep working.
func (ks *keySet) keepFresh(ctx context.Context, every time.Duration, logger *slog.Logger) {
	ticker := time.NewTicker(every)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			keys, err := ks.fetch(ctx)
			ks.mu.Lock()
			ks.lastErr = err
			if err == nil {
				ks.keys = keys
			}
			ks.mu.Unlock()
			if err != nil && ctx.Err() == nil {
				logger.Warn("background key refresh failed, keeping current keys", "error", err.Error())
			}
		}
	}
}

type jwk struct {
	Kid string `json:"kid"`
	Kty string `json:"kty"`
	Use string `json:"use"`
	N   string `json:"n"`
	E   string `json:"e"`
}

// fetch downloads the key list without touching the cache; every failure is wrapped in errKeysUnavailable.
func (ks *keySet) fetch(ctx context.Context) (map[string]*rsa.PublicKey, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, ks.url, nil)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", errKeysUnavailable, err)
	}
	resp, err := ks.client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("%w: fetch jwks: %v", errKeysUnavailable, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("%w: fetch jwks: status %d", errKeysUnavailable, resp.StatusCode)
	}

	var body struct {
		Keys []jwk `json:"keys"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		return nil, fmt.Errorf("%w: decode jwks: %v", errKeysUnavailable, err)
	}

	keys := map[string]*rsa.PublicKey{}
	for _, k := range body.Keys {
		if k.Kty != "RSA" || k.Use != "sig" {
			continue
		}
		key, err := rsaKey(k.N, k.E)
		if err != nil {
			return nil, fmt.Errorf("%w: key %s: %v", errKeysUnavailable, k.Kid, err)
		}
		keys[k.Kid] = key
	}
	return keys, nil
}

func rsaKey(n, e string) (*rsa.PublicKey, error) {
	nBytes, err := base64.RawURLEncoding.DecodeString(n)
	if err != nil {
		return nil, err
	}
	eBytes, err := base64.RawURLEncoding.DecodeString(e)
	if err != nil {
		return nil, err
	}
	return &rsa.PublicKey{
		N: new(big.Int).SetBytes(nBytes),
		E: int(new(big.Int).SetBytes(eBytes).Int64()),
	}, nil
}
