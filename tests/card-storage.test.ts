import assert from "node:assert/strict";
import test from "node:test";
import "fake-indexeddb/auto";
import {
  addReceived,
  deleteMineCard,
  loadActiveMineId,
  loadDeletedCardEntries,
  loadMine,
  loadReceived,
  saveMine,
  storeActiveMineId,
} from "../src/storage.ts";
import type { CardData } from "../src/crypto.ts";

const timestamp = "2026-11-29T00:00:00.000Z";
const card: CardData = {
  v: 2,
  id: "10000000-0000-4000-8000-000000000001",
  contact: { fn: "Ada Lovelace" },
};

test("receiving a card again updates the same entry and clears its deletion marker", async (t) => {
  const id = await addReceived(card);
  assert.ok(id);
  const [original] = await loadReceived();
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("mycard");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  t.after(() => db.close());
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction("deletedCards", "readwrite");
    tx.objectStore("deletedCards").put({ key: `received:${id}`, id, kind: "received", updatedAt: timestamp });
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
  assert.deepEqual(await loadDeletedCardEntries(), [{ id, kind: "received", updatedAt: timestamp }]);

  assert.equal(await addReceived({ ...card, contact: { fn: "Ada Byron" } }), id);
  const received = await loadReceived();
  assert.equal(received.length, 1);
  assert.equal(received[0].id, id);
  assert.equal(received[0].receivedAt, original.receivedAt);
  assert.equal(received[0].data.contact.fn, "Ada Byron");
  assert.deepEqual(await loadDeletedCardEntries(), []);
});

test("deleting the last personal card commits its removal and marker together", async (t) => {
  const preferences = new Map<string, string>();
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => preferences.get(key) ?? null,
      setItem: (key: string, value: string) => preferences.set(key, value),
      removeItem: (key: string) => preferences.delete(key),
    },
  });
  t.after(() => {
    if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
  await saveMine([{ ...card, updatedAt: timestamp }]);
  storeActiveMineId(card.id);

  const put = IDBObjectStore.prototype.put;
  const failMarkerWrite = t.mock.method(IDBObjectStore.prototype, "put", function (this: IDBObjectStore, value: unknown) {
    const request = put.call(this, value);
    if (this.name === "deletedCards") {
      request.addEventListener("success", () => this.transaction.abort(), { once: true });
    }
    return request;
  });
  await assert.rejects(deleteMineCard(card.id, timestamp));
  failMarkerWrite.mock.restore();
  assert.deepEqual((await loadMine()).map(item => item.id), [card.id]);
  assert.deepEqual(await loadDeletedCardEntries(), []);
  assert.equal(loadActiveMineId(), card.id);

  await deleteMineCard(card.id, timestamp);
  assert.deepEqual(await loadMine(), []);
  assert.deepEqual(await loadDeletedCardEntries(), [{ id: card.id, kind: "mine", updatedAt: timestamp }]);
  assert.equal(loadActiveMineId(), "");
});
