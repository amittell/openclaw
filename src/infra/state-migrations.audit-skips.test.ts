import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { EMPTY_LEGACY_SESSION_SURFACES } from "../plugins/legacy-session-surfaces.types.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { loadExecApprovalsReadOnly } from "./exec-approvals-store.js";
import { openLegacyAuditRawCheckpointStore } from "./state-migrations.audit-checkpoints.js";
import {
  AuditMigrationFixture,
  buildAuditScrubbedContent,
  configAuditRecord,
  failArchiveHardening,
  failAuditMove,
  systemAuditEvent,
  withAuditMigrationFixture,
  writeAuditRestoreJournal,
} from "./state-migrations.audit.test-support.js";
import { autoMigrateLegacyState } from "./state-migrations.doctor.js";
import { throwIfDoctorStateMigrationRefused } from "./state-migrations.messages.js";

afterEach(() => vi.restoreAllMocks());
type MigrationResult = Awaited<ReturnType<typeof autoMigrateLegacyState>>;

async function withDoctorAudit(
  run: (
    state: OpenClawTestState,
    audit: AuditMigrationFixture,
    migrate: () => ReturnType<typeof autoMigrateLegacyState>,
  ) => Promise<void>,
) {
  await withOpenClawTestState({ label: "audit-skip" }, async (state) => {
    const cfg = { plugins: { enabled: false } };
    await state.writeConfig(cfg);
    await run(state, new AuditMigrationFixture(state.stateDir), () =>
      autoMigrateLegacyState({
        cfg,
        doctorOnlyStateMigrations: true,
        env: state.env,
        homedir: () => state.home,
        legacySessionSurfaces: EMPTY_LEGACY_SESSION_SURFACES,
      }),
    );
  });
}

const seedApprovals = (state: OpenClawTestState) =>
  state.writeJson("exec-approvals.json", {
    version: 1,
    defaults: { security: "allowlist", ask: "on-miss" },
    agents: {},
  });
const receipt = (result: MigrationResult, id: string) =>
  result.stepReceipts.find((entry) => entry.id === id);
async function expectContinued(result: MigrationResult, file: string) {
  expect(() => throwIfDoctorStateMigrationRefused(result.stepReceipts)).not.toThrow();
  expect(receipt(result, "exec-approvals")).toMatchObject({ outcome: "completed" });
  await expect(fs.access(file)).rejects.toMatchObject({ code: "ENOENT" });
}

/** Imports one record, then leaves its raw archive without the sanitized companion in the given shape. */
async function seedMissingCompanion(
  audit: AuditMigrationFixture,
  shape: "empty" | "imported" | "moved file",
) {
  const record = configAuditRecord("***");
  await audit.writeJsonLines(audit.config.source, [record]);
  if (shape === "moved file") {
    // Whole-second timestamps survive a utimes round trip exactly.
    await fs.utimes(audit.config.source, 1_700_000_000, 1_700_000_000);
  }
  expect((await audit.migrate()).warnings).toEqual([]);
  if (shape === "imported") {
    await audit.appendJsonLines(audit.config.raw, [record]);
    const failure = failArchiveHardening(audit, audit.config.sanitized, "interrupted import");
    expect((await audit.migrate()).warnings.join("\n")).toContain("interrupted import");
    failure.mockRestore();
  } else if (shape === "moved file") {
    // Same bytes, size and mtime under a new file identity, as after a volume remount or
    // copy. The copy is written beside the original so it cannot reuse its inode.
    const before = await fs.stat(audit.config.raw);
    const bytes = await fs.readFile(audit.config.raw);
    const copy = `${audit.config.raw}.copy`;
    await fs.copyFile(audit.config.raw, copy);
    await fs.utimes(copy, before.atimeMs / 1000, before.mtimeMs / 1000);
    await fs.rename(copy, audit.config.raw);
    const after = await fs.stat(audit.config.raw);
    expect(after.ino).not.toBe(before.ino);
    expect([after.size, after.mtimeMs]).toEqual([before.size, before.mtimeMs]);
    await expect(fs.readFile(audit.config.raw)).resolves.toEqual(bytes);
  } else {
    // Revisit unchanged content after a backup restore changes file metadata.
    await fs.utimes(audit.config.raw, 1, 1);
  }
  await fs.rm(audit.config.sanitized);
}

