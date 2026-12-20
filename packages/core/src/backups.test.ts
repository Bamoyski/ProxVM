import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { newDb } from "pg-mem";
import { Pool } from "pg";
import RedisMock from "ioredis-mock";
import {
  createCore,
  hashPassword,
  createBackupSchedule,
  createBackupRun,
  listBackupSchedules,
  listBackupRuns,
  deleteBackupSchedule,
  setBackupScheduleEnabled,
  runDueBackupSchedules,
  executePendingBackups,
  finalizeBackupRuns,
  listVmSnapshots,
  getBackupOverview,
  matchSnapshotsToVms,
  resolveVmBackupId,
  runRestore,
  type CoreContext,
  type LocalConfig,
  type BackupTickerDeps,
} from "./index.js";

const masterKey = "a".repeat(64);

const localConfig: LocalConfig = {
  version: 1,
  app: {
    cookieSecure: false,
    sessionDurationHours: 12,
    sessionIdleTimeoutMinutes: 120,
    allowRegistrationOpen: false,
  },
  database: { host: "localhost", port: 5432, name: "proxvm", user: "u", password: "p", ssl: false },
  redis: { host: "127.0.0.1", port: 6379, db: 0 },
  secrets: {
    sessionSigningKey: "s".repeat(64),
    masterKeyId: "v1",
    masterKey,
  },
};

const silentLogger = {
  trace: () => undefined,
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => silentLogger,
} as never;

