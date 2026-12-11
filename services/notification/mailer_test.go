package main

import (
	"bufio"
	"context"
	"net"
	"strings"
	"sync"
	"testing"
	"time"
)

type capturedMail struct {
	mailFrom string
	rcptTo   string
	data     string
}

func startMockSMTP(t *testing.T) (string, func() []capturedMail) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	var captured []capturedMail
	var wg sync.WaitGroup

	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			wg.Add(1)
			go func(c net.Conn) {
				defer wg.Done()
				defer c.Close()
				mail := handleSMTPConn(c)
				if mail.data != "" {
					mu.Lock()
					captured = append(captured, mail)
					mu.Unlock()
				}
			}(conn)
		}
	}()

	t.Cleanup(func() {
		ln.Close()
		wg.Wait()
	})

	return ln.Addr().String(), func() []capturedMail {
		mu.Lock()
		defer mu.Unlock()
		out := make([]capturedMail, len(captured))
		copy(out, captured)
		return out
	}
}

func handleSMTPConn(c net.Conn) capturedMail {
	reader := bufio.NewReader(c)
	writeLine := func(line string) {
		_, _ = c.Write([]byte(line + "\r\n"))
	}

	var mail capturedMail
	writeLine("220 mock-smtp ESMTP")
	for {
		line, err := reader.ReadString('\n')
		if err != nil {
			return mail
		}
		trimmed := strings.TrimRight(line, "\r\n")
		upper := strings.ToUpper(trimmed)
		switch {
		case strings.HasPrefix(upper, "EHLO "), strings.HasPrefix(upper, "HELO "):
			writeLine("250 mock-smtp")
		case strings.HasPrefix(upper, "MAIL FROM:"):
			mail.mailFrom = strings.TrimSpace(trimmed[len("MAIL FROM:"):])
			writeLine("250 OK")
		case strings.HasPrefix(upper, "RCPT TO:"):
			mail.rcptTo = strings.TrimSpace(trimmed[len("RCPT TO:"):])
			writeLine("250 OK")
		case upper == "DATA":
			writeLine("354 End data with <CR><LF>.<CR><LF>")
			var body strings.Builder
			for {
				dataLine, err := reader.ReadString('\n')
				if err != nil {
					return mail
				}
				if dataLine == ".\r\n" || dataLine == ".\n" {
					break
				}
				body.WriteString(dataLine)
			}
			mail.data = body.String()
			writeLine("250 Queued")
		case upper == "QUIT":
			writeLine("221 Bye")
			return mail
		default:
			writeLine("250 OK")
		}
	}
}

func TestSMTPMailerSendsConfirmationEmail(t *testing.T) {
	addr, received := startMockSMTP(t)
	event, err := parseTicketIssued(validPayload)
	if err != nil {
		t.Fatal(err)
	}

	m := newSMTPMailer(addr, "no-reply@ticketrush.local")
	if err := m.send(context.Background(), event); err != nil {
		t.Fatalf("send failed: %v", err)
	}

	mails := received()
	if len(mails) != 1 {
		t.Fatalf("received %d emails, want 1", len(mails))
	}
	got := mails[0]
	if got.mailFrom != "<no-reply@ticketrush.local>" {
		t.Errorf("MAIL FROM = %q, want <no-reply@ticketrush.local>", got.mailFrom)
	}
	if got.rcptTo != "<comprador@exemplo.com>" {
		t.Errorf("RCPT TO = %q, want <comprador@exemplo.com>", got.rcptTo)
	}
	for _, want := range []string{
		"From: no-reply@ticketrush.local\r\n",
		"To: comprador@exemplo.com\r\n",
		"Subject: Confirmacao do pedido 7 - Show de Abertura\r\n",
		"Evento: Show de Abertura\r\n",
		"Pedido: 7\r\n",
		"- A-12 (Setor Pista, Fileira A, Assento 12)\r\n",
		"- A-13 (Setor Pista, Fileira A, Assento 13)\r\n",
		"Total: R$ 400,00\r\n",
	} {
		if !strings.Contains(got.data, want) {
			t.Errorf("email body missing %q\ngot:\n%s", want, got.data)
		}
	}
}

func TestSMTPMailerSanitizesHeaderInjection(t *testing.T) {
	event, err := parseTicketIssued(validPayload)
	if err != nil {
		t.Fatal(err)
	}
	event.Event.Name = "Show\r\nBcc: attacker@evil.com"

	raw := formatConfirmationEmail("no-reply@ticketrush.local", "comprador@exemplo.com", event)
	headerPart, _, _ := strings.Cut(raw, "\r\n\r\n")
	if strings.Contains(headerPart, "\r\nBcc:") {
		t.Fatalf("header injection not sanitized:\n%s", headerPart)
	}
}

func TestSMTPMailerReturnsErrorWhenUnreachable(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	ln.Close()

	event, err := parseTicketIssued(validPayload)
	if err != nil {
		t.Fatal(err)
	}
	m := &smtpMailer{addr: addr, from: "no-reply@ticketrush.local", timeout: 200 * time.Millisecond}
	if err := m.send(context.Background(), event); err == nil {
		t.Fatal("expected error when SMTP server is unreachable")
	}
}