it.each([
  ["checkpointless whitespace", "checkpointless raw archive begins with ambiguous whitespace"],
  ["checkpoint capacity", "durable raw-archive checkpoint capacity is exhausted"],
  ["hard links unavailable", "filesystem rejects native no-replace rename and hard links"],
  ["missing companion, empty", "sanitized companion is missing"],
  ["missing companion, imported", "sanitized companion is missing"],
  ["truncated companion, empty", "sanitized companion is truncated"],
  ["truncated companion, imported", "sanitized companion is truncated"],
])("continues later repairs after %s and preserves recovery inputs", (shape, warning) =>
  withDoctorAudit(async (state, audit, migrate) => {
    const { source, raw, sanitized } = audit.config;
    const record = configAuditRecord("***");
    let preservedPath = raw;
    if (shape === "checkpointless whitespace") {
      await audit.seedRawArchive(audit.config, buildAuditScrubbedContent(512));
      await audit.writeJsonLines(sanitized, Array(45).fill(record));
    } else if (shape !== "hard links unavailable") {
      await audit.writeJsonLines(source, [record]);
      expect((await audit.migrate()).warnings).toEqual([]);
      const store = openLegacyAuditRawCheckpointStore(state.stateDir);
      const checkpoint = store.entries()[0]!;
      if (shape === "checkpoint capacity") {
        store.registerLegacyMany(
          Array.from({ length: 9_999 }, (_, index) => ({
            ...checkpoint,
            key: `retained-generation-${index}`,
            value: { ...checkpoint.value, generationKey: `retained-generation-${index}` },
          })),
        );
        await audit.writeJsonLines(source, [record]);
        preservedPath = source;
      } else {
        if (shape.endsWith("imported")) {
          await audit.appendJsonLines(raw, [record]);
          const failure = failArchiveHardening(audit, sanitized, "interrupted import");
          expect((await audit.migrate()).warnings.join("\n")).toContain("interrupted import");
          failure.mockRestore();
        } else {
          // Revisit unchanged content after a backup restore changes file metadata.
          await fs.utimes(raw, 1, 1);
        }
        if (shape.startsWith("truncated companion")) {
          const fullSanitized = await fs.readFile(sanitized);
          await fs.writeFile(
            sanitized,
            fullSanitized.subarray(0, Math.max(1, fullSanitized.length - 12)),
          );
        } else {
          await fs.rm(sanitized);
        }
      }
    } else {
      await audit.writeJsonLines(source, [record]);
      preservedPath = source;
      failAuditMove(audit, source);
    }
    const sourceBytes = await fs.readFile(preservedPath);
    const sanitizedBytes = await fs.readFile(sanitized).catch(() => undefined);
    const execPath = await seedApprovals(state);

    const result = await migrate();

    expect(receipt(result, "audit-logs")).toMatchObject({
      outcome: "skipped",
      changes: [],
      warnings: [expect.stringContaining(warning)],
    });
    const guidance =
      shape === "hard links unavailable"
        ? [source, "OPENCLAW_STATE_DIR=", state.stateDir, "openclaw doctor --fix"]
        : ["https://docs.openclaw.ai/cli/update/repair-and-recovery"];
    for (const part of guidance) {
      expect(result.warnings.join("\n")).toContain(part);
    }
    await expectContinued(result, execPath);
    expect(loadExecApprovalsReadOnly().defaults?.security).toBe("allowlist");
    const repeated = await migrate();
    expect(receipt(repeated, "audit-logs")?.outcome).toBe("skipped");
    expect(repeated.warnings.join("\n")).toContain(warning);
    expect(() => throwIfDoctorStateMigrationRefused(repeated.stepReceipts)).not.toThrow();
    await expect(fs.readFile(preservedPath)).resolves.toEqual(sourceBytes);
    if (sanitizedBytes) {
      await expect(fs.readFile(sanitized)).resolves.toEqual(sanitizedBytes);
    } else {
      await expect(fs.access(sanitized)).rejects.toMatchObject({ code: "ENOENT" });
    }
  }),
);

