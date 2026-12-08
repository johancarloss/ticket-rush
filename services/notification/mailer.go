package main

import (
	"context"
	"fmt"
	"net"
	"net/smtp"
	"strings"
	"time"
)

type mailer interface {
	send(ctx context.Context, event ticketIssued) error
}

type smtpMailer struct {
	addr    string
	from    string
	timeout time.Duration
}

func newSMTPMailer(addr, from string) *smtpMailer {
	return &smtpMailer{
		addr:    addr,
		from:    from,
		timeout: 5 * time.Second,
	}
}

func (m *smtpMailer) send(ctx context.Context, event ticketIssued) error {
	timeout := m.timeout
	if timeout <= 0 {
		timeout = 5 * time.Second
	}

	dialer := net.Dialer{Timeout: timeout}
	conn, err := dialer.DialContext(ctx, "tcp", m.addr)
	if err != nil {
		return fmt.Errorf("dial smtp %s: %w", m.addr, err)
	}

	deadline := time.Now().Add(timeout)
	if ctxDeadline, ok := ctx.Deadline(); ok && ctxDeadline.Before(deadline) {
		deadline = ctxDeadline
	}
	_ = conn.SetDeadline(deadline)

	host, _, err := net.SplitHostPort(m.addr)
	if err != nil {
		host = m.addr
	}
	client, err := smtp.NewClient(conn, host)
	if err != nil {
		conn.Close()
		return fmt.Errorf("smtp handshake %s: %w", m.addr, err)
	}
	defer client.Close()

	from := sanitizeHeader(m.from)
	to := sanitizeHeader(event.BuyerEmail)
	if err := client.Mail(from); err != nil {
		return fmt.Errorf("smtp MAIL FROM: %w", err)
	}
	if err := client.Rcpt(to); err != nil {
		return fmt.Errorf("smtp RCPT TO: %w", err)
	}

	w, err := client.Data()
	if err != nil {
		return fmt.Errorf("smtp DATA: %w", err)
	}
	if _, err := w.Write([]byte(formatConfirmationEmail(from, to, event))); err != nil {
		_ = w.Close()
		return fmt.Errorf("smtp write body: %w", err)
	}
	if err := w.Close(); err != nil {
		return fmt.Errorf("smtp close data: %w", err)
	}
	if err := client.Quit(); err != nil {
		return fmt.Errorf("smtp QUIT: %w", err)
	}
	return nil
}

func formatConfirmationEmail(from, to string, event ticketIssued) string {
	eventLabel := sanitizeHeader(event.Event.Name)
	if eventLabel == "" {
		eventLabel = sanitizeHeader(event.Event.ID)
	}
	orderID := sanitizeHeader(event.OrderID)

	var b strings.Builder
	fmt.Fprintf(&b, "From: %s\r\n", from)
	fmt.Fprintf(&b, "To: %s\r\n", to)
	fmt.Fprintf(&b, "Subject: Confirmacao do pedido %s - %s\r\n", orderID, eventLabel)
	b.WriteString("MIME-Version: 1.0\r\n")
	b.WriteString("Content-Type: text/plain; charset=UTF-8\r\n")
	b.WriteString("\r\n")

	fmt.Fprintf(&b, "Seu pedido foi confirmado.\r\n\r\n")
	fmt.Fprintf(&b, "Evento: %s\r\n", eventLabel)
	fmt.Fprintf(&b, "Pedido: %s\r\n", orderID)
	b.WriteString("Assentos:\r\n")
	for _, seat := range event.Seats {
		if seat.Sector != "" && seat.Row != "" && seat.Number > 0 {
			fmt.Fprintf(&b, "- %s (Setor %s, Fileira %s, Assento %d)\r\n", seat.SeatID, seat.Sector, seat.Row, seat.Number)
		} else {
			fmt.Fprintf(&b, "- %s\r\n", seat.SeatID)
		}
	}
	fmt.Fprintf(&b, "\r\nTotal: %s\r\n", formatAmount(event.AmountCents, event.Currency))
	return b.String()
}

func formatAmount(cents int64, currency string) string {
	sign := ""
	if cents < 0 {
		sign = "-"
		cents = -cents
	}
	major := cents / 100
	minor := cents % 100
	if currency == "" || currency == "BRL" {
		return fmt.Sprintf("%sR$ %d,%02d", sign, major, minor)
	}
	return fmt.Sprintf("%s%s %d.%02d", sign, currency, major, minor)
}

func sanitizeHeader(value string) string {
	return strings.NewReplacer("\r", "", "\n", "").Replace(value)
}