describe("PBS backup service", () => {
  let ctx: CoreContext;
  let cleanup: () => Promise<void>;
  let creatorId: string;
  let vmId: string;
  const proxmoxCalls: string[] = [];
  const restoreCalls: Array<{ node: string; opts: Record<string, unknown> }> = [];
  const snapshotQueries: Array<{ datastore: string; query?: { type?: string; backupId?: string } }> = [];
  let nextIdToReturn = 1200;
  let pvePbsStorages: Array<{ storage: string; datastore: string | null }> = [
    { storage: "pbs-store", datastore: "pbs-data" },
  ];
  let taskResult: { status: string; exitstatus: string | null } = { status: "stopped", exitstatus: "OK" };
  const fakeProxmox = {
    createBackup: async (node: string, opts: Record<string, unknown>) => {
      proxmoxCalls.push(`backup:${node}:${opts.vmid}:${opts.storage}:${opts.mode}`);
      return "UPID:backup:001";
    },
    restore: async (node: string, opts: Record<string, unknown>) => {
      restoreCalls.push({ node, opts });
      proxmoxCalls.push(`restore:${node}:${opts.vmid}:${opts.archive}:${opts.name}`);
      return "UPID:restore:001";
    },
    pbsStorages: async () => pvePbsStorages,
    nextId: async () => nextIdToReturn,
    taskStatus: async () => ({ ...taskResult }),
  };
  const pbsCalls: string[] = [];
  const fakePbs = {
    pruneSnapshots: async (datastore: string, opts: Record<string, unknown>) => {
      pbsCalls.push(`prune:${datastore}:${opts.backupId}:${opts.keepLast}`);
      return "UPID:prune:001";
    },
    pbsTaskStatus: async () => ({ status: "stopped", exitstatus: "OK" }),
    listBackupGroups: async () => [
      { "backup-id": "vm/9999", "backup-type": "vm", "backup-count": 2, "last-backup": 1700000000, files: [{ filename: "qemu-server.conf", password: "should-never-leak" }] },
      { "backup-id": "vm/1111", "backup-type": "vm", "backup-count": 1, "last-backup": 1700000000 },
      // Live PBS 4.2 reports bare numeric ids for vzdump-made groups.
      { "backup-id": "991", "backup-type": "vm", "backup-count": 3, "last-backup": 1700000001 },
      { "backup-id": "992", "backup-type": "ct", "backup-count": 9, "last-backup": 1700000002 },
    ],
    listSnapshots: async (datastore: string, query?: { type?: string; backupId?: string }) => {
      snapshotQueries.push({ datastore, query });
      const rows = [
        {
          "backup-id": "vm/9999",
          "backup-type": "vm",
          "backup-time": 1700000000,
          size: 1024,
          files: [{ filename: "qemu-server.conf", password: "should-never-leak" }],
          comment: "secret-comment",
        },
        { "backup-id": "991", "backup-type": "vm", "backup-time": 1700000001, size: 2048 },
        { "backup-id": "992", "backup-type": "ct", "backup-time": 1700000002 },
      ];
      const numeric = (id: string) => (id.includes("/") ? id.split("/")[1]! : id);
      return rows.filter(
        (r) =>
          (!query?.type || r["backup-type"] === query.type) &&
          (!query?.backupId || numeric(r["backup-id"]) === numeric(query.backupId)),
      );
    },
  };

  function deps(): BackupTickerDeps {
    return {
      db: ctx.db,
      vms: ctx.vms,
      users: ctx.users,
      settings: ctx.settings,
      getProxmoxClient: async () => fakeProxmox as never,
      getPbsClient: async () => fakePbs as never,
      audit: ctx.audit,
      logger: silentLogger,
    };
  }

  beforeAll(async () => {
    const mem = newDb();
    const { Pool: MemPool } = mem.adapters.createPg();
    const pool = new MemPool() as unknown as Pool;
    ctx = await createCore(localConfig, {
      db: pool,
      redis: new RedisMock() as never,
      logger: silentLogger,
    });
    cleanup = async () => {
      await pool.end().catch(() => undefined);
    };
    const creator = await ctx.users.create({
      username: "backup-op",
      passwordHash: await hashPassword("Backup-Op-1!"),
      roles: ["OPERATOR"],
    });
    creatorId = creator.id;
    const vm = await ctx.vms.create({ vmid: 991, node: "n1", name: "backup-vm" });
    vmId = vm.id;
    await ctx.settings.set("pbs.datastore", "pbs-data", { category: "infrastructure" });
  });

  afterAll(async () => {
    await cleanup();
  });

  it("rejects invalid schedule input", async () => {
    const base = { vmId, storage: "pbs-store", minute: 0, hour: 2, createdBy: creatorId };
    await expect(createBackupSchedule(ctx.db, { ...base, mode: "full" })).rejects.toThrow(/mode must be/);
    await expect(createBackupSchedule(ctx.db, { ...base, storage: "bad storage!" })).rejects.toThrow(/storage must be/);
    await expect(createBackupSchedule(ctx.db, { ...base, minute: 60 })).rejects.toThrow(/minute must be/);
    await expect(createBackupSchedule(ctx.db, { ...base, hour: 24 })).rejects.toThrow(/hour must be/);
    await expect(createBackupSchedule(ctx.db, { ...base, days: "8" })).rejects.toThrow(/days must be/);
    await expect(createBackupSchedule(ctx.db, { ...base, keepLast: 0 })).rejects.toThrow(/keepLast must be/);
    await expect(createBackupSchedule(ctx.db, { ...base, keepLast: 366 })).rejects.toThrow(/keepLast must be/);
  });

  it("creates, lists, toggles, and deletes schedules", async () => {
    const s = await createBackupSchedule(ctx.db, {
      vmId, mode: "snapshot", storage: "pbs-store", minute: 30, hour: 3, keepLast: 7, createdBy: creatorId,
    });
    expect(s.mode).toBe("snapshot");
    expect(s.keepLast).toBe(7);
    expect(s.enabled).toBe(true);
    expect((await listBackupSchedules(ctx.db, vmId)).map((x) => x.id)).toContain(s.id);
    await setBackupScheduleEnabled(ctx.db, s.id, false);
    expect((await listBackupSchedules(ctx.db, vmId)).find((x) => x.id === s.id)?.enabled).toBe(false);
    expect(await deleteBackupSchedule(ctx.db, s.id)).toBe(true);
    expect(await deleteBackupSchedule(ctx.db, s.id)).toBe(false);
  });

  it("due schedules queue exactly one PENDING run (no pile-up)", async () => {
    const now = new Date();
    const s = await createBackupSchedule(ctx.db, {
      vmId, storage: "pbs-store", minute: now.getMinutes(), hour: now.getHours(), createdBy: creatorId,
    });
    const first = await runDueBackupSchedules(deps(), now);
    expect(first.queued).toBe(1);
    const second = await runDueBackupSchedules(deps(), now);
    expect(second.queued).toBe(0);
    const runs = await listBackupRuns(ctx.db, { vmId });
    expect(runs.filter((r) => r.scheduleId === s.id && r.status === "PENDING")).toHaveLength(1);
    // NOTE: deleting the schedule first NULLs run.schedule_id (ON DELETE
    // SET NULL keeps history), so capture run ids before deleting.
    const runIds = runs.filter((r) => r.scheduleId === s.id).map((r) => r.id);
    await deleteBackupSchedule(ctx.db, s.id);
    for (const runId of runIds) {
      await ctx.db.query("DELETE FROM pbs_backups WHERE id = $1", [runId]);
    }
  });

  it("skips schedules whose creator lost authorization (fail-closed)", async () => {
    const ex = await ctx.users.create({
      username: "ex-operator",
      passwordHash: await hashPassword("Ex-Operator-1!"),
      roles: ["OPERATOR"],
    });
    const now = new Date();
    const s = await createBackupSchedule(ctx.db, {
      vmId, storage: "pbs-store", minute: now.getMinutes(), hour: now.getHours(), createdBy: ex.id,
    });
    await ctx.users.setRoles(ex.id, ["USER"]);
    const result = await runDueBackupSchedules(deps(), now);
    expect(result.queued).toBe(0);
    expect(result.skipped).toBeGreaterThanOrEqual(1);
    const audit = await ctx.audit.list({ vmId, limit: 20 });
    expect(audit.filter((a) => a.event === "BACKUP_SKIPPED").length).toBeGreaterThanOrEqual(1);
    await deleteBackupSchedule(ctx.db, s.id);
  });

  it("skips creator-less schedules", async () => {
    const now = new Date();
    const s = await createBackupSchedule(ctx.db, {
      vmId, storage: "pbs-store", minute: now.getMinutes(), hour: now.getHours(), createdBy: null,
    });
    const result = await runDueBackupSchedules(deps(), now);
    expect(result.queued).toBe(0);
    await deleteBackupSchedule(ctx.db, s.id);
  });

  it("executes pending runs and rejects revoked creators at execution", async () => {
    proxmoxCalls.length = 0;
    const run = await createBackupRun(ctx.db, {
      vmId, kind: "backup", mode: "snapshot", storage: "pbs-store", createdBy: creatorId,
    });
    const exec = await executePendingBackups(deps());
    expect(exec.started).toBe(1);
    expect(proxmoxCalls).toEqual(["backup:n1:991:pbs-store:snapshot"]);
    const reloaded = (await listBackupRuns(ctx.db, { vmId })).find((r) => r.id === run.id)!;
    expect(reloaded.status).toBe("RUNNING");
    expect(reloaded.upid).toBe("UPID:backup:001");

    // Revocation between queueing and execution fails the run, never Proxmox.
    const callsBefore = proxmoxCalls.length;
    const victim = await ctx.users.create({
      username: "revoked-runner",
      passwordHash: await hashPassword("Revoked-Run-1!"),
      roles: ["OPERATOR"],
    });
    const run2 = await createBackupRun(ctx.db, {
      vmId, kind: "backup", mode: "snapshot", storage: "pbs-store", createdBy: victim.id,
    });
    await ctx.users.setRoles(victim.id, ["USER"]);
    const exec2 = await executePendingBackups(deps());
    expect(exec2.failed).toBe(1);
    expect(proxmoxCalls.length).toBe(callsBefore);
    const failed = (await listBackupRuns(ctx.db, { vmId })).find((r) => r.id === run2.id)!;
    expect(failed.status).toBe("FAILED");
    await ctx.db.query("DELETE FROM pbs_backups WHERE id = $1 OR id = $2", [run.id, run2.id]);
  });

  it("finalizes successful runs and chains retention prunes", async () => {
    pbsCalls.length = 0;
    taskResult = { status: "stopped", exitstatus: "OK" };
    const run = await createBackupRun(ctx.db, {
      vmId, kind: "backup", mode: "snapshot", storage: "pbs-store", keepLast: 7, createdBy: creatorId,
    });
    await ctx.db.query("UPDATE pbs_backups SET status = 'RUNNING', upid = 'UPID:backup:001', started_at = NOW() WHERE id = $1", [run.id]);
    const fin = await finalizeBackupRuns(deps());
    expect(fin.finished).toBe(1);
    const done = (await listBackupRuns(ctx.db, { vmId })).find((r) => r.id === run.id)!;
    expect(done.status).toBe("OK");
    // keepLast chained exactly one prune run.
    const prunes = (await listBackupRuns(ctx.db, { vmId })).filter((r) => r.kind === "prune" && r.status === "PENDING");
    expect(prunes).toHaveLength(1);
    expect(prunes[0]!.keepLast).toBe(7);
    await ctx.db.query("DELETE FROM pbs_backups WHERE vm_id = $1", [vmId]);
  });

  it("notifies admins and the owner when a run fails", async () => {
    taskResult = { status: "stopped", exitstatus: "ERROR" };
    const run = await createBackupRun(ctx.db, {
      vmId, kind: "backup", mode: "snapshot", storage: "pbs-store", createdBy: creatorId,
    });
    await ctx.db.query("UPDATE pbs_backups SET status = 'RUNNING', upid = 'UPID:backup:bad', started_at = NOW() WHERE id = $1", [run.id]);
    await finalizeBackupRuns(deps());
    const notes = await ctx.db.query<{ audience: string; kind: string }>(
      "SELECT audience, kind FROM notifications WHERE title LIKE 'Backup % failed'",
    );
    const audiences = notes.rows.map((r) => r.audience).sort();
    expect(audiences).toEqual(["admins", creatorId].sort());
    expect(notes.rows.every((r) => r.kind === "backup")).toBe(true);
    taskResult = { status: "stopped", exitstatus: "OK" };
    await ctx.db.query("DELETE FROM pbs_backups WHERE vm_id = $1", [vmId]);
    await ctx.db.query("DELETE FROM notifications");
  });

  it("finalizes failed tasks and failed prunes honestly", async () => {
    taskResult = { status: "stopped", exitstatus: "ERROR" };
    const run = await createBackupRun(ctx.db, {
      vmId, kind: "backup", mode: "snapshot", storage: "pbs-store", createdBy: creatorId,
    });
    await ctx.db.query("UPDATE pbs_backups SET status = 'RUNNING', upid = 'UPID:backup:bad', started_at = NOW() WHERE id = $1", [run.id]);
    const fin = await finalizeBackupRuns(deps());
    expect(fin.failed).toBe(1);
    const done = (await listBackupRuns(ctx.db, { vmId })).find((r) => r.id === run.id)!;
    expect(done.status).toBe("FAILED");
    expect(done.error).toMatch(/ERROR/);
    taskResult = { status: "stopped", exitstatus: "OK" };
    await ctx.db.query("DELETE FROM pbs_backups WHERE vm_id = $1", [vmId]);
  });

  it("executes and finalizes prune runs against PBS", async () => {
    pbsCalls.length = 0;
    const run = await createBackupRun(ctx.db, {
      vmId, kind: "prune", keepLast: 5, createdBy: creatorId,
    });
    const exec = await executePendingBackups(deps());
    expect(exec.started).toBe(1);
    expect(pbsCalls).toEqual(["prune:pbs-data:991:5"]);
    const fin = await finalizeBackupRuns(deps());
    expect(fin.finished).toBe(1);
    const audit = await ctx.audit.list({ vmId, limit: 20 });
    expect(audit.filter((a) => a.event === "BACKUP_PRUNED").length).toBeGreaterThanOrEqual(1);
    await ctx.db.query("DELETE FROM pbs_backups WHERE vm_id = $1", [vmId]);
  });

  it("refuses to pile up more than the per-VM cap", async () => {
    for (let i = 0; i < 3; i++) {
      await createBackupRun(ctx.db, { vmId, kind: "backup", storage: "pbs-store", createdBy: creatorId });
    }
    await expect(
      createBackupRun(ctx.db, { vmId, kind: "backup", storage: "pbs-store", createdBy: creatorId }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await ctx.db.query("DELETE FROM pbs_backups WHERE vm_id = $1", [vmId]);
  });

  it("projects snapshots to safe scalars only", async () => {
    // Point the VM at vmid 9999 so the fixture snapshot matches.
    await ctx.db.query("UPDATE vms SET vmid = 9999 WHERE id = $1", [vmId]);
    const snaps = await listVmSnapshots(deps(), vmId);
    expect(snaps).toHaveLength(1);
    expect(snaps[0]).toMatchObject({
      snapshotId: "vm:9999:1700000000",
      backupId: "vm/9999",
      backupType: "vm",
      backupTime: new Date(1700000000 * 1000).toISOString(),
      size: 1024,
    });
    expect(JSON.stringify(snaps)).not.toContain("should-never-leak");
    expect(JSON.stringify(snaps)).not.toContain("secret-comment");
    await ctx.db.query("UPDATE vms SET vmid = 991 WHERE id = $1", [vmId]);
  });

  it("matches snapshot groups to VMs without leaking group content", async () => {
    const vms = [
      { id: "vm-a", vmid: 10 },
      { id: "vm-b", vmid: 20 },
    ];
    const groups = [
      { "backup-id": "vm/10", "backup-type": "vm", "backup-count": 2, "last-backup": 1700000000, files: [{ secret: "x" }] },
      { "backup-id": "vm/30", "backup-type": "vm", "backup-count": 1, "last-backup": 1700000000 },
      "garbage",
      null,
      { "backup-type": "vm" },
    ];
    const matched = matchSnapshotsToVms(groups, vms);
    expect(matched.get("vm-a")).toMatchObject({ count: 2 });
    expect(matched.get("vm-a")?.lastBackup).toContain("2023");
    expect(matched.has("vm-b")).toBe(false);
    expect(JSON.stringify([...matched.entries()])).not.toContain("secret");
  });

  it("matches bare numeric backup-ids from live PBS, ignoring ct collisions", async () => {
    const vms = [
      { id: "vm-a", vmid: 991 },
      { id: "vm-b", vmid: 992 },
      { id: "vm-c", vmid: 993 },
    ];
    const groups = [
      { "backup-id": "991", "backup-type": "vm", "backup-count": 3, "last-backup": 1700000001 },
      { "backup-id": "992", "backup-type": "ct", "backup-count": 9, "last-backup": 1700000002 },
      { "backup-id": "vm/993", "backup-type": "vm", "backup-count": 1, "last-backup": 1700000003 },
    ];
    const matched = matchSnapshotsToVms(groups, vms);
    expect(matched.get("vm-a")).toMatchObject({ count: 3 });
    // Bare id with ct type must not attach to the VM.
    expect(matched.has("vm-b")).toBe(false);
    expect(matched.get("vm-c")).toMatchObject({ count: 1 });
    expect(resolveVmBackupId(groups, 991)).toBe("991");
    expect(resolveVmBackupId(groups, 993)).toBe("vm/993");
    expect(resolveVmBackupId(groups, 992)).toBeNull();
    expect(resolveVmBackupId(groups, 404)).toBeNull();
  });

  it("lists bare-id snapshots and fails prunes with no snapshots honestly", async () => {
    // vmId currently points at vmid 991 -> bare "991" snapshot in the fixture.
    const snaps = await listVmSnapshots(deps(), vmId);
    expect(snaps).toHaveLength(1);
    expect(snaps[0]).toMatchObject({
      snapshotId: "vm:991:1700000001",
      backupId: "vm/991",
      backupType: "vm",
      backupTime: new Date(1700000001 * 1000).toISOString(),
      size: 2048,
    });
    expect(snapshotQueries.at(-1)).toMatchObject({ datastore: "pbs-data", query: { type: "vm", backupId: "991" } });
    // Point at a vmid with no group at all: prune resolves nothing and the
    // run fails with an honest validation error, never a blind PBS call.
    await ctx.db.query("UPDATE vms SET vmid = 4242 WHERE id = $1", [vmId]);
    const run = await createBackupRun(ctx.db, {
      vmId, kind: "prune", keepLast: 5, createdBy: creatorId,
    });
    pbsCalls.length = 0;
    const exec = await executePendingBackups(deps());
    expect(exec.failed).toBe(1);
    expect(pbsCalls).toHaveLength(0);
    const failed = (await listBackupRuns(ctx.db, { vmId })).find((r) => r.id === run.id)!;
    expect(failed.status).toBe("FAILED");
    expect(failed.error).toMatch(/No snapshots found/);
    await ctx.db.query("UPDATE vms SET vmid = 991 WHERE id = $1", [vmId]);
    await ctx.db.query("DELETE FROM pbs_backups WHERE vm_id = $1", [vmId]);
  });

  it("queues restores only for snapshots owned by the VM", async () => {
    await ctx.db.query("DELETE FROM pbs_backups WHERE vm_id = $1", [vmId]);
    snapshotQueries.length = 0;
    const run = await runRestore(deps(), {
      vmId,
      backupId: "vm:991:1700000001",
      name: "restored-ok",
      userId: creatorId,
    });
    expect(run).toMatchObject({
      kind: "restore",
      status: "PENDING",
      backupId: "vm:991:1700000001",
      restoreName: "restored-ok",
      datastore: "pbs-data",
    });
    expect(snapshotQueries.at(-1)).toMatchObject({
      datastore: "pbs-data",
      query: { type: "vm", backupId: "991" },
    });
    await expect(
      runRestore(deps(), { vmId, backupId: "vm:991:1700000009", name: "restored-missing", userId: creatorId }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      runRestore(deps(), { vmId, backupId: "vm:9999:1700000000", name: "restored-wrong-vm", userId: creatorId }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(
      runRestore(deps(), { vmId, backupId: "vm:991:1700000001", name: "bad name!", userId: creatorId }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(
      runRestore(deps(), { vmId, backupId: "not-a-snapshot", name: "restored-bad", userId: creatorId }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await ctx.db.query("DELETE FROM pbs_backups WHERE vm_id = $1", [vmId]);
  });

  it("executes restore into a fresh VMID with a PBS archive volume and audits it", async () => {
    await ctx.db.query("DELETE FROM pbs_backups WHERE vm_id = $1", [vmId]);
    restoreCalls.length = 0;
    proxmoxCalls.length = 0;
    nextIdToReturn = 1200;
    pvePbsStorages = [{ storage: "pbs-store", datastore: "pbs-data" }];
    taskResult = { status: "stopped", exitstatus: "OK" };
    const run = await runRestore(deps(), {
      vmId,
      backupId: "vm:991:1700000001",
      name: "restored-vm",
      userId: creatorId,
    });
    const exec = await executePendingBackups(deps());
    expect(exec.started).toBe(1);
    expect(restoreCalls).toHaveLength(1);
    expect(restoreCalls[0]).toMatchObject({
      node: "n1",
      opts: {
        vmid: 1200,
        archive: "pbs-store:backup/vm/991/2023-11-14T22:13:21Z",
        name: "restored-vm",
      },
    });
    const started = (await listBackupRuns(ctx.db, { vmId })).find((r) => r.id === run.id)!;
    expect(started).toMatchObject({ status: "RUNNING", upid: "UPID:restore:001", targetVmid: 1200 });
    const auditStarted = await ctx.audit.list({ vmId, limit: 20 });
    expect(
      auditStarted.some((a) => {
        const detail = a.detail as Record<string, unknown> | null;
        return (
          a.event === "BACKUP_STARTED" &&
          detail?.kind === "restore" &&
          detail?.targetVmid === 1200 &&
          detail?.snapshotId === "vm:991:1700000001"
        );
      }),
    ).toBe(true);
    const fin = await finalizeBackupRuns(deps());
    expect(fin.finished).toBe(1);
    const done = (await listBackupRuns(ctx.db, { vmId })).find((r) => r.id === run.id)!;
    expect(done.status).toBe("OK");
    const auditFinished = await ctx.audit.list({ vmId, limit: 20 });
    expect(
      auditFinished.some((a) => {
        const detail = a.detail as Record<string, unknown> | null;
        return a.event === "BACKUP_FINISHED" && detail?.kind === "restore" && detail?.targetVmid === 1200;
      }),
    ).toBe(true);
    await ctx.db.query("DELETE FROM pbs_backups WHERE vm_id = $1", [vmId]);
  });

  it("fails restore execution when the snapshot no longer exists", async () => {
    await ctx.db.query("DELETE FROM pbs_backups WHERE vm_id = $1", [vmId]);
    const run = await createBackupRun(ctx.db, {
      vmId,
      kind: "restore",
      storage: "",
      datastore: "pbs-data",
      backupId: "vm:991:9999999999",
      restoreName: "restored-gone",
      createdBy: creatorId,
    });
    restoreCalls.length = 0;
    const exec = await executePendingBackups(deps());
    expect(exec.failed).toBe(1);
    expect(restoreCalls).toHaveLength(0);
    const failed = (await listBackupRuns(ctx.db, { vmId })).find((r) => r.id === run.id)!;
    expect(failed.status).toBe("FAILED");
    expect(failed.error).toMatch(/no longer exists/i);
    await ctx.db.query("DELETE FROM pbs_backups WHERE vm_id = $1", [vmId]);
  });

  it("fails restore when no PVE PBS storage backs the datastore", async () => {
    await ctx.db.query("DELETE FROM pbs_backups WHERE vm_id = $1", [vmId]);
    pvePbsStorages = [];
    const run = await runRestore(deps(), {
      vmId,
      backupId: "vm:991:1700000001",
      name: "restored-no-store",
      userId: creatorId,
    });
    restoreCalls.length = 0;
    const exec = await executePendingBackups(deps());
    expect(exec.failed).toBe(1);
    expect(restoreCalls).toHaveLength(0);
    const failed = (await listBackupRuns(ctx.db, { vmId })).find((r) => r.id === run.id)!;
    expect(failed.status).toBe("FAILED");
    expect(failed.error).toMatch(/No Proxmox PBS storage/);
    pvePbsStorages = [{ storage: "pbs-store", datastore: "pbs-data" }];
    await ctx.db.query("DELETE FROM pbs_backups WHERE vm_id = $1", [vmId]);
  });

  it("denies restore queueing and execution without per-VM access", async () => {
    await ctx.db.query("DELETE FROM pbs_backups WHERE vm_id = $1", [vmId]);
    await ctx.vms.setPrivacyFlag(vmId, true);
    await expect(
      runRestore(deps(), { vmId, backupId: "vm:991:1700000001", name: "restored-private", userId: creatorId }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    const run = await createBackupRun(ctx.db, {
      vmId,
      kind: "restore",
      storage: "",
      datastore: "pbs-data",
      backupId: "vm:991:1700000001",
      restoreName: "restored-private",
      createdBy: creatorId,
    });
    restoreCalls.length = 0;
    const exec = await executePendingBackups(deps());
    expect(exec.failed).toBe(1);
    expect(restoreCalls).toHaveLength(0);
    const failed = (await listBackupRuns(ctx.db, { vmId })).find((r) => r.id === run.id)!;
    expect(failed.status).toBe("FAILED");
    expect(failed.error).toMatch(/not authorized|no longer authorized/i);
    // A direct grant restores access: queueing succeeds again.
    await ctx.db.query("INSERT INTO vm_access (vm_id, user_id) VALUES ($1, $2)", [vmId, creatorId]);
    const allowed = await runRestore(deps(), {
      vmId,
      backupId: "vm:991:1700000001",
      name: "restored-private-granted",
      userId: creatorId,
    });
    expect(allowed.status).toBe("PENDING");
    await ctx.db.query("DELETE FROM vm_access WHERE vm_id = $1 AND user_id = $2", [vmId, creatorId]);
    await ctx.vms.setPrivacyFlag(vmId, false);
    await ctx.db.query("DELETE FROM pbs_backups WHERE vm_id = $1", [vmId]);
  });

  it("builds a fleet overview row per VM", async () => {
    const other = await ctx.vms.create({ vmid: 992, node: "n1", name: "overview-other" });
    await createBackupSchedule(ctx.db, {
      vmId, storage: "pbs-store", minute: 5, hour: 5, createdBy: creatorId,
    });
    const run = await createBackupRun(ctx.db, {
      vmId, kind: "backup", storage: "pbs-store", createdBy: creatorId,
    });
    await ctx.db.query("UPDATE pbs_backups SET status = 'OK', finished_at = NOW() WHERE id = $1", [run.id]);
    const overview = await getBackupOverview(
      { db: ctx.db, settings: ctx.settings, getPbsClient: async () => null },
      [
        { id: vmId, name: "backup-vm", vmid: 991, node: "n1" },
        { id: other.id, name: "overview-other", vmid: 992, node: "n1" },
      ],
    );
    const mine = overview.find((r) => r.vmId === vmId)!;
    expect(mine.schedules).toBe(1);
    expect(mine.enabledSchedules).toBe(1);
    expect(mine.lastRun).toMatchObject({ status: "OK", kind: "backup" });
    // PBS unavailable degrades to null snapshots, never throws.
    expect(mine.lastSnapshot).toBeNull();
    expect(overview.find((r) => r.vmId === other.id)).toMatchObject({ schedules: 0, lastRun: null });
    await ctx.db.query("DELETE FROM pbs_backup_schedules WHERE vm_id = $1 OR vm_id = $2", [vmId, other.id]);
    await ctx.db.query("DELETE FROM pbs_backups WHERE vm_id = $1", [vmId]);
    await ctx.db.query("DELETE FROM vms WHERE id = $1", [other.id]);
  });
});
