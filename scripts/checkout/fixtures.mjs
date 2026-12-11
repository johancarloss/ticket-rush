import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

const gateway = `http://localhost:${process.env.TRAEFIK_HTTP_PORT || 8180}`;
const mailpit = `http://127.0.0.1:${process.env.MAILPIT_PORT || 8186}`;

export async function request(path, { method = "GET", token, key, body, base = gateway } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (key) headers["idempotency-key"] = key;
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(base + path, {
    method,
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: response.status, data };
}

export function expectStatus(result, status, label) {
  assert.equal(result.status, status,
    `${label} returned HTTP ${result.status} (${result.data?.error ?? "no error code"})`);
  return result.data;
}

export async function poll(label, check, timeoutMs = 60_000, intervalMs = 500) {
  const deadline = performance.now() + timeoutMs;
  do {
    const result = await check();
    if (result) return result;
    await sleep(intervalMs);
  } while (performance.now() < deadline);
  throw new Error(`Timed out waiting for ${label}`);
}

export async function login(username) {
  const password = process.env.KC_TEST_USERS_PASSWORD;
  assert.ok(password, "Load KC_TEST_USERS_PASSWORD from the Compose .env file");
  const response = await fetch(`${gateway}/auth/realms/ticket-rush/protocol/openid-connect/token`, {
    method: "POST",
    body: new URLSearchParams({ grant_type: "password", client_id: "ticket-rush-web", username, password }),
    signal: AbortSignal.timeout(15_000),
  });
  assert.equal(response.status, 200, `Keycloak login failed for ${username}`);
  const { access_token } = await response.json();
  assert.ok(access_token, `Keycloak omitted the access token for ${username}`);
  return access_token;
}

export async function createEvent(organizer, scenario, seatCount) {
  const id = randomUUID();
  const venue = `V${id.replaceAll("-", "")}`;
  const eventId = `checkout-${scenario}-${id}`;
  const seatIds = Array.from({ length: seatCount }, (_, index) =>
    `${venue}-A-01-${String(index + 1).padStart(3, "0")}`);
  expectStatus(await request("/api/events", {
    method: "POST",
    token: organizer,
    body: {
      event_id: eventId, name: eventId, venue_id: venue, starts_at: "2030-01-01T00:00:00Z",
      sectors: [{ sector: "A", price_cents: 4500, seat_ids: seatIds }],
    },
  }), 201, "create event");
  return { eventId, seatIds };
}

export function reserve(token, eventId, seatIds, options = {}) {
  return request("/api/orders", {
    method: "POST",
    token,
    key: options.key ?? randomUUID(),
    body: { event_id: eventId, seat_ids: seatIds, user_id: options.identity },
  });
}

export function pay(token, orderId, simulation, key = randomUUID()) {
  return request(`/api/orders/${encodeURIComponent(orderId)}/pay`, {
    method: "POST", token, key, body: { method: "card", simulation },
  });
}

export function getSeats(eventId) {
  return request(`/api/events/${encodeURIComponent(eventId)}/seats?sector=A`);
}

export function getMessages() {
  return request("/api/v1/messages?limit=100", { base: mailpit });
}
