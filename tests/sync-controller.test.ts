import assert from "node:assert/strict";
import test from "node:test";
import { ClientError } from "@myfield/sdk";
import "fake-indexeddb/auto";
import { loadLocalAssetRecord, saveMine } from "../src/storage.ts";
import { createCardSyncController } from "../src/sync/card-sync-controller.ts";
import { buildCardSyncIndex, checkpointHeadAfterRemoteApply, hashCardAssetDataUrl } from "../src/sync/model.ts";

test("remote index checkpoint keeps retry head when payloads were skipped", () => {
  assert.equal(checkpointHeadAfterRemoteApply("remote-v2", "remote-v1", true), "remote-v1");
  assert.equal(checkpointHeadAfterRemoteApply("remote-v2", null, true), null);
});

test("remote index checkpoint advances when all payloads were applied", () => {
  assert.equal(checkpointHeadAfterRemoteApply("remote-v2", "remote-v1", false), "remote-v2");
});

test("an absent photo stays incomplete while unrelated changes publish, then completes on retry", async (t) => {
  const preferences = new Map<string, string>();
  const indexWrites: (string | null)[] = [];
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => preferences.get(key) ?? null,
    setItem: (key: string, value: string) => {
      preferences.set(key, value);
      if (key === "mycard.sync.index") indexWrites.push(JSON.parse(value).headVersionId);
    },
  } });
  t.after(() => previous
    ? Object.defineProperty(globalThis, "localStorage", previous)
    : Reflect.deleteProperty(globalThis, "localStorage"));

  const photoId = "10000000-0000-4000-8000-000000000051";
  const receivedId = "10000000-0000-4000-8000-000000000052";
  const mineId = "10000000-0000-4000-8000-000000000053";
  const timestamp = new Date().toISOString();
  const dataUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a4S0AAAAASUVORK5CYII=";
  const received = { id: receivedId, receivedAt: timestamp, updatedAt: timestamp, data: {
    v: 2 as const, id: receivedId, contact: { fn: "Photo" },
    assets: [{ id: photoId, kind: "cardPhoto" as const, mediaType: "image/png", sourceRef: { store: "assets" as const, id: photoId } }],
  } };
  const photo = { v: 1, id: photoId, mediaType: "image/png", contentHash: await hashCardAssetDataUrl(dataUrl), dataUrl, createdAt: timestamp };
  const remote = new Map<string, { versionId: string; payload: unknown }>();
  let photoFailure: Error | undefined;
  let version = 0;
  const payloadReads: string[] = [];
  let feedHints: { objectId: string; versionId: string }[] = [];
  const client: Parameters<typeof createCardSyncController>[0] = {
    async pullCurrent(id, parse) {
      payloadReads.push(id);
      if (id === `asset:${photoId}` && photoFailure) throw photoFailure;
      const record = remote.get(id);
      if (!record) return { found: false };
      const payload = parse(record.payload);
      assert.ok(payload);
      return { found: true, versionId: record.versionId, payload };
    },
    async push(id, payload, options) {
      assert.equal(options.expectedHeadVersionId, remote.get(id)?.versionId ?? null);
      const versionId = String(++version);
      remote.set(id, { versionId, payload });
      return { ok: true, versionId };
    },
    async getHeadVersion(id) { return remote.get(id)?.versionId ?? null; },
    async watchFeed() { return (async function* () { yield* feedHints; })(); },
    dispose() {},
  };
  const controller = createCardSyncController(client);

  const lastComplete = (await controller.syncNow()).status.lastSyncedAt;
  assert.ok(lastComplete);
  const idleProbe = await controller.syncNow(true);
  assert.equal(idleProbe.pulled, 0);
  assert.equal(idleProbe.pushed, 0);
  remote.set("index:cards", { versionId: "photo-index", payload: buildCardSyncIndex([], [received], timestamp) });
  remote.set(`received:${receivedId}`, { versionId: "photo-card", payload: received });
  photoFailure = new ClientError("HTTP_ERROR", "Missing photo payload", { status: 404 });
  assert.equal((await controller.syncNow()).status.incomplete, true);
  await saveMine([{ v: 2, id: mineId, updatedAt: timestamp, contact: { fn: "Local card" } }]);
  indexWrites.length = 0;
  const partial = await controller.syncNow();
  assert.deepEqual(indexWrites, [null]);
  assert.equal(partial.status.incomplete, true);
  assert.equal(partial.status.lastError, null);
  assert.equal(partial.status.lastSyncedAt, lastComplete);
  assert.match(JSON.stringify(remote.get("index:cards")?.payload), new RegExp(mineId));

  photoFailure = new ClientError("NETWORK_ERROR", "Offline");
  const failed = await controller.syncNow();
  assert.equal(failed.status.lastError, "Offline");
  assert.equal(failed.status.lastSyncedAt, lastComplete);

  photoFailure = undefined;
  remote.set(`asset:${photoId}`, { versionId: "photo-payload", payload: photo });
  const recovered = await controller.syncNow();
  assert.equal(recovered.status.incomplete, false);
  assert.equal(recovered.status.lastError, null);
  assert.equal((await loadLocalAssetRecord(photoId))?.dataUrl, dataUrl);

  const remoteHead = remote.get("index:cards")?.versionId;
  assert.ok(remoteHead);
  assert.equal(JSON.parse(preferences.get("mycard.sync.index")!).headVersionId, remoteHead);
  controller.dispose();
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.open("mycard");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const transaction = db.transaction("assets", "readwrite");
      transaction.objectStore("assets").delete(photoId);
      transaction.oncomplete = () => { db.close(); resolve(); };
      transaction.onabort = () => { db.close(); reject(transaction.error); };
    };
  });
  const restarted = createCardSyncController(client);
  payloadReads.length = 0;
  assert.equal((await restarted.syncNow(true)).status.incomplete, false);
  assert.deepEqual(payloadReads, ["index:cards", `asset:${photoId}`]);
  assert.equal((await loadLocalAssetRecord(photoId))?.dataUrl, dataUrl);

  payloadReads.length = 0;
  assert.equal((await restarted.syncNow(true)).pulled, 0);
  assert.deepEqual(payloadReads, []);

  feedHints = [
    { objectId: `asset:${photoId}`, versionId: "photo-payload" },
    { objectId: "index:cards", versionId: remoteHead },
    { objectId: "index:cards", versionId: "new-head" },
  ];
  const notifications: string[] = [];
  await restarted.watchIndex(() => notifications.push("ready"), () => notifications.push("update"));
  assert.deepEqual(notifications, ["ready", "update"]);
});
