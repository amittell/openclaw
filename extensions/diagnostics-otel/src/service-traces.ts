import {
  ROOT_CONTEXT,
  context as otelContextApi,
  isSpanContextValid,
  trace,
  type SpanContext,
  type SpanKind,
  type Tracer,
} from "@opentelemetry/api";
import { pruneMapToMaxSize } from "openclaw/plugin-sdk/collection-runtime";
import {
  normalizeDiagnosticTraceContext,
  normalizeDiagnosticValue,
} from "openclaw/plugin-sdk/diagnostic-runtime";
import type {
  DiagnosticEventMetadata,
  DiagnosticEventPayload,
  DiagnosticTraceContext,
} from "openclaw/plugin-sdk/diagnostic-runtime";
import { redactOtelAttributes } from "./service-attributes.js";
import { MAX_RETAINED_TRUSTED_SPAN_CONTEXTS } from "./service-constants.js";
import { contextForTraceContext, normalizedTrustedTraceContext } from "./service-trace-context.js";

export function createDiagnosticsTraceRuntime(
  tracer: Tracer,
  runtimeOptions: {
    captureContent?: boolean;
    /** Receives the stale-span watchdog's force-end notices. */
    logger?: { info(message: string): void };
  } = {},
) {
  const logger = runtimeOptions.logger ?? { info: () => {} };
  const activeTrustedSpans = new Map<string, ReturnType<typeof tracer.startSpan>>();
  const activeTrustedSpanAliases = new Map<
    string,
    { span: ReturnType<typeof tracer.startSpan>; spanId: string; owner: string }
  >();
  // Keeps a completed lifecycle span's real OTel context for late children, and a
  // materialized scope span's once the watchdog ends it.
  // Ended contexts remain valid parents without changing their span duration.
  // Entries live until capacity eviction or service stop.
  const retainedTrustedSpanContexts = new Map<string, SpanContext>();
  // Long-lived spans (lifecycle roots openclaw.run / openclaw.harness.run /
  // openclaw.message.processed, and materialized scope spans openclaw.turn.root /
  // openclaw.turn.scope) only export when they end. If a turn is interrupted or
  // abandoned, the completion event never fires, the span is never ended, and its
  // already-exported children are left orphaned in Tempo. This watchdog force-ends
  // any tracked span (including materialized scope spans) that outlives the
  // threshold so the parent chain always closes and the span is exported.
  const STALE_TRUSTED_SPAN_LIFETIME_MS = 15 * 60 * 1000;
  const STALE_TRUSTED_SPAN_CHECK_INTERVAL_MS = 60 * 1000;
  // Keyed by span, so an entry goes with its span once nothing tracks it.
  const activeTrustedSpanStartTimes = new WeakMap<ReturnType<typeof tracer.startSpan>, number>();
  const forceEndedStaleSpans = new WeakSet<ReturnType<typeof tracer.startSpan>>();
  // A materialized scope span's diagnostic trace id, which keys its retained context.
  const materializedScopeTraceIds = new WeakMap<ReturnType<typeof tracer.startSpan>, string>();
  let staleSpanWatchdog: ReturnType<typeof setInterval> | null = null;
  const runStaleSpanWatchdog = () => {
    const now = Date.now();
    for (const [spanId, span] of activeTrustedSpans) {
      const startedAt = activeTrustedSpanStartTimes.get(span);
      if (startedAt === undefined || now - startedAt <= STALE_TRUSTED_SPAN_LIFETIME_MS) {
        continue;
      }
      // Force-end and log once per span: a lifecycle span stays tracked and the
      // watchdog keeps ticking, so re-logging would spam the gateway log for every
      // abandoned turn, every minute, forever.
      if (forceEndedStaleSpans.has(span)) {
        continue;
      }
      // span.end() is idempotent.
      span.end(now);
      const scopeTraceId = materializedScopeTraceIds.get(span);
      if (scopeTraceId === undefined) {
        // A lifecycle span stays tracked so its late completion event and children
        // still resolve its (now-ended) context.
        forceEndedStaleSpans.add(span);
      } else {
        // A bare scope has no completion event, so tracking it would hold it until
        // service stop. Its context moves to the bounded retained cache, where late
        // children still find it.
        activeTrustedSpans.delete(spanId);
        retainedTrustedSpanContexts.set(
          retainedTrustedSpanContextKey(scopeTraceId, spanId),
          span.spanContext(),
        );
        pruneMapToMaxSize(retainedTrustedSpanContexts, MAX_RETAINED_TRUSTED_SPAN_CONTEXTS);
      }
      logger.info(
        `diagnostics-otel: stale-span watchdog force-ended span ${spanId} (age ${Math.round(
          (now - startedAt) / 1000,
        )}s > threshold ${Math.round(STALE_TRUSTED_SPAN_LIFETIME_MS / 1000)}s)`,
      );
    }
  };
  const startStaleSpanWatchdog = () => {
    if (staleSpanWatchdog) {
      return;
    }
    staleSpanWatchdog = setInterval(runStaleSpanWatchdog, STALE_TRUSTED_SPAN_CHECK_INTERVAL_MS);
    staleSpanWatchdog.unref?.();
  };
  const stopStaleSpanWatchdog = () => {
    if (staleSpanWatchdog) {
      clearInterval(staleSpanWatchdog);
      staleSpanWatchdog = null;
    }
  };
  const stopActiveTrustedSpans = () => {
    const stopAt = Date.now();
    stopStaleSpanWatchdog();
    retainedTrustedSpanContexts.clear();
    for (const span of new Set([
      ...activeTrustedSpans.values(),
      ...Array.from(activeTrustedSpanAliases.values(), (entry) => entry.span),
    ])) {
      span.end(stopAt);
    }
    activeTrustedSpans.clear();
    activeTrustedSpanAliases.clear();
  };
  const spanWithDuration = (
    name: string,
    attributes: Record<string, string | number | boolean>,
    durationMs?: number,
    options: {
      parentContext?: ReturnType<typeof contextForTraceContext> | null;
      endTimeMs?: number;
      kind?: SpanKind;
      startTimeMs?: number;
    } = {},
  ) => {
    const endTimeMs = options.endTimeMs ?? Date.now();
    const startTime =
      typeof options.startTimeMs === "number"
        ? options.startTimeMs
        : typeof durationMs === "number" && durationMs >= 0
          ? endTimeMs - durationMs
          : undefined;
    return tracer.startSpan(
      name,
      {
        attributes: redactOtelAttributes(attributes),
        ...(options.kind !== undefined ? { kind: options.kind } : {}),
        ...(startTime !== undefined ? { startTime } : {}),
      },
      options.parentContext ?? undefined,
    );
  };
  const trustedTraceContext = (evt: DiagnosticEventPayload, metadata: DiagnosticEventMetadata) =>
    metadata.trusted ? normalizeDiagnosticTraceContext(evt.trace) : undefined;
  // Internal-dispatcher events are linkable on their own; everything else defers to
  // the shared trusted-trace-context rule, which also accepts an untrusted payload
  // whose trace context came from OpenClaw-owned scope (metadata.trustedTraceContext).
  const internalOrTrustedTraceContext = (
    evt: DiagnosticEventPayload,
    metadata: DiagnosticEventMetadata,
  ) =>
    metadata.internal
      ? normalizeDiagnosticTraceContext(evt.trace)
      : normalizedTrustedTraceContext(evt, metadata);
  const trustedSpanAliasOwner = (evt: DiagnosticEventPayload): string | undefined =>
    "runId" in evt ? evt.runId || undefined : undefined;
  const trustedSpanAliasKey = (spanId: string, owner: string) => `${spanId}:run:${owner}`;
  const retainedTrustedSpanContextKey = (traceId: string, spanId: string, owner?: string) =>
    `${traceId}:${owner ? trustedSpanAliasKey(spanId, owner) : spanId}`;
  const retainedTrustedSpanContext = (
    traceContext: DiagnosticTraceContext | undefined,
    spanId: string | undefined,
    owner?: string,
  ) => {
    if (!traceContext?.traceId || !spanId) {
      return undefined;
    }
    // Keys include the diagnostic trace and owner, not the exported OTel trace id.
    return (
      (owner
        ? retainedTrustedSpanContexts.get(
            retainedTrustedSpanContextKey(traceContext.traceId, spanId, owner),
          )
        : undefined) ??
      retainedTrustedSpanContexts.get(retainedTrustedSpanContextKey(traceContext.traceId, spanId))
    );
  };
  const activeTrustedSpanAlias = (spanId: string, owner: string | undefined) => {
    if (!owner) {
      return undefined;
    }
    return activeTrustedSpanAliases.get(trustedSpanAliasKey(spanId, owner))?.span;
  };
  const internalOrTrustedParentContext = (
    evt: DiagnosticEventPayload,
    metadata: DiagnosticEventMetadata,
  ) => {
    const traceContext = internalOrTrustedTraceContext(evt, metadata);
    const parentSpanId = traceContext?.parentSpanId ?? traceContext?.spanId;
    if (!traceContext || !parentSpanId) {
      return undefined;
    }
    return contextForTraceContext({
      ...traceContext,
      spanId: parentSpanId,
    });
  };
  const internalOrTrustedExplicitParentContext = (
    evt: DiagnosticEventPayload,
    metadata: DiagnosticEventMetadata,
  ) => {
    const traceContext = internalOrTrustedTraceContext(evt, metadata);
    if (!traceContext?.parentSpanId) {
      return undefined;
    }
    return contextForTraceContext({
      ...traceContext,
      spanId: traceContext.parentSpanId,
    });
  };
  // Materializes a real recording span for a diagnostic scope that no recorder
  // created one for (the turn-root scope, or an intermediate scope a child
  // references). Without this, children parent to a remote span context whose
  // span id never exports, leaving them orphaned in the backend. The span is
  // parented to the scope's incoming remote context so it inherits the
  // diagnostic trace id and stays linked to any upstream distributed context,
  // and is tracked under the diagnostic scope span id so the child's parent
  // lookup now resolves to this real span's spanContext(). First-wins: a scope
  // may be materialized by multiple racing children; only the first creates it.
  // Ended by the stale-span watchdog (no completion event exists for a bare
  // scope), which then keeps only its retained context, or by
  // stopActiveTrustedSpans on shutdown.
  const materializeScopeSpan = (
    traceContext: DiagnosticTraceContext,
    scopeSpanId: string,
    evt: DiagnosticEventPayload,
  ) => {
    const existing = activeTrustedSpans.get(scopeSpanId);
    if (existing) {
      return existing.spanContext();
    }
    const isRoot = !traceContext.parentSpanId;
    const name = isRoot ? "openclaw.turn.root" : "openclaw.turn.scope";
    // A root scope has no upstream parent, so make the materialized span a true
    // root (ROOT_CONTEXT) to avoid a missing parent in Tempo. It carries the
    // diagnostic trace id as an attribute. A child scope parents to its own
    // parent's remote context to inherit the diagnostic trace id and stay linked
    // to any upstream distributed context. Carry the diagnostic trace's sampling
    // flags into the remote parent so the ParentBased sampler records this
    // materialized span (and its children). Without them the context defaults to
    // NONE and the whole subtree is dropped as unsampled.
    const parentContext = isRoot
      ? ROOT_CONTEXT
      : contextForTraceContext({
          traceId: traceContext.traceId,
          spanId: traceContext.parentSpanId,
          traceFlags: traceContext.traceFlags,
        });
    const span = spanWithDuration(
      name,
      {
        "openclaw.traceId": traceContext.traceId,
        "openclaw.scopeSpanId": scopeSpanId,
      },
      undefined,
      {
        parentContext,
        startTimeMs: evt.ts,
      },
    );
    activeTrustedSpans.set(scopeSpanId, span);
    activeTrustedSpanStartTimes.set(span, evt.ts);
    materializedScopeTraceIds.set(span, traceContext.traceId);
    startStaleSpanWatchdog();
    return span.spanContext();
  };
  const activeTrustedParentContext = (
    evt: DiagnosticEventPayload,
    metadata: DiagnosticEventMetadata,
  ) => {
    const traceContext = trustedTraceContext(evt, metadata);
    const parentSpanId = traceContext?.parentSpanId;
    if (!traceContext || !parentSpanId) {
      return undefined;
    }
    const owner = trustedSpanAliasOwner(evt);
    const activeParentSpan =
      activeTrustedSpans.get(parentSpanId) ?? activeTrustedSpanAlias(parentSpanId, owner);
    const spanContext =
      activeParentSpan?.spanContext() ??
      retainedTrustedSpanContext(traceContext, parentSpanId, owner);
    if (spanContext) {
      return trace.setSpanContext(otelContextApi.active(), spanContext);
    }
    // Parent scope has no real span in this process: materialize it so the
    // child links to an exported span id instead of an orphaned remote context.
    const materialized = materializeScopeSpan(traceContext, parentSpanId, evt);
    return materialized ? trace.setSpanContext(otelContextApi.active(), materialized) : undefined;
  };
  // Resolves only spans this process actually exported, so a miss leaves the caller
  // parentless rather than pointing at a span id no backend will ever receive.
  const exportedInternalOrTrustedContext = (
    evt: DiagnosticEventPayload,
    metadata: DiagnosticEventMetadata,
  ) => {
    const traceContext = internalOrTrustedTraceContext(evt, metadata);
    if (!traceContext) {
      return undefined;
    }
    const owner = trustedSpanAliasOwner(evt);
    const activeSpan =
      (traceContext.spanId
        ? (activeTrustedSpans.get(traceContext.spanId) ??
          activeTrustedSpanAlias(traceContext.spanId, owner))
        : undefined) ??
      (traceContext.parentSpanId
        ? (activeTrustedSpans.get(traceContext.parentSpanId) ??
          activeTrustedSpanAlias(traceContext.parentSpanId, owner))
        : undefined);
    if (activeSpan) {
      return trace.setSpanContext(otelContextApi.active(), activeSpan.spanContext());
    }
    const retainedSpanContext =
      retainedTrustedSpanContext(traceContext, traceContext.spanId, owner) ??
      retainedTrustedSpanContext(traceContext, traceContext.parentSpanId, owner);
    if (retainedSpanContext) {
      return trace.setSpanContext(otelContextApi.active(), retainedSpanContext);
    }
    // No real span or retained context for the referenced scope: materialize it
    // so internal children (e.g. message.delivery) link to an exported span id
    // instead of an orphaned remote context in the diagnostic trace.
    const scopeSpanId = traceContext.parentSpanId ?? traceContext.spanId;
    if (scopeSpanId) {
      const materialized = materializeScopeSpan(traceContext, scopeSpanId, evt);
      if (materialized) {
        return trace.setSpanContext(otelContextApi.active(), materialized);
      }
    }
    return undefined;
  };
  const exportedSpanContextForDiagnosticTraceContext = (
    traceContext: DiagnosticTraceContext,
  ): SpanContext | undefined => {
    if (!traceContext.spanId) {
      return undefined;
    }
    const activeSpan = activeTrustedSpans.get(traceContext.spanId);
    const spanContext =
      activeSpan?.spanContext() ?? retainedTrustedSpanContext(traceContext, traceContext.spanId);
    return spanContext && isSpanContextValid(spanContext) ? spanContext : undefined;
  };
  // Message spans additionally accept a remote parent, because their trace context can
  // come from an inbound traceparent whose span really does live in another process.
  const activeInternalOrTrustedContext = (
    evt: DiagnosticEventPayload,
    metadata: DiagnosticEventMetadata,
  ) =>
    exportedInternalOrTrustedContext(evt, metadata) ??
    internalOrTrustedParentContext(evt, metadata);
  const trackInternalOrTrustedSpan = (
    evt: DiagnosticEventPayload,
    metadata: DiagnosticEventMetadata,
    span: ReturnType<typeof tracer.startSpan>,
  ) => {
    const spanId = internalOrTrustedTraceContext(evt, metadata)?.spanId;
    if (spanId) {
      activeTrustedSpans.set(spanId, span);
      activeTrustedSpanStartTimes.set(span, evt.ts);
      startStaleSpanWatchdog();
    }
    return span;
  };
  const takeTrackedTrustedSpan = (
    evt: DiagnosticEventPayload,
    metadata: DiagnosticEventMetadata,
  ) => {
    const spanId = trustedTraceContext(evt, metadata)?.spanId;
    if (!spanId) {
      return undefined;
    }
    const span = activeTrustedSpans.get(spanId);
    if (span) {
      activeTrustedSpans.delete(spanId);
    }
    return span;
  };
  const getTrackedInternalOrTrustedSpan = (
    evt: DiagnosticEventPayload,
    metadata: DiagnosticEventMetadata,
  ) => {
    const spanId = internalOrTrustedTraceContext(evt, metadata)?.spanId;
    if (!spanId) {
      return undefined;
    }
    return activeTrustedSpans.get(spanId);
  };
  const setSpanAttrs = (
    span: ReturnType<typeof tracer.startSpan>,
    attributes: Record<string, string | number | boolean>,
  ) => {
    span.setAttributes?.(redactOtelAttributes(attributes));
  };
  // Retention keys on the diagnostic ids the event carries. Taking the whole context
  // (not a bare trace id) makes an OTel SpanContext a type error here; keying by OTel
  // ids instead would silently split every late child into its own trace.
  const completeTrackedLifecycleSpan = (
    traceContext: DiagnosticTraceContext | undefined,
    span: ReturnType<typeof tracer.startSpan>,
    endTimeMs: number,
  ) => {
    if (!traceContext?.spanId) {
      span.end(endTimeMs);
      return;
    }
    const spanId = traceContext.spanId;
    const spanContext = span.spanContext();
    const retainedKeys: Array<{ spanId: string; owner?: string }> = [{ spanId }];
    for (const [aliasKey, alias] of activeTrustedSpanAliases) {
      if (alias.span === span) {
        retainedKeys.push({ spanId: alias.spanId, owner: alias.owner });
        activeTrustedSpanAliases.delete(aliasKey);
      }
    }
    if (activeTrustedSpans.get(spanId) === span) {
      activeTrustedSpans.delete(spanId);
    }
    span.end(endTimeMs);
    for (const retainedKey of retainedKeys) {
      const traceId = traceContext.traceId;
      const retainedSpanId = retainedKey.spanId;
      const owner = retainedKey.owner;
      retainedTrustedSpanContexts.set(
        retainedTrustedSpanContextKey(traceId, retainedSpanId, owner),
        spanContext,
      );
      pruneMapToMaxSize(retainedTrustedSpanContexts, MAX_RETAINED_TRUSTED_SPAN_CONTEXTS);
    }
  };

  const addRunAttrs = (
    spanAttrs: Record<string, string | number | boolean>,
    evt: {
      runId?: string;
      sessionKey?: string;
      sessionId?: string;
      agentId?: string;
      provider?: string;
      model?: string;
      channel?: string;
      trigger?: string;
    },
  ) => {
    for (const key of ["provider", "model", "channel", "trigger"] as const) {
      const value = evt[key];
      if (value) {
        spanAttrs[`openclaw.${key}`] = value;
      }
    }
    if (evt.agentId) {
      spanAttrs["openclaw.agent"] = normalizeDiagnosticValue(evt.agentId);
    }
    // Session identity rides the captureContent gate: a collector trusted with raw
    // prompt and tool content is trusted with the session identifier, so trace
    // backends can group spans per conversation. The value is the session id —
    // the durable identifier assigned at session creation, not the session key.
    // A /new reset clears history but preserves the durable session id, so reset
    // continuations stay grouped in the same backend conversation; a fresh id
    // arises when a session is first created. The raw session key (which can
    // embed channel peer ids) is never exported.
    // Metric attributes stay low-cardinality and never carry session
    // identifiers.
    if (runtimeOptions.captureContent) {
      const sessionId = evt.sessionId;
      if (sessionId) {
        spanAttrs["gen_ai.conversation.id"] = sessionId;
        spanAttrs["openclaw.session.id"] = sessionId;
      }
    }
  };

  const paramsSummaryAttrs = (
    summary: Extract<DiagnosticEventPayload, { type: "tool.execution.started" }>["paramsSummary"],
  ): Record<string, string | number> => {
    if (!summary) {
      return {};
    }
    return {
      "openclaw.tool.params.kind": summary.kind,
      ...("length" in summary ? { "openclaw.tool.params.length": summary.length } : {}),
    };
  };
  return {
    tracer,
    activeTrustedSpans,
    activeTrustedSpanAliases,
    trustedSpanAliasKey,
    spanWithDuration,
    trustedTraceContext,
    internalOrTrustedTraceContext,
    internalOrTrustedExplicitParentContext,
    activeTrustedParentContext,
    activeInternalOrTrustedContext,
    exportedInternalOrTrustedContext,
    exportedSpanContextForDiagnosticTraceContext,
    trackInternalOrTrustedSpan,
    takeTrackedTrustedSpan,
    getTrackedInternalOrTrustedSpan,
    setSpanAttrs,
    completeTrackedLifecycleSpan,
    addRunAttrs,
    paramsSummaryAttrs,
    stopActiveTrustedSpans,
  };
}

export type DiagnosticsTraceRuntime = ReturnType<typeof createDiagnosticsTraceRuntime>;