it.each(["empty", "imported", "moved file"] as const)(
  "keeps a %s raw archive whose sanitized companion is missing and imports nothing",
  async (shape) => {
    await withAuditMigrationFixture(async (audit) => {
      await seedMissingCompanion(audit, shape);
      const rawBytes = await fs.readFile(audit.config.raw);
      const checkpoints = openLegacyAuditRawCheckpointStore(audit.stateDir).entries();
      const imported = audit.configRecords();

      const first = await audit.migrate();
      const repeated = await audit.migrate();

      for (const result of [first, repeated]) {
        expect(result).toMatchObject({
          outcome: "skipped",
          warningDisposition: "recoverable",
          changes: [],
          warnings: [expect.stringContaining("sanitized companion is missing")],
        });
        expect(result.warnings[0]).toContain("no records remain to import");
        expect(result.warnings[0]).toContain(
          "https://docs.openclaw.ai/cli/update/repair-and-recovery",
        );
      }
      await expect(fs.readFile(audit.config.raw)).resolves.toEqual(rawBytes);
      expect(openLegacyAuditRawCheckpointStore(audit.stateDir).entries()).toEqual(checkpoints);
      expect(audit.configRecords()).toEqual(imported);
      await expect(fs.access(audit.config.sanitized)).rejects.toMatchObject({ code: "ENOENT" });
    });
  },
);

it.each([
  "rewritten",
  "malformed rewrite",
  "empty",
  "checkpointless empty",
  "append-only",
  "missing",
])("preserves migrated history and continues Doctor after a %s raw archive", (shape) =>
  withDoctorAudit(async (state, audit, migrate) => {
    const { source, raw: rawPath, sanitized: sanitizedPath } = audit.config;
    const directory = path.dirname(rawPath);
    const records = [0, 1, 2].map((index) =>
      configAuditRecord("***", { ts: `2026-07-01T00:00:0${index}.000Z` }),
    );
    if (shape === "checkpointless empty") {
      await audit.writeJsonLines(sanitizedPath, records);
      await audit.write(rawPath, "");
    } else {
      await audit.writeJsonLines(source, records);
      expect((await audit.migrate()).warnings).toEqual([]);
    }
    const sanitized = await fs.readFile(sanitizedPath);
    const retained = audit.configRecords();
    const backup = `${rawPath}.bak`;
    await audit.write(backup, " \t\n");
    await audit.write(`${source}.bak`, sanitized);
    if (shape === "rewritten") {
      await audit.writeJsonLines(rawPath, records.slice(1));
    } else if (shape === "malformed rewrite") {
      await audit.write(rawPath, "{bad json\n");
    } else if (shape === "empty") {
      await audit.write(rawPath, "");
    } else if (shape === "append-only") {
      await audit.appendJsonLines(rawPath, [records[0]]);
    } else if (shape === "missing") {
      await fs.rm(rawPath);
    }
    const raw = shape === "missing" ? undefined : await fs.readFile(rawPath);
    const execPath = await seedApprovals(state);

    const result = await migrate();

    await expectContinued(result, execPath);
    const quarantines = (await fs.readdir(directory)).filter((name) =>
      name.includes(".quarantined-"),
    );
    if (shape === "append-only" || shape === "missing") {
      expect(result.warnings).toEqual([]);
      expect(quarantines).toEqual([]);
      expect(audit.configRecords()).toHaveLength(
        retained.length + (shape === "append-only" ? 1 : 0),
      );
    } else {
      expect(quarantines).toHaveLength(1);
      const quarantined = path.join(directory, quarantines[0]!);
      expect(result.warnings).toEqual([expect.stringContaining(quarantined)]);
      expect(result.warnings[0]).toContain("expected append-only growth");
      await expect(fs.readFile(quarantined)).resolves.toEqual(raw);
      await expect(fs.access(rawPath)).rejects.toMatchObject({ code: "ENOENT" });
      expect(audit.configRecords()).toEqual(retained);
      await expect(fs.readFile(sanitizedPath)).resolves.toEqual(sanitized);
    }
    await expect(fs.readFile(backup, "utf8")).resolves.toBe(" \t\n");
    await expect(fs.readFile(`${source}.bak`)).resolves.toEqual(sanitized);
    expect((await migrate()).warnings).toEqual([]);
  }),
);

