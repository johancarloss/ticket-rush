package main

import (
	"fmt"
	"math"
	"math/rand/v2"
	"strconv"
	"sync"
	"time"
)

const (
	defaultDelayMS = 3000
	maxLatencyMS   = 60000
)

type simulationConfig struct {
	FailRate             float64 `json:"fail_rate"`
	LatencyMS            int     `json:"latency_ms"`
	ErrorAfterChargeRate float64 `json:"error_after_charge_rate"`
	DelayMS              int     `json:"delay_ms"`
}

type simulationUpdateRequest struct {
	FailRate             *float64 `json:"fail_rate"`
	LatencyMS            *int     `json:"latency_ms"`
	ErrorAfterChargeRate *float64 `json:"error_after_charge_rate"`
	DelayMS              *int     `json:"delay_ms,omitempty"`
}

func defaultSimulationConfig() simulationConfig {
	return simulationConfig{
		DelayMS: defaultDelayMS,
	}
}

func loadSimulationConfigFromEnv(getenv func(string) string) (simulationConfig, error) {
	cfg := defaultSimulationConfig()

	failRate, err := parseEnvRate(getenv, "PAYMENT_FAIL_RATE", 0)
	if err != nil {
		return simulationConfig{}, err
	}
	cfg.FailRate = failRate

	latencyMS, err := parseEnvMilliseconds(getenv, "PAYMENT_LATENCY_MS", 0)
	if err != nil {
		return simulationConfig{}, err
	}
	cfg.LatencyMS = latencyMS

	errorAfterChargeRate, err := parseEnvRate(getenv, "PAYMENT_ERROR_AFTER_CHARGE_RATE", 0)
	if err != nil {
		return simulationConfig{}, err
	}
	cfg.ErrorAfterChargeRate = errorAfterChargeRate

	delayMS, err := parseEnvMilliseconds(getenv, "PAYMENT_DELAY_MS", defaultDelayMS)
	if err != nil {
		return simulationConfig{}, err
	}
	cfg.DelayMS = delayMS

	return cfg, nil
}

func parseEnvRate(getenv func(string) string, key string, fallback float64) (float64, error) {
	raw := getenv(key)
	if raw == "" {
		return fallback, nil
	}
	v, err := strconv.ParseFloat(raw, 64)
	if err != nil || math.IsNaN(v) || math.IsInf(v, 0) || v < 0 || v > 1 {
		return 0, fmt.Errorf("%s must be a number between 0 and 1", key)
	}
	return v, nil
}

func parseEnvMilliseconds(getenv func(string) string, key string, fallback int) (int, error) {
	raw := getenv(key)
	if raw == "" {
		return fallback, nil
	}
	v, err := strconv.Atoi(raw)
	if err != nil || v < 0 || v > maxLatencyMS {
		return 0, fmt.Errorf("%s must be an integer between 0 and %d", key, maxLatencyMS)
	}
	return v, nil
}

type simulator struct {
	mu  sync.RWMutex
	cfg simulationConfig
	rng func() float64
}

func newSimulator(cfg simulationConfig) *simulator {
	return &simulator{
		cfg: cfg,
		rng: rand.Float64,
	}
}

func (s *simulator) get() simulationConfig {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.cfg
}

func (s *simulator) update(req simulationUpdateRequest) (simulationConfig, string) {
	if req.FailRate == nil {
		return simulationConfig{}, "fail_rate is required"
	}
	if math.IsNaN(*req.FailRate) || math.IsInf(*req.FailRate, 0) || *req.FailRate < 0 || *req.FailRate > 1 {
		return simulationConfig{}, "fail_rate must be between 0 and 1"
	}
	if req.LatencyMS == nil {
		return simulationConfig{}, "latency_ms is required"
	}
	if *req.LatencyMS < 0 || *req.LatencyMS > maxLatencyMS {
		return simulationConfig{}, fmt.Sprintf("latency_ms must be between 0 and %d", maxLatencyMS)
	}
	if req.ErrorAfterChargeRate == nil {
		return simulationConfig{}, "error_after_charge_rate is required"
	}
	if math.IsNaN(*req.ErrorAfterChargeRate) || math.IsInf(*req.ErrorAfterChargeRate, 0) || *req.ErrorAfterChargeRate < 0 || *req.ErrorAfterChargeRate > 1 {
		return simulationConfig{}, "error_after_charge_rate must be between 0 and 1"
	}
	if req.DelayMS != nil && (*req.DelayMS < 0 || *req.DelayMS > maxLatencyMS) {
		return simulationConfig{}, fmt.Sprintf("delay_ms must be between 0 and %d", maxLatencyMS)
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	delayMS := s.cfg.DelayMS
	if req.DelayMS != nil {
		delayMS = *req.DelayMS
	}
	s.cfg = simulationConfig{
		FailRate:             *req.FailRate,
		LatencyMS:            *req.LatencyMS,
		ErrorAfterChargeRate: *req.ErrorAfterChargeRate,
		DelayMS:              delayMS,
	}
	return s.cfg, ""
}

func (s *simulator) chargeDelay(reqSim string) time.Duration {
	cfg := s.get()
	if reqSim == "delay" {
		if cfg.DelayMS <= 0 {
			return 0
		}
		return time.Duration(cfg.DelayMS) * time.Millisecond
	}
	return s.jitteredLatency(cfg.LatencyMS)
}

func (s *simulator) refundDelay() time.Duration {
	return s.jitteredLatency(s.get().LatencyMS)
}

func (s *simulator) jitteredLatency(latencyMS int) time.Duration {
	if latencyMS <= 0 {
		return 0
	}
	factor := 0.5 + s.rng()
	return time.Duration(float64(latencyMS) * factor * float64(time.Millisecond))
}

func (s *simulator) shouldDecline(reqSim string) bool {
	switch reqSim {
	case "decline":
		return true
	case "approve", "delay":
		return false
	default:
		cfg := s.get()
		return cfg.FailRate > 0 && s.rng() < cfg.FailRate
	}
}

func (s *simulator) shouldErrorAfterCharge(status string) bool {
	if status != chargeStatusApproved {
		return false
	}
	cfg := s.get()
	return cfg.ErrorAfterChargeRate > 0 && s.rng() < cfg.ErrorAfterChargeRate
}
