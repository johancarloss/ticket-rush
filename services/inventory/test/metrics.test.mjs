import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { createAppServer } from "../dist/app.js";
import { recordHold } from "../dist/metrics.js";

const logger = { info() {}, error() {} };

async function withServer(run) {
  const server = createAppServer(logger);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

async function scrape(baseUrl) {
  const response = await fetch(`${baseUrl}/metrics`, { headers: { connection: "close" } });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /^text\/plain/);
  return response.text();
}

test("metrics label requests by route pattern, never by the id in the path", async () => {
  await withServer(async (baseUrl) => {
    await fetch(`${baseUrl}/api/events/E1/seats`, { headers: { connection: "close" } });
    await fetch(`${baseUrl}/api/events/E2/seats`, { headers: { connection: "close" } });
    const body = await scrape(baseUrl);
    assert.match(body, /inventory_http_requests_total\{route="\/api\/events\/\{event_id\}\/seats",method="GET",status="200"\} 2/);
    assert.match(body, /inventory_http_request_duration_seconds_count\{route="\/api\/events\/\{event_id\}\/seats",method="GET",status="200"\} 2/);
    assert.doesNotMatch(body, /E1|E2/);
  });
});

test("scraping /metrics is not counted as a request", async () => {
  await withServer(async (baseUrl) => {
    await scrape(baseUrl);
    const body = await scrape(baseUrl);
    assert.doesNotMatch(body, /route="\/metrics"/);
  });
});

test("hold results start at zero and add up per seat", async () => {
  await withServer(async (baseUrl) => {
    const before = await scrape(baseUrl);
    assert.match(before, /inventory_holds_total\{result="unavailable"\} 0/);
    recordHold("won", 2);
    const after = await scrape(baseUrl);
    assert.match(after, /inventory_holds_total\{result="won"\} 2/);
  });
});
