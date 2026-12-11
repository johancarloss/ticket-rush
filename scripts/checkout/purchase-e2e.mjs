import assert from "node:assert/strict";
import {
  createEvent, expectStatus, getMessages, getSeats, login, pay, poll, request, reserve,
} from "./fixtures.mjs";

const [organizer, buyer, otherBuyer] = await Promise.all(
  ["organizer1", "buyer1", "buyer2"].map(login),
);
const { eventId, seatIds } = await createEvent(organizer, "e2e", 6);
const purchased = seatIds.slice(0, 4);
const declinedSeat = seatIds[4];
const order = expectStatus(await reserve(buyer, eventId, purchased), 201, "reserve four seats");
assert.equal(order.status, "RESERVED");
assert.equal(order.total_cents, 18_000);
assert.equal(expectStatus(await pay(buyer, order.order_id, "aprovar"), 200, "pay").status, "CONFIRMED");
const current = expectStatus(await request(`/api/orders/${order.order_id}`, { token: buyer }), 200, "get order");
assert.equal(current.status, "CONFIRMED");
assert.deepEqual(current.seat_ids, purchased);
await poll("the four seats to appear as sold", async () => {
  const view = expectStatus(await getSeats(eventId), 200, "seat map");
  return purchased.every((id) => view.seats.some((seat) => seat.seat_id === id && seat.status === "sold"));
});

const subject = `Confirmacao do pedido ${order.order_id} - ${eventId}`;
await poll("the confirmation email", async () => {
  const messages = expectStatus(await getMessages(), 200, "Mailpit");
  return messages.messages?.some((message) => message.Subject === subject);
});
await poll("the sales counter update", async () => {
  const stats = await request(`/api/stats/events/${eventId}`, { token: organizer });
  if (stats.status === 404) return false;
  const sales = expectStatus(stats, 200, "sales stats");
  if (sales.orders === 0) return false;
  assert.equal(sales.orders, 1);
  assert.equal(sales.tickets_sold, 4);
  assert.equal(sales.revenue_cents, 18_000);
  return true;
});

const declined = expectStatus(await reserve(otherBuyer, eventId, [declinedSeat]), 201, "reserve for decline");
const refusal = expectStatus(await pay(otherBuyer, declined.order_id, "recusar"), 402, "declined payment");
assert.equal(refusal.error, "payment_declined");
const cancelled = expectStatus(
  await request(`/api/orders/${declined.order_id}`, { token: otherBuyer }), 200, "get cancelled order",
);
assert.equal(cancelled.status, "CANCELLED");
assert.equal(cancelled.cancel_reason, "payment_declined");
await poll("the declined seat to become available", async () => {
  const view = expectStatus(await getSeats(eventId), 200, "seat map after decline");
  return view.seats.some((seat) => seat.seat_id === declinedSeat && seat.status === "available");
});
const limit = expectStatus(await reserve(buyer, eventId, [seatIds[5]]), 422, "reject fifth seat");
assert.equal(limit.error, "seat_limit");
console.log(JSON.stringify({
  scenario: "purchase-e2e", eventId, confirmed: order.order_id, declined: declined.order_id,
  seatsSold: 4, emailDelivered: true, statsUpdated: true, declinedSeatReleased: true, fifthSeatRejected: true,
}));
