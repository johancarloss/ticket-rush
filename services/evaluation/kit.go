package main

import (
	"errors"
	"time"
)

// kitLoad is the dados/carga.json file of the evaluation kit, as POST /_teste/carga receives it.
// Users are left out on purpose: in the evaluation profile the buyer comes in the order body (ADR-011).
type kitLoad struct {
	Config struct {
		HoldTTLSeconds int `json:"ttl_reserva_segundos"`
		PaymentDelayMS int `json:"atraso_pagamento_ms"`
	} `json:"config"`
	Venues []struct {
		ID      string `json:"local_id"`
		Name    string `json:"nome"`
		Sectors []struct {
			Sector string   `json:"setor"`
			Price  int64    `json:"preco"`
			Seats  []string `json:"assentos"`
		} `json:"setores"`
	} `json:"locais"`
	Events []struct {
		ID      string `json:"evento_id"`
		Name    string `json:"nome"`
		VenueID string `json:"local_id"`
		Date    string `json:"data"`
	} `json:"eventos"`
}

// inventoryLoad is the body of the Inventory's POST /internal/evaluation/load (docs/contracts/EVALUATION.md).
type inventoryLoad struct {
	HoldTTLSeconds int         `json:"hold_ttl_seconds"`
	Venues         []loadVenue `json:"venues"`
	Events         []loadEvent `json:"events"`
}

type loadVenue struct {
	ID      string       `json:"venue_id"`
	Name    string       `json:"name"`
	Sectors []loadSector `json:"sectors"`
}

type loadSector struct {
	Sector     string   `json:"sector"`
	PriceCents int64    `json:"price_cents"`
	SeatIDs    []string `json:"seat_ids"`
}

type loadEvent struct {
	ID       string `json:"event_id"`
	Name     string `json:"name"`
	VenueID  string `json:"venue_id"`
	StartsAt string `json:"starts_at"`
}

// toInventoryLoad converts the kit's file into the Inventory's load, rejecting a file that is not the kit's format.
func toInventoryLoad(in kitLoad) (inventoryLoad, error) {
	if len(in.Venues) == 0 || len(in.Events) == 0 {
		return inventoryLoad{}, errors.New("carga.json without locais or eventos")
	}
	if in.Config.HoldTTLSeconds <= 0 {
		return inventoryLoad{}, errors.New("config.ttl_reserva_segundos must be positive")
	}
	out := inventoryLoad{HoldTTLSeconds: in.Config.HoldTTLSeconds}
	venues := map[string]bool{}
	for _, v := range in.Venues {
		venue := loadVenue{ID: v.ID, Name: v.Name}
		for _, s := range v.Sectors {
			venue.Sectors = append(venue.Sectors, loadSector{Sector: s.Sector, PriceCents: s.Price, SeatIDs: s.Seats})
		}
		venues[v.ID] = true
		out.Venues = append(out.Venues, venue)
	}
	for _, e := range in.Events {
		if !venues[e.VenueID] {
			return inventoryLoad{}, errors.New("event " + e.ID + " points to unknown local_id " + e.VenueID)
		}
		startsAt := e.Date
		if t, err := time.Parse(time.RFC3339, e.Date); err == nil {
			startsAt = t.UTC().Format(time.RFC3339)
		}
		out.Events = append(out.Events, loadEvent{ID: e.ID, Name: e.Name, VenueID: e.VenueID, StartsAt: startsAt})
	}
	return out, nil
}

// order is one order of the Checkout's GET /internal/evaluation/orders.
type order struct {
	ID             string     `json:"order_id"`
	UserID         string     `json:"user_id"`
	Status         string     `json:"status"`
	CancelReason   *string    `json:"cancel_reason"`
	SeatIDs        []string   `json:"seat_ids"`
	TotalCents     int64      `json:"total_cents"`
	IdempotencyKey string     `json:"idempotency_key"`
	ExpiresAt      *time.Time `json:"expires_at"`
	Held           bool       `json:"held"`
}

// charge is one charge of the Payment's GET /internal/evaluation/charges.
type charge struct {
	ID          string `json:"id"`
	OrderID     string `json:"order_id"`
	AmountCents int64  `json:"amount_cents"`
	Status      string `json:"status"`
}

// sales is the answer of GET /_teste/vendas, in the kit's vocabulary (section 2.3 of the kit's contract).
type sales struct {
	EventID      string        `json:"evento_id"`
	Sold         []soldSeat    `json:"vendas"`
	Charges      []paidCharge  `json:"pagamentos_aprovados"`
	Reservations []reservation `json:"reservas"`
}

type soldSeat struct {
	ReservationID  string `json:"reserva_id"`
	SeatID         string `json:"assento_id"`
	UserID         string `json:"usuario_id"`
	IdempotencyKey string `json:"idempotency_key"`
}

type paidCharge struct {
	ReservationID  string `json:"reserva_id"`
	Value          int64  `json:"valor"`
	IdempotencyKey string `json:"idempotency_key"`
}

type reservation struct {
	ReservationID  string   `json:"reserva_id"`
	Status         string   `json:"status"`
	SeatIDs        []string `json:"assento_ids"`
	IdempotencyKey string   `json:"idempotency_key"`
}

// kitStatus translates an order state into the kit's status (table in docs/contracts/EVALUATION.md).
func kitStatus(o order, now time.Time) string {
	switch o.Status {
	case "RESERVED":
		// An expired hold counts as free without any job running (ADR-004), so the order is expired too.
		if o.ExpiresAt != nil && !o.ExpiresAt.After(now) {
			return "expirada"
		}
		return "reservada"
	case "PAYING", "AWAITING_REFUND":
		return "pendente"
	case "CONFIRMED":
		return "confirmada"
	case "CANCELLED":
		if o.CancelReason != nil {
			switch *o.CancelReason {
			case "payment_declined":
				return "recusada"
			case "expired":
				return "expirada"
			}
		}
		return "cancelada"
	}
	return "cancelada"
}

// buildSales joins the orders of one event with the charges into the kit's answer. Only approved charges count:
// a refunded one gave the money back. Orders refused before holding any seat were never reservations for the kit.
func buildSales(eventID string, orders []order, charges []charge, now time.Time) sales {
	out := sales{EventID: eventID, Sold: []soldSeat{}, Charges: []paidCharge{}, Reservations: []reservation{}}
	inEvent := make(map[string]bool, len(orders))
	for _, o := range orders {
		if !o.Held {
			continue
		}
		inEvent[o.ID] = true
		out.Reservations = append(out.Reservations, reservation{
			ReservationID: o.ID, Status: kitStatus(o, now), SeatIDs: o.SeatIDs, IdempotencyKey: o.IdempotencyKey,
		})
		if o.Status == "CONFIRMED" {
			for _, seat := range o.SeatIDs {
				out.Sold = append(out.Sold, soldSeat{ReservationID: o.ID, SeatID: seat, UserID: o.UserID, IdempotencyKey: o.IdempotencyKey})
			}
		}
	}
	for _, c := range charges {
		if c.Status == "approved" && inEvent[c.OrderID] {
			out.Charges = append(out.Charges, paidCharge{ReservationID: c.OrderID, Value: c.AmountCents, IdempotencyKey: c.ID})
		}
	}
	return out
}
