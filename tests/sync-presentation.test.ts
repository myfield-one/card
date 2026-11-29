import assert from "node:assert/strict";
import test from "node:test";
import { loadCardSyncIntent, storeCardSyncIntent } from "../src/storage.ts";
import { deriveCardSyncPresentation } from "../src/sync/presentation.ts";

const initial = { configured: true, online: true, busy: false, issue: null, synchronized: false } as const;

test("sync intent uses the original marker and distinguishes legacy enable and explicit disconnect", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
    },
  });
  try {
    assert.equal(loadCardSyncIntent(), null);
    values.set("mycard.syncReconnected", "1");
    assert.equal(loadCardSyncIntent(), true);
    storeCardSyncIntent(false);
    assert.equal(loadCardSyncIntent(), false);
    assert.equal(deriveCardSyncPresentation({ ...initial, configured: loadCardSyncIntent() === true }).kind, "local");
    assert.deepEqual([...values], [["mycard.syncReconnected", "0"]]);
    storeCardSyncIntent(true);
    assert.deepEqual([...values], [["mycard.syncReconnected", "1"]]);
  } finally {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});

test("local mode keeps the hard drive icon and allows connecting only when available", () => {
  assert.deepEqual(deriveCardSyncPresentation({ ...initial, configured: false }), {
    kind: "local", icon: "local", action: "connect", actionEnabled: true, disconnectEnabled: false,
  });
  assert.equal(deriveCardSyncPresentation({ ...initial, configured: false, online: false }).actionEnabled, false);
  assert.equal(deriveCardSyncPresentation({ ...initial, configured: false, busy: true }).actionEnabled, false);
});

test("configured offline devices give an offline warning with disconnect available", () => {
  assert.deepEqual(deriveCardSyncPresentation({ ...initial, online: false, issue: "authorization" }), {
    kind: "offline", icon: "alert", action: "sync", actionEnabled: false, disconnectEnabled: true,
  });
});

test("reauthorization prompts for connection and retryable errors keep a Sync now action", () => {
  assert.deepEqual(deriveCardSyncPresentation({ ...initial, issue: "authorization", synchronized: true }), {
    kind: "reconnect", icon: "alert", action: "connect", actionEnabled: true, disconnectEnabled: true,
  });
  for (const issue of ["connection", "incomplete"] as const) {
    assert.deepEqual(deriveCardSyncPresentation({ ...initial, issue, synchronized: true }), {
      kind: "error", icon: "alert", action: "sync", actionEnabled: true, disconnectEnabled: true,
    });
  }
});

test("recovery and first sync suppress the icon without claiming success", () => {
  for (const input of [initial, { ...initial, busy: true, issue: "connection", synchronized: true }] as const) {
    assert.deepEqual(deriveCardSyncPresentation(input), {
      kind: "syncing", icon: null, action: "sync", actionEnabled: false, disconnectEnabled: true,
    });
  }
  assert.deepEqual(deriveCardSyncPresentation({ ...initial, synchronized: true }), {
    kind: "synced", icon: null, action: "sync", actionEnabled: true, disconnectEnabled: true,
  });
});
