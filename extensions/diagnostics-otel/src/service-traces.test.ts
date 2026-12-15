import { trace } from "@opentelemetry/api";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { afterEach, expect, test, vi } from "vitest";
import { createDiagnosticsTraceRuntime } from "./service-traces.js";

const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
// A scope no recorder made a span for, so its children materialize it.
const SCOPE_SPAN_ID = "00f067aa0ba902b7";

afterEach(() => {
  vi.useRealTimers();
});

test("releases a materialized scope span once the watchdog ends it and keeps it as a parent", () => {
  vi.useFakeTimers();
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  const runtime = createDiagnosticsTraceRuntime(provider.getTracer("test"));
  const childOfScope = (runId: string, spanId: string) =>
    runtime.activeTrustedParentContext(
      {
        type: "run.started",
        ts: Date.now(),
        seq: 1,
        runId,
        trace: { traceId: TRACE_ID, spanId, parentSpanId: SCOPE_SPAN_ID, traceFlags: "01" },
      },
      { trusted: true },
    );

  const first = childOfScope("run-1", "1111111111111111");
  const scopeSpanContext = first ? trace.getSpanContext(first) : undefined;
  expect(runtime.activeTrustedSpans.has(SCOPE_SPAN_ID)).toBe(true);

  // Past the 15-minute threshold, on the watchdog's next one-minute tick.
  vi.advanceTimersByTime(16 * 60 * 1000);

  expect(exporter.getFinishedSpans().map((span) => span.name)).toEqual(["openclaw.turn.scope"]);
  expect(runtime.activeTrustedSpans.size).toBe(0);
  // A late child still parents to the ended scope span instead of materializing another.
  const late = childOfScope("run-2", "2222222222222222");
  expect(late ? trace.getSpanContext(late)?.spanId : undefined).toBe(scopeSpanContext?.spanId);
  expect(runtime.activeTrustedSpans.size).toBe(0);
  runtime.stopActiveTrustedSpans();
  expect(exporter.getFinishedSpans()).toHaveLength(1);
});
