import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { createAppServer } from "../dist/app.js";

const logger = {
  info() {},
  error() {},
};

async function withServer(run) {
  const server = createAppServer(logger);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
}

test("health responds with the service status", async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/health`, { headers: { connection: "close" } });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: "ok" });
  });
});

test("public event and seat listings are empty until business logic is added", async () => {
  await withServer(async (baseUrl) => {
    const events = await fetch(`${baseUrl}/api/events`, { headers: { connection: "close" } });
    const seats = await fetch(`${baseUrl}/api/events/E1/seats?sector=A`, {
      headers: { connection: "close" },
    });

    assert.equal(events.status, 200);
    assert.deepEqual(await events.json(), { events: [] });
    assert.equal(seats.status, 200);
    assert.deepEqual(await seats.json(), { seats: [] });
  });
});

test("business and internal routes are not implemented in the skeleton", async () => {
  await withServer(async (baseUrl) => {
    const event = await fetch(`${baseUrl}/api/events/E1`, { headers: { connection: "close" } });
    const create = await fetch(`${baseUrl}/api/events`, {
      method: "POST",
      headers: { connection: "close" },
    });
    const internal = await fetch(`${baseUrl}/internal/holds`, {
      method: "POST",
      headers: { connection: "close" },
    });

    assert.equal(event.status, 404);
    assert.equal((await event.json()).error, "event_not_found");
    assert.equal(create.status, 501);
    assert.equal(internal.status, 404);
  });
});
