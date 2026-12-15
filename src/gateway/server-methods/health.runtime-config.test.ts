// The health RPC returns runtime-config drift only to clients that advertise it.
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { GATEWAY_CLIENT_CAPS } from "../../../packages/gateway-protocol/src/client-info.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import { withStateDirEnv } from "../../test-helpers/state-dir-env.js";
import type { HealthSummary } from "../health/types.js";
import { healthHandlers } from "./health.js";

const { readCurrentRuntimeConfigHealthMock } = vi.hoisted(() => ({
  readCurrentRuntimeConfigHealthMock: vi.fn<() => HealthSummary["runtimeConfig"]>(),
}));

// A retired sample answers with the gateway's current config facts, which this fixture sets.
vi.mock("../server/health-state.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../server/health-state.js")>()),
  readCurrentRuntimeConfigHealth: readCurrentRuntimeConfigHealthMock,
}));

const runtimeConfig: NonNullable<HealthSummary["runtimeConfig"]> = {
  state: "drift",
  driftPaths: ["agents.defaults.model"],
  liveDefaultModel: "openai/gpt-5.6-sol",
  observedDefaultModel: "openai/gpt-5.6-terra",
};

function healthWithRuntimeConfig(
  config: HealthSummary["runtimeConfig"] = runtimeConfig,
): HealthSummary {
  return {
    ok: true,
    ts: Date.now(),
    durationMs: 1,
    channels: {},
    channelOrder: [],
    channelLabels: {},
    heartbeatSeconds: 0,
    agents: [],
    sessions: { path: "/tmp/sessions.json", count: 0, recent: [] },
    runtimeConfig: config,
  };
}

async function requestHealth(params: {
  cache: HealthSummary | null;
  caps?: string[];
  refreshHealthSnapshot?: Mock<() => Promise<HealthSummary>>;
}) {
  const cachedConfig = params.cache?.runtimeConfig;
  const respond = vi.fn();
  const refreshHealthSnapshot =
    params.refreshHealthSnapshot ?? vi.fn(async () => healthWithRuntimeConfig());
  await healthHandlers.health!({
    req: {} as never,
    params: {},
    respond: respond as never,
    context: {
      getHealthCache: () => params.cache,
      refreshHealthSnapshot,
      getRuntimeSnapshot: () => ({ channels: {}, channelAccounts: {} }),
      logHealth: { error: vi.fn() },
    } as never,
    client: {
      connect: { role: "operator", scopes: ["operator.read"], caps: params.caps },
    } as never,
    isWebchatConnect: () => false,
  });
  expect(respond).toHaveBeenCalledOnce();
  const [ok, payload, , meta] = respond.mock.calls[0] ?? [];
  expect(ok).toBe(true);
  // Omitting runtimeConfig for a legacy client must not mutate the shared cached sample.
  expect(params.cache?.runtimeConfig).toBe(cachedConfig);
  return { payload: payload as HealthSummary, meta, refreshHealthSnapshot };
}

describe("health RPC runtime-config capability", () => {
  beforeEach(() => {
    readCurrentRuntimeConfigHealthMock.mockReset();
  });

  it.each([true, false])(
    "omits runtimeConfig unless the client advertises runtime-config-health (cached: %s)",
    async (cached) => {
      await withStateDirEnv("openclaw-health-runtime-config-", async () => {
        // A cached sample carries its own facts; a retired one carries the current ones.
        const cache = cached ? healthWithRuntimeConfig() : null;
        readCurrentRuntimeConfigHealthMock.mockReturnValue(
          cached ? { state: "ok" } : runtimeConfig,
        );
        const legacy = await requestHealth({ cache });
        const advertised = await requestHealth({
          cache,
          caps: [GATEWAY_CLIENT_CAPS.RUNTIME_CONFIG_HEALTH],
        });

        expect(legacy.payload).not.toHaveProperty("runtimeConfig");
        expect(legacy.payload.ok).toBe(true);
        expect(advertised.payload.runtimeConfig).toEqual(runtimeConfig);
        expect(advertised.meta).toEqual(cached ? { cached: true } : undefined);
      });
    },
  );

  it("answers a retired sample at once with the current config facts and starts a refresh", async () => {
    await withStateDirEnv("openclaw-health-runtime-config-", async () => {
      readCurrentRuntimeConfigHealthMock.mockReturnValue(runtimeConfig);
      // The refresh never settles here: the answer must not wait for a fresh collection.
      const pending = createDeferred<HealthSummary>();
      const refreshHealthSnapshot = vi.fn(() => pending.promise);
      const caps = [GATEWAY_CLIENT_CAPS.RUNTIME_CONFIG_HEALTH];
      // A cached read starts the shared background refresh and opens its cadence window.
      await requestHealth({
        cache: healthWithRuntimeConfig({ state: "ok" }),
        caps,
        refreshHealthSnapshot,
      });
      expect(refreshHealthSnapshot).toHaveBeenCalledOnce();

      // A retired sample starts another refresh at once, inside that window.
      const { payload, meta } = await requestHealth({ cache: null, caps, refreshHealthSnapshot });
      expect(payload.runtimeConfig).toEqual(runtimeConfig);
      expect(meta).toBeUndefined();
      expect(refreshHealthSnapshot).toHaveBeenCalledTimes(2);
      expect(refreshHealthSnapshot).toHaveBeenLastCalledWith({ probe: false });
      pending.resolve(healthWithRuntimeConfig({ state: "ok" }));
    });
  });
});