it("keeps an unsafe interrupted recovery refusing alongside an independent skip", () =>
  withDoctorAudit(async (_state, audit, migrate) => {
    await audit.seedRawArchive(audit.config, buildAuditScrubbedContent(512));
    const original = `${JSON.stringify(systemAuditEvent("original archive"))}\n`;
    const changed = original.replace("original archive", " ".repeat(16));
    await audit.seedRawArchive(audit.system, changed);
    await writeAuditRestoreJournal(audit.system.raw, Buffer.from(original));

    const result = await migrate();

    expect(result.warnings.join("\n")).toContain("ambiguous whitespace");
    expect(result.warnings.join("\n")).toContain("no longer matches its restore journal target");
    expect(receipt(result, "audit-logs")?.outcome).toBe("refused");
    expect(() => throwIfDoctorStateMigrationRefused(result.stepReceipts)).toThrow("Doctor stopped");
    await expect(fs.readFile(audit.system.raw, "utf8")).resolves.toBe(changed);
    await fs.access(audit.system.restore);
  }));

it("refuses without importing when the companion is missing and raw records remain unimported", () =>
  withDoctorAudit(async (state, audit, migrate) => {
    await audit.writeJsonLines(audit.config.source, [configAuditRecord("***")]);
    expect((await audit.migrate()).warnings).toEqual([]);
    await audit.appendJsonLines(audit.config.raw, [
      configAuditRecord("***", { ts: "2026-07-01T00:00:09.000Z" }),
    ]);
    await fs.rm(audit.config.sanitized);
    const rawBytes = await fs.readFile(audit.config.raw);
    const checkpoints = openLegacyAuditRawCheckpointStore(state.stateDir).entries();
    const imported = audit.configRecords();
    expect(imported).toHaveLength(1);
    const execPath = await seedApprovals(state);
    const execBytes = await fs.readFile(execPath);

    const result = await migrate();

    expect(receipt(result, "audit-logs")).toMatchObject({
      outcome: "refused",
      warnings: [expect.stringContaining("the raw archive contains unimported records")],
    });
    expect(result.warnings.join("\n")).toContain("from a verified backup");
    expect(() => throwIfDoctorStateMigrationRefused(result.stepReceipts)).toThrow("Doctor stopped");
    expect(receipt(result, "exec-approvals")).toMatchObject({
      outcome: "refused",
      changes: [],
      refusal: {
        code: "blocked-by-prior-refusal",
        message: expect.stringContaining('prior step "audit-logs"'),
      },
    });
    await expect(fs.readFile(execPath)).resolves.toEqual(execBytes);
    expect(audit.configRecords()).toEqual(imported);
    await expect(fs.readFile(audit.config.raw)).resolves.toEqual(rawBytes);
    expect(openLegacyAuditRawCheckpointStore(state.stateDir).entries()).toEqual(checkpoints);
    await expect(fs.access(audit.config.sanitized)).rejects.toMatchObject({ code: "ENOENT" });
  }));

