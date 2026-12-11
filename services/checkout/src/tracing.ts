import { NodeSDK } from "@opentelemetry/sdk-node";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { HttpInstrumentation } from "@opentelemetry/instrumentation-http";
import { PgInstrumentation } from "@opentelemetry/instrumentation-pg";
import { IORedisInstrumentation } from "@opentelemetry/instrumentation-ioredis";

const ignoredPaths = new Set(["/health", "/metrics"]);

const sdk = process.env.OTEL_EXPORTER_OTLP_ENDPOINT ? new NodeSDK({
  serviceName: process.env.OTEL_SERVICE_NAME || "checkout",
  traceExporter: new OTLPTraceExporter(),
  metricReaders: [],
  logRecordProcessors: [],
  instrumentations: [
    new HttpInstrumentation({
      ignoreIncomingRequestHook: (request) => ignoredPaths.has((request.url ?? "").split("?")[0]),
    }),
    new PgInstrumentation(),
    new IORedisInstrumentation(),
  ],
}) : undefined;

sdk?.start();

export async function shutdownTracing(): Promise<void> {
  await sdk?.shutdown();
}
