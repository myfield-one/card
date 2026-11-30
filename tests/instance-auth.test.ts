import assert from "node:assert/strict";
import test from "node:test";
import { ClientError, type BucketGrant, type InstanceKey } from "@myfield/sdk";
import "fake-indexeddb/auto";
import {
  clearAuthorizationAfterDisconnect, importLegacyGrant, importLegacyIdentity, needsSyncReconnect, readLegacyBucketGrant,
  retriesCardFeed,
} from "../src/sync/instance-auth.ts";

const legacyKey = { instanceId: "legacy-instance" } as InstanceKey;

function target(current: InstanceKey | null, importError?: Error) {
  const imported: InstanceKey[] = [];
  return {
    imported,
    async getKey() { return current; },
    async importKey(key: InstanceKey) {
      if (importError) throw importError;
      imported.push(key);
    },
  };
}

test("an existing SDK identity is kept without reading the legacy key", async () => {
  const instance = target({ instanceId: "sdk-instance" } as InstanceKey);
  let reads = 0;
  await importLegacyIdentity(instance, async () => { reads++; return legacyKey; });
  assert.equal(reads, 0);
  assert.deepEqual(instance.imported, []);
});

test("the legacy key is imported once, and new users import nothing", async () => {
  const existing = target(null);
  await importLegacyIdentity(existing, async () => legacyKey);
  assert.deepEqual(existing.imported, [legacyKey]);

  const fresh = target(null);
  await importLegacyIdentity(fresh, async () => null);
  assert.deepEqual(fresh.imported, []);
});

test("an incompatible legacy key falls back to a new identity, while other failures propagate", async () => {
  const warn = console.warn;
  console.warn = () => {};
  try {
    await importLegacyIdentity(target(null, new ClientError("INVALID_INSTANCE_KEY", "invalid")), async () => legacyKey);
  } finally {
    console.warn = warn;
  }
  const storageFailure = new ClientError("STORAGE_ERROR", "unavailable");
  await assert.rejects(importLegacyIdentity(target(null, storageFailure), async () => legacyKey), storageFailure);
  const readFailure = new Error("legacy database unavailable");
  await assert.rejects(importLegacyIdentity(target(null), async () => { throw readFailure; }), readFailure);
});

test("reconnect is offered only to devices with a legacy identity that have not reconnected or dismissed it", async () => {
  let reads = 0;
  const legacy = async () => { reads++; return legacyKey; };
  assert.equal(await needsSyncReconnect(true, false, legacy), false);
  assert.equal(await needsSyncReconnect(false, true, legacy), false);
  assert.equal(reads, 0);
  assert.equal(await needsSyncReconnect(false, false, legacy), true);
  assert.equal(await needsSyncReconnect(false, false, async () => null), false);
  assert.equal(await needsSyncReconnect(false, false, async () => { throw new Error("unavailable"); }), false);
});


test("legacy migration reads the active device grant and leaves a signed-out device alone", async () => {
  const appId = "card.myfield.one";
  const prefix = `instance:${appId}:`;
  const resourceId = `urn:myfield:bucket:${appId}`;
  const instanceId = "inst_" + "1".repeat(32);
  const contextKey = `${prefix}context:${encodeURIComponent(resourceId)}:${instanceId}`;
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("mf-auth-v1");
    request.onupgradeneeded = () => request.result.createObjectStore("instance");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const publicKey = { kty: "EC", crv: "P-256", x: "x", y: "y" };
  const keyId = "bk_" + "3".repeat(32);
  const grant: BucketGrant = {
    v: 1, mfid: "ab".repeat(16), instanceId, resourceId,
    grantRecordId: "ar_" + "4".repeat(32), issuedAt: new Date().toISOString(), keyId, capabilities: ["read", "write"],
    envelope: {
      kind: "bucket-key", bucketId: appId, keyId, targetInstanceId: instanceId,
      wrapAlg: "ECDH-HKDF-SHA-256/AES-GCM-256", targetWrappingPublicJwk: publicKey, ephemeralPublicJwk: publicKey,
      salt: "salt", iv: "iv", aad: "aad", ciphertext: "ciphertext",
    },
  };
  const write = (operation: (store: IDBObjectStore) => void) => new Promise<void>((resolve, reject) => {
    const tx = db.transaction("instance", "readwrite");
    operation(tx.objectStore("instance"));
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
  try {
    await write(store => {
      store.put({ v: 1, instanceId }, `${prefix}active-instance:current`);
      store.put({ v: 1, ...grant, bucketAccessGrant: grant }, contextKey);
    });
    assert.deepEqual(await readLegacyBucketGrant(appId, instanceId), grant);
    assert.equal(await readLegacyBucketGrant(appId, "other-instance"), null);
    await write(store => store.put({ v: 1, ...grant, bucketAccessGrant: { ...grant, envelope: {} } }, contextKey));
    await assert.rejects(readLegacyBucketGrant(appId, instanceId),
      (error: unknown) => error instanceof ClientError && error.code === "NOT_AUTHORIZED");
    await write(store => store.delete(contextKey));
    assert.equal(await readLegacyBucketGrant(appId, instanceId), null);
  } finally {
    db.close();
  }
});

test("a legacy grant is imported only while sync is wanted", async () => {
  const grant = { grantRecordId: "ar_1" } as BucketGrant;
  const imported: unknown[] = [];
  const instance = { async importKey(_key: InstanceKey, options: unknown) { imported.push(options); } };
  assert.equal(await importLegacyGrant(instance, legacyKey, grant, "https://api.example", () => false), false);
  assert.deepEqual(imported, []);
  assert.equal(await importLegacyGrant(instance, legacyKey, grant, "https://api.example", () => true), true);
  assert.deepEqual(imported, [{ bucketGrant: grant, apiUrl: "https://api.example" }]);
});

test("connecting after an explicit disconnect clears any surviving SDK authorization first", async () => {
  let disconnects = 0;
  const instance = { async disconnect() { disconnects++; } };
  await clearAuthorizationAfterDisconnect(instance, true);
  await clearAuthorizationAfterDisconnect(instance, null);
  assert.equal(disconnects, 0);
  await clearAuthorizationAfterDisconnect(instance, false);
  assert.equal(disconnects, 1);
});

test("the feed is not retried on a timer after authorization loss or a storage policy denial", () => {
  assert.equal(retriesCardFeed(new ClientError("NOT_AUTHORIZED", "revoked")), false);
  assert.equal(retriesCardFeed(new ClientError("APP_POLICY_DENIED", "storage off", { status: 403 })), false);
  assert.equal(retriesCardFeed(new ClientError("NETWORK_ERROR", "offline", { retryable: true })), true);
  assert.equal(retriesCardFeed(new ClientError("INVALID_RESPONSE", "bad cursor")), true);
});
