import { describe, expect, it } from "vitest";
import { ProxmoxApiError, ProxmoxClient } from "./proxmox/client.js";

function clientWith(fetchImpl: typeof fetch): ProxmoxClient {
  return new ProxmoxClient({
    url: "https://192.0.2.1:8006",
    tokenId: "root@pve!test",
    tokenSecret: "secret",
    verifySsl: false,
    fetchImpl,
  });
}

describe("ProxmoxClient error reporting", () => {
  it("surfaces upstream pseudo-status 595 (offline node) with structured detail instead of opaque failure", async () => {
    const client = clientWith((async () => new Response("", { status: 595 })) as unknown as typeof fetch);
    let caught: ProxmoxApiError | null = null;
    try {
      await client.storages("pve-node-02");
    } catch (err) {
      caught = err as ProxmoxApiError;
    }
    expect(caught).toBeInstanceOf(ProxmoxApiError);
    expect(caught?.statusCode).toBe(595);
    expect(caught?.message).toMatch(/non-JSON response \(HTTP 595\)/);
    expect(caught?.detail?.upstreamStatus).toBe(595);
    expect(caught?.detail?.path).toContain("/nodes/pve-node-02/storage");
  });

  it("wraps transport failures (connect/TLS/timeout) with hostname, port and cause", async () => {
    const client = clientWith((async () => {
      throw new Error("connect ECONNREFUSED 192.0.2.1:8006");
    }) as unknown as typeof fetch);
    let caught: ProxmoxApiError | null = null;
    try {
      await client.version();
    } catch (err) {
      caught = err as ProxmoxApiError;
    }
    expect(caught).toBeInstanceOf(ProxmoxApiError);
    expect(caught?.statusCode).toBe(0);
    // User-facing message must not disclose the configured host/URL;
    // structured detail keeps it for logs and privileged responses.
    expect(caught?.message ?? "").not.toMatch(/192\.0\.2\.1|https?:\/\//);
    expect(caught?.message).toMatch(/Cannot reach the Proxmox API/);
    expect(caught?.detail?.hostname).toBe("192.0.2.1");
    expect(caught?.detail?.port).toBe("8006");
    expect(String(caught?.detail?.cause)).toMatch(/ECONNREFUSED/);
  });

  it("includes the upstream PVE error message for runtime 500s (e.g. bad clone params)", async () => {
    const client = clientWith((async () =>
      new Response(JSON.stringify({ data: null, message: "parameter 'storage' not allowed for linked clones\n" }), {
        status: 500,
      })) as unknown as typeof fetch);
    let caught: ProxmoxApiError | null = null;
    try {
      await client.clone({ node: "pve-node-01", templateVmid: 126, newVmid: 201, name: "Test", storage: "local-lvm", full: false, target: "pve-node-01" });
    } catch (err) {
      caught = err as ProxmoxApiError;
    }
    expect(caught).toBeInstanceOf(ProxmoxApiError);
    expect(caught?.statusCode).toBe(500);
    expect(caught?.message).toMatch(/Proxmox API HTTP 500: parameter 'storage' not allowed for linked clones/);
    expect(caught?.detail?.path).toContain("/qemu/126/clone");
  });

  // CodeQL js/polynomial-redos alert #4: the constructor must normalize
  // slash-heavy base URLs without regex backtracking.
  it("strips many trailing slashes from the base URL in linear time", async () => {
    let requested = "";
    const client = new ProxmoxClient({
      url: `https://192.0.2.1:8006${"/".repeat(50_000)}`,
      tokenId: "root@pve!test",
      tokenSecret: "secret",
      verifySsl: false,
      fetchImpl: (async (url: unknown) => {
        requested = String(url);
        return new Response(JSON.stringify({ data: { version: "8.0", release: "8.0", repoid: "abc" } }), {
          status: 200,
        });
      }) as unknown as typeof fetch,
    });
    await client.version();
    expect(requested).toBe("https://192.0.2.1:8006/api2/json/version");
  });

  it("sends with-local-disks on migrate by default", async () => {
    let body = "";
    const client = clientWith((async (_url: unknown, init?: RequestInit) => {
      body = String(init?.body ?? "");
      return new Response(JSON.stringify({ data: "UPID:1" }), { status: 200 });
    }) as unknown as typeof fetch);
    await client.migrate("pve-node-01", 134, "pve-node-03", true);
    expect(JSON.parse(body)).toMatchObject({ target: "pve-node-03", online: 1, "with-local-disks": 1 });
  });

  it("restores via POST /nodes/{node}/qemu with archive and a fresh target VMID", async () => {
    let seenUrl = "";
    let body = "";
    const client = clientWith((async (url: unknown, init?: RequestInit) => {
      seenUrl = String(url);
      body = String(init?.body ?? "");
      return new Response(JSON.stringify({ data: "UPID:restore:1" }), { status: 200 });
    }) as unknown as typeof fetch);
    await expect(
      client.restore("pve-node-01", {
        vmid: 1200,
        archive: "pbs-store:backup/vm/991/2023-11-14T22:13:21Z",
        name: "restored-vm",
      }),
    ).resolves.toBe("UPID:restore:1");
    expect(seenUrl).toContain("/api2/json/nodes/pve-node-01/qemu");
    expect(seenUrl).not.toContain("/restore");
    expect(JSON.parse(body)).toMatchObject({
      vmid: 1200,
      archive: "pbs-store:backup/vm/991/2023-11-14T22:13:21Z",
      name: "restored-vm",
      unique: 1,
    });
  });

  it("projects PBS storage config to storage + datastore only (no secrets)", async () => {
    const client = clientWith((async (url: unknown) => {
      expect(String(url)).toContain("/api2/json/storage?type=pbs");
      return new Response(
        JSON.stringify({
          data: [
            { storage: "pbs-store", datastore: "pbs-data", username: "root@pam", password: "must-not-leak" },
            { datastore: "orphan" },
          ],
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch);
    const result = await client.pbsStorages();
    expect(result).toEqual([{ storage: "pbs-store", datastore: "pbs-data" }]);
    expect(JSON.stringify(result)).not.toContain("must-not-leak");
  });

  it("returns parsed data for valid JSON responses", async () => {
    const client = clientWith((async () =>
      new Response(JSON.stringify({ data: { storage: "local-lvm" } }), { status: 200 })) as unknown as typeof fetch);
    const result = await client.storages("pve-node-03");
    expect(result).toEqual({ storage: "local-lvm" });
  });
});
