import { NodeSDK } from "@opentelemetry/sdk-node";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { HttpInstrumentation } from "@opentelemetry/instrumentation-http";
import { PgInstrumentation } from "@opentelemetry/instrumentation-pg";
import { IORedisInstrumentation } from "@opentelemetry/instrumentation-ioredis";

// Loaded with `node --import` so http, pg and ioredis are patched before main.ts imports them.
// Only the three libraries the service uses: the auto-instrumentations bundle drags in cloud detectors with known CVEs.
const ignoredPaths = new Set(["/health", "/metrics"]);

if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT) {
  const sdk = new NodeSDK({
    traceExporter: new OTLPTraceExporter(),
    instrumentations: [
      new HttpInstrumentation({
        ignoreIncomingRequestHook: (request) => ignoredPaths.has((request.url ?? "").split("?")[0]),
      }),
      new PgInstrumentation(),
      new IORedisInstrumentation(),
    ],
  });
  sdk.start();
  process.once("SIGTERM", () => void sdk.shutdown());
}
