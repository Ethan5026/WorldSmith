import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openDb, type Db } from "../src/db.ts";
import { WorldService, LAN_PORTS } from "../src/worlds.ts";
import { GateService } from "../src/gate.ts";
import type { WorkerClient } from "../src/worker-client.ts";
import type { AccessService } from "../src/access.ts";
import type { Push } from "../src/push.ts";

const recipesDir = fileURLToPath(new URL("../../../recipes", import.meta.url));
let dir: string;
let db: Db;
let worlds: WorldService;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "ws-lan-"));
  db = openDb(dir);
  const worker = { status: async (slug: string) => ({ slug, container: "exited", backend: `ws-world-${slug}:25565` }) } as unknown as WorkerClient;
  worlds = new WorldService(db, worker, {} as AccessService, recipesDir);
  const spec = (slug: string) => JSON.stringify({ slug, name: slug, minecraft: { version: "26.2", protocol: 776, type: "PAPER" }, memoryMb: 2048 });
  for (let i = 0; i < 12; i++) {
    db.prepare("INSERT INTO worlds (slug, name, recipe, spec, created_at) VALUES (?, ?, 'vanilla', ?, ?)").run(`w${i}`, `World ${i}`, spec(`w${i}`), Date.now());
  }
  worlds.setFeatured("w0");
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test("Wi-Fi ports: lowest free port, stable while on, freed when off, limited", () => {
  assert.equal(worlds.setLan("w1", true), 25570);
  assert.equal(worlds.setLan("w2", true), 25571);
  assert.equal(worlds.setLan("w1", true), 25570, "turning it on again keeps the port");
  assert.equal(worlds.setLan("w1", false), null);
  assert.equal(worlds.slugForLanPort(25570), undefined);
  assert.equal(worlds.setLan("w3", true), 25570, "freed port is reused");
  for (let i = 4; i < 12; i++) worlds.setLan(`w${i}`, true);
  assert.equal(worlds.slugForLanPort(LAN_PORTS.at(-1)!), "w11");
  assert.throws(() => worlds.setLan("w1", true), /already/);
  assert.throws(() => worlds.setLan("nope", true), /No world/);
});

test("the gate routes Wi-Fi ports to their world and hangs up on unused ones", async () => {
  const gate = new GateService(db, {} as AccessService, worlds, {} as Push, "Ethan");
  worlds.setLan("w2", true); // 25570
  const main = await gate.status(776, 25565);
  assert.match(JSON.stringify(main), /World 0/, "the main port leads to the featured world");
  const lan = await gate.status(776, 25570);
  assert.match(JSON.stringify(lan), /World 2 \(Wi-Fi\)/);
  assert.equal(await gate.status(776, 25571), null, "unused Wi-Fi port: no answer");
  const login = await gate.login({ protocol: 776, username: "Steve", host: "x", port: 25571 });
  assert.equal(login.action, "kick");
  assert.match(JSON.stringify(login), /Wi-Fi play is off/);
});

test("idle sleep never stops a world under a player who is still joining", async () => {
  const stopped: string[] = [];
  const longAgo = new Date(Date.now() - 30 * 60_000).toISOString();
  worlds.worker = {
    // Both worlds have run for 30 minutes and the server counts nobody online (a joiner isn't counted yet).
    status: async (slug: string) => ({ slug, container: slug === "w1" || slug === "w2" ? "running" : "exited", backend: "", startedAt: longAgo, mc: { online: true, players: { online: 0, max: 20 } } }),
    stop: async (slug: string) => void stopped.push(slug),
    backup: async (_slug: string, label: string) => ({ id: "20261010-000000-sleep.tar.gz", label, createdAt: "", bytes: 1 }),
  } as unknown as WorkerClient;
  db.prepare("UPDATE worlds SET last_active_at = ? WHERE slug IN ('w1','w2')").run(Date.parse(longAgo));
  worlds.markActive("w1"); // the gate just piped someone into w1
  await worlds.sleepIdleWorlds();
  assert.deepEqual(stopped, ["w2"], "w1 stays up for the joining player; truly idle w2 sleeps");
});

test("deleting a world keeps a final backup, frees its Wi-Fi port and moves the featured world", async () => {
  const calls: string[] = [];
  worlds.worker = {
    status: async (slug: string) => ({ slug, container: "exited", backend: "" }),
    stop: async () => void calls.push("stop"),
    backup: async (_slug: string, label: string) => (calls.push(`backup:${label}`), { id: "20261006-000000-before-delete.tar.gz", label, createdAt: "", bytes: 1 }),
    remove: async (slug: string, purge: boolean) => void calls.push(`remove:${slug}:${purge}`),
  } as unknown as WorkerClient;
  worlds.setLan("w0", true);
  const r = await worlds.remove("w0");
  assert.equal(r.finalBackup, "20261006-000000-before-delete.tar.gz");
  assert.deepEqual(calls, ["backup:before-delete", "remove:w0:true"]);
  assert.equal(worlds.row("w0"), undefined);
  assert.equal(worlds.slugForLanPort(25570), undefined);
  assert.equal(worlds.featuredSlug(), "w1", "the next world becomes featured");
});

test("Bedrock worlds (ViaVersion) let newer clients in; Java-only worlds need the exact version", async () => {
  const gate = new GateService(db, {} as AccessService, worlds, {} as Push, "Ethan");
  const bedrock = JSON.stringify({ slug: "w1", name: "World 1", minecraft: { version: "26.2", protocol: 776, type: "PAPER" }, memoryMb: 2048, crossplay: { bedrock: true } });
  db.prepare("UPDATE worlds SET spec = ? WHERE slug = 'w1'").run(bedrock);
  const lan = worlds.setLan("w1", true)!;
  const wrong = (r: unknown) => /runs Minecraft 26\.2/.test(JSON.stringify(r));
  // Newer client on the Bedrock world: gets past the version check (then stops at access, not version).
  assert.equal(wrong(await gate.login({ protocol: 780, username: "Steve", host: "x", port: lan }).catch((e) => e)), false);
  assert.equal((await gate.status(780, lan))!.protocol, 780, "server list shows the newer client as compatible");
  // Older clients and the Java-only featured world still need 26.2.
  assert.equal(wrong(await gate.login({ protocol: 770, username: "Steve", host: "x", port: lan })), true);
  assert.equal(wrong(await gate.login({ protocol: 780, username: "Steve", host: "x", port: 25565 })), true);
  assert.equal((await gate.status(780, 25565))!.protocol, 776);
});
