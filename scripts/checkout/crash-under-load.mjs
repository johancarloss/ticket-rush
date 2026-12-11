import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { createEvent, expectStatus, login, pay, poll, request, reserve } from "./fixtures.mjs";

const exec = promisify(execFile);
const botCount = Number(process.env.CHECKOUT_CRASH_BUYERS ?? 2000);
const parallelism = Number(process.env.CHECKOUT_CRASH_PARALLELISM ?? 32);
const seatCount = 500;
const transient = new Set([429, 500, 502, 503, 504]);
const sql = await readFile(new URL("./crash-invariants.sql", import.meta.url), "utf8");
assert.ok(Number.isInteger(botCount) && botCount >= 32 && botCount <= 2000, "Use 32–2000 buyers");
assert.ok(Number.isInteger(parallelism) && parallelism >= 1 && parallelism <= 64, "Use 1–64 workers");
assert.equal(process.env.EVALUATION_MODE, "true", "Run against the isolated evaluation-mode Compose");
assert.equal(process.env.CHECKOUT_CRASH_CONFIRM, "local", "Set CHECKOUT_CRASH_CONFIRM=local for the disposable test Compose");

async function docker(...args) {
  const { stdout } = await exec("docker", args, { timeout: 30_000 });
  return stdout.trim();
}

async function readState(eventId, sentinel) {
  const child = exec("docker", [
    "compose", "exec", "-T", "postgres", "psql", "-XAt", "-d", "ticketrush",
    "-U", process.env.POSTGRES_ADMIN_USER || "postgres",
    "-v", "ON_ERROR_STOP=1", "-v", `test_event=${eventId}`, "-v", `sentinel=${sentinel}`, "-f", "-",
  ], { timeout: 15_000 });
  child.child.stdin.end(sql);
  return JSON.parse((await child).stdout);
}

async function simulation(update) {
  const code = `const update = JSON.parse(process.argv[1]);
    const r = await fetch("http://payment:8080/internal/simulation", update ? {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(update),
    } : {});
    if (!r.ok) throw new Error("Payment simulation HTTP " + r.status);
    console.log(await r.text());`;
  return JSON.parse(await docker("compose", "exec", "-T", "checkout", "node", "-e", code, JSON.stringify(update)));
}

async function retry(run) {
  const deadline = performance.now() + 45_000;
  do {
    let result;
    try {
      result = await run();
    } catch (error) {
      if (!(error instanceof TypeError) && error.name !== "TimeoutError") throw error;
    }
    // Traefik has no matching Checkout router while its only container is down.
    const routeNotReady = result?.status === 404 && typeof result.data === "string";
    if (result && !routeNotReady && !transient.has(result.status)) return result;
    await sleep(250);
  } while (performance.now() < deadline);
  throw new Error("Purchase request failed to recover after retries");
}

const [organizer, buyer] = await Promise.all(["organizer1", "buyer1"].map(login));
const { eventId, seatIds } = await createEvent(organizer, "crash", seatCount);
const target = (await docker("compose", "ps", "-q", "checkout")).split(/\r?\n/)[0];
assert.ok(target, "No Checkout container found");
const { order_id: sentinel } = expectStatus(
  await reserve(buyer, eventId, [seatIds[0]], { identity: `${eventId}-sentinel` }), 201, "reserve sentinel",
);
const originalSimulation = await simulation(null);
try {
  await simulation({ fail_rate: 0, latency_ms: 0, error_after_charge_rate: 1 });
  const paying = expectStatus(await pay(buyer, sentinel, "aprovar"), 202, "charge with lost result");
  assert.equal(paying.status, "PAYING");
} finally {
  await simulation(originalSimulation);
}

const before = await readState(eventId, sentinel);
assert.equal(before.sentinelState, "PAYING");
assert.equal(before.sentinelApprovedCount, 1);

let started = 0;
let finished = 0;
let interrupted = false;
const results = [];
const workers = Array.from({ length: parallelism }, async () => {
  while (!interrupted && started < botCount) {
    const bot = started++;
    const identity = `${eventId}-buyer-${bot}`;
    const seat = seatIds[1 + bot % (seatCount - 1)];
    const reservation = await retry(() => reserve(buyer, eventId, [seat], { identity, key: `reserve-${identity}` }));
    if (reservation.status === 200 || reservation.status === 201) {
      const { order_id: orderId } = reservation.data;
      const payment = await retry(() => pay(buyer, orderId, "aprovar", `pay-${identity}`));
      assert.ok([200, 202].includes(payment.status) ||
        (payment.status === 409 && ["order_expired", "order_cancelled"].includes(payment.data?.error)),
      `Unexpected payment response: ${payment.status} (${payment.data?.error})`);
      results.push({ reservation: reservation.status, payment: payment.status });
    } else {
      assert.equal(reservation.status, 409, "expected a conflict for an unavailable seat");
      assert.equal(reservation.data.error, "seat_unavailable");
      results.push({ reservation: reservation.status });
    }
    finished++;
  }
});
const load = Promise.allSettled(workers);

let crashedAt;
let activeAtKill;
let recoveredMs;
try {
  assert.ok(started > finished, "Load must be active before killing Checkout");
  activeAtKill = started - finished;
  crashedAt = performance.now();
  await docker("kill", target);
  assert.ok(finished < botCount, "Load completed before the crash was injected");
  await docker("start", target);
  await poll("the charged sentinel to be confirmed after restart", async () => {
    const state = await readState(eventId, sentinel);
    assert.ok(["PAYING", "CONFIRMED"].includes(state.sentinelState), `Sentinel unexpectedly became ${state.sentinelState}`);
    return state.sentinelState === "CONFIRMED";
  }, 75_000);
  recoveredMs = Math.round(performance.now() - crashedAt);
  const outcomes = await load;
  for (const outcome of outcomes) {
    if (outcome.status === "rejected") throw outcome.reason;
  }
} finally {
  interrupted = true;
  try {
    if (crashedAt !== undefined && await docker("inspect", "-f", "{{.State.Running}}", target) === "false") {
      await docker("start", target);
    }
  } finally {
    await load;
  }
}
assert.equal(results.length, botCount);

const final = await poll("all orders to reach a final state", async () => {
  const state = await readState(eventId, sentinel);
  return !["RESERVED", "PAYING", "AWAITING_REFUND"].some((status) => state.states[status]) && state;
}, 90_000);
assert.ok(final.states.CONFIRMED > 1, "Expected successful purchases in addition to the sentinel");
assert.equal(final.sentinelChargeCount, 1);
for (const invariant of ["duplicateCharges", "confirmedWithoutApproval", "cancelledWithApproval", "duplicateSeats", "seatMismatches"]) {
  assert.equal(final[invariant], 0, invariant);
}
assert.equal(expectStatus(await request(`/api/orders/${sentinel}`, { token: buyer }), 200, "read sentinel").status, "CONFIRMED");
console.log(JSON.stringify({
  scenario: "checkout-crash", eventId, botCount, seatCount, activeAtKill,
  recoveredMs, settledMs: Math.round(performance.now() - crashedAt), ...final,
}));