it("skips Crestodian recovery when sanitized companion is truncated beside a whitespace raw archive and continues later repairs", () =>
  withDoctorAudit(async (state, audit, migrate) => {
    const crestodianSource = path.join(state.stateDir, "audit", "crestodian.jsonl");
    const crestodianSanitized = `${crestodianSource}.migrated`;
    const crestodianRaw = `${crestodianSanitized}.raw`;
    await audit.writeJsonLines(crestodianSource, [
      systemAuditEvent("Crestodian baseline event 1"),
      systemAuditEvent("Crestodian baseline event 2"),
    ]);
    expect((await audit.migrate()).warnings).toEqual([]);

    const originalSanitized = await fs.readFile(crestodianSanitized);
    const truncatedSanitized = originalSanitized.subarray(
      0,
      Math.max(1, originalSanitized.length - 18),
    );
    await fs.writeFile(crestodianSanitized, truncatedSanitized);
    await fs.utimes(crestodianRaw, 1, 1);
    const rawBytes = await fs.readFile(crestodianRaw);
    expect(rawBytes.toString("utf8").trim()).toBe("");
    const checkpointBefore = openLegacyAuditRawCheckpointStore(state.stateDir).entries();
    const execPath = await seedApprovals(state);

    const result = await migrate();

    expect(receipt(result, "audit-logs")).toMatchObject({
      outcome: "skipped",
      changes: [],
      warnings: [
        expect.stringContaining(
          "Crestodian audit log recovery because its sanitized companion is truncated and no records remain to import",
        ),
      ],
    });
    await expectContinued(result, execPath);
    expect(loadExecApprovalsReadOnly().defaults?.security).toBe("allowlist");
    await expect(fs.readFile(crestodianRaw)).resolves.toEqual(rawBytes);
    await expect(fs.readFile(crestodianSanitized)).resolves.toEqual(truncatedSanitized);
    expect(openLegacyAuditRawCheckpointStore(state.stateDir).entries()).toEqual(checkpointBefore);
  }));

it("still refuses when a truncated sanitized companion has unimported raw records or when a same-size companion is modified", () =>
  withDoctorAudit(async (state, audit, migrate) => {
    const { source, raw, sanitized } = audit.config;
    const record1 = configAuditRecord("first");
    const record2 = configAuditRecord("second");
    await audit.writeJsonLines(source, [record1]);
    expect((await audit.migrate()).warnings).toEqual([]);
    const originalSanitized = await fs.readFile(sanitized);

    // Case 1: truncated companion + unimported raw record must refuse and block later repairs.
    await audit.appendJsonLines(raw, [record2]);
    const truncated = originalSanitized.subarray(0, Math.max(1, originalSanitized.length - 10));
    await fs.writeFile(sanitized, truncated);
    const execPath = await seedApprovals(state);
    const beforeCount = audit.configRecords().length;

    const refusedTruncated = await migrate();

    expect(receipt(refusedTruncated, "audit-logs")).toMatchObject({
      outcome: "refused",
      warnings: [
        expect.stringContaining(
          "sanitized companion is truncated and the raw archive contains unimported records",
        ),
      ],
    });
    expect(() => throwIfDoctorStateMigrationRefused(refusedTruncated.stepReceipts)).toThrow(
      "Doctor stopped",
    );
    expect(audit.configRecords()).toHaveLength(beforeCount);
    await fs.access(execPath);

    // Case 2: same-size modified companion with no unimported records must still refuse on hash mismatch.
    await fs.writeFile(sanitized, originalSanitized);
    expect((await migrate()).warnings).toEqual([]);
    const updatedSanitized = await fs.readFile(sanitized);
    const tampered = Buffer.from(updatedSanitized);
    tampered[0] = tampered[0] === 0x7b ? 0x5b : 0x7b;
    await fs.writeFile(sanitized, tampered);
    await fs.utimes(raw, 1, 1);

    const refusedTampered = await migrate();

    expect(receipt(refusedTampered, "audit-logs")).toMatchObject({
      outcome: "refused",
      warnings: [expect.stringContaining("sanitized archive changed after checkpoint")],
    });
    expect(() => throwIfDoctorStateMigrationRefused(refusedTampered.stepReceipts)).toThrow(
      "Doctor stopped",
    );
  }));
