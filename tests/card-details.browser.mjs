import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const [workspaceArg, previewArg] = process.argv.slice(2);
assert.ok(workspaceArg && previewArg, "Usage: node tests/card-details.browser.mjs <MyField workspace> <Card dev URL>");
const workspace = resolve(workspaceArg);
const preview = new URL(previewArg);
const { CdpClient } = await import(join(workspace, "scripts/lib/cdp-client.mjs"));
const { resolveChromeBinary, terminateChromeProcess } = await import(join(workspace, "scripts/lib/chrome-for-testing.mjs"));
const chrome = resolveChromeBinary({ startDir: workspace });
assert.ok(chrome.path, chrome.installHint);

async function waitFor(label, check) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = await check();
    if (value) return value;
    await delay(75);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

const profile = await mkdtemp(join(tmpdir(), "card-details-chrome-"));
const browser = spawn(chrome.path, [
  "--headless=new", "--no-first-run", "--disable-background-networking", "--disable-gpu",
  "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank",
], { stdio: "ignore" });
let client;

try {
  const port = await waitFor("DevTools port", async () =>
    readFile(join(profile, "DevToolsActivePort"), "utf8").then(text => text.split("\n")[0], () => null));
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  client = await CdpClient.connect(targets.find(target => target.type === "page").webSocketDebuggerUrl, { sendTimeoutMs: 7000 });
  await client.send("Runtime.enable");
  await client.send("Page.enable");
  const errors = [];
  client.on("Runtime.exceptionThrown", event => errors.push(event.exceptionDetails.exception?.description ?? event.exceptionDetails.text));

  async function evaluate(expression) {
    const result = await client.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    assert.equal(result.exceptionDetails, undefined, result.exceptionDetails?.exception?.description);
    return result.result.value;
  }
  const has = selector => evaluate(`!!document.querySelector(${JSON.stringify(selector)})`);
  const shown = selector => waitFor(selector, () => has(selector));
  async function click(selector) {
    await shown(selector);
    await evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  }
  async function open(fragment, selector) {
    const url = new URL(preview);
    url.hash = fragment;
    await client.send("Page.navigate", { url: url.href });
    await shown(selector);
  }
  async function confirm(menu, value) {
    await click(menu);
    await click("[data-card-remove]");
    await click(`.card-removal-dialog[open] button[value="${value}"]`);
    await waitFor("confirmation closes", async () => !await has(".card-removal-dialog"));
  }
  async function removeAndImmediatelyGoBack(menu, back) {
    await click(menu);
    await click("[data-card-remove]");
    await evaluate(`
      document.querySelector(".card-removal-dialog").addEventListener("close", () => queueMicrotask(() => {
        document.querySelector(${JSON.stringify(back)}).click();
        window.returnedToStaleSnapshot = !!document.getElementById("layout-toggle-btn");
      }), { once: true });
    `);
    await click('.card-removal-dialog[open] button[value="remove"]');
    await shown(".list-empty");
    assert.equal(await evaluate("window.returnedToStaleSnapshot"), false);
  }

  const syncStub = Buffer.from(`
    export const handleCardSyncAuthCallback = async () => null;
    export const needsCardSyncReconnect = async () => false;
    export const authorizeCardSync = async () => {};
    export const clearCardSyncAuthorization = async () => {};
    export const onCardSyncDisconnected = () => {};
    export async function connectCardSync() {
      let changed = false;
      return {
        startRemoteHints(onHint) {
          window.requestCardRefresh = () => { changed = true; onHint(); };
        },
        async syncNow() {
          const result = { changed, status: {} };
          changed = false;
          return result;
        },
        dispose() {},
      };
    }
  `).toString("base64");
  await client.send("Fetch.enable", { patterns: [{ urlPattern: "*/src/sync/cloud.ts*", requestStage: "Request" }] });
  client.on("Fetch.requestPaused", ({ requestId }) => {
    void client.send("Fetch.fulfillRequest", {
      requestId, responseCode: 200, responseHeaders: [{ name: "Content-Type", value: "text/javascript" }], body: syncStub,
    });
  });
  await client.send("Page.addScriptToEvaluateOnNewDocument", { source: `
    localStorage.setItem("mycard.locale", "en");
    localStorage.setItem("mycard.onboardingSeen", "1");
  ` });

  const card = { v: 2, id: "10000000-0000-4000-8000-000000000021", contact: { fn: "Ada" } };
  await open("", "#stack-add-card-tile");
  const fragment = await evaluate(`import("/src/crypto.ts").then(m => m.encodeCardFragment(${JSON.stringify(card)}))`);
  await open(fragment, "#recipient-home-btn");
  await click("#recipient-home-btn");
  await click("#editor-back-btn");
  await shown("#recipient-home-btn");
  assert.equal(await evaluate("location.hash.slice(1)"), fragment);
  await click("#recipient-home-btn");
  await shown("#name-input");
  await evaluate(`document.querySelector("#name-input").value = "My card";
    document.querySelector("#card-form").requestSubmit();`);
  await shown("[data-open-mine]");
  assert.equal(await evaluate("location.hash"), "");
  const ownFragment = await evaluate(`Promise.all([import("/src/storage.ts"), import("/src/crypto.ts")])
    .then(async ([storage, crypto]) => crypto.encodeCardFragment((await storage.loadMine())[0]))`);

  const entryId = await evaluate(`import("/src/storage.ts").then(async m => {
    const [first] = await m.loadReceived();
    const data = { ...first.data, contact: { fn: "Ada Updated" } };
    const ids = await Promise.all([m.addReceived(data), m.addReceived(data)]);
    const [updated, ...duplicates] = await m.loadReceived();
    if (ids.some(id => id !== first.id) || updated.id !== first.id
      || updated.data.contact.fn !== "Ada Updated" || updated.receivedAt !== first.receivedAt || duplicates.length) {
      throw new Error("Receiving a newer version must preserve the entry ID and update the same card");
    }
    return first.id;
  })`);

  await evaluate(`Object.defineProperty(navigator, "userAgent", { configurable: true, value: "MicroMessenger" });
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      async writeText(url) { window.copiedCardUrl = url; }
    } });`);
  await click("#received-entry-btn");
  await click(`[data-open-received="${entryId}"]`);
  await click("#copy-link-btn");
  const copiedCard = await evaluate(`import("/src/crypto.ts").then(m => m.decodeCardFragment(new URL(copiedCardUrl).hash.slice(1)))`);
  assert.equal(copiedCard.id, card.id);
  assert.equal(copiedCard.contact.fn, "Ada Updated");

  await evaluate(`window.oldRecipient = document.querySelector("#recipient-back-btn"); requestCardRefresh()`);
  await waitFor("saved detail refresh", () => evaluate("!oldRecipient.isConnected"));
  await evaluate(`window.scrollCalls = [];
    const originalScroll = window.scrollTo;
    window.scrollTo = (...args) => { scrollCalls.push(args); originalScroll(...args); };
    const open = indexedDB.open("mycard");
    open.onsuccess = () => {
      const db = open.result;
      const lock = db.transaction("received", "readwrite");
      const store = lock.objectStore("received");
      window.releaseReceived = () => { window.releaseReceived = null; };
      const keepAlive = () => {
        if (window.releaseReceived) store.get("lock").onsuccess = keepAlive;
      };
      keepAlive();
      lock.oncomplete = () => db.close();
    };`);
  await waitFor("received store lock", () => evaluate("!!window.releaseReceived"));
  await click("#recipient-back-btn");
  await open(ownFragment, "#mine-more-menu-btn");
  await evaluate(`window.scrollCalls = []; window.releaseReceived();
    import("/src/storage.ts").then(m => m.loadReceived());`);
  assert.deepEqual(await evaluate("window.scrollCalls"), []);

  await click("#detail-back-btn");
  await click("#received-entry-btn");
  await click(`[data-open-received="${entryId}"]`);
  await removeAndImmediatelyGoBack("#recipient-more-menu-btn", "#recipient-back-btn");
  const nextPhotoId = await evaluate(`import("/src/storage.ts").then(m =>
    m.addReceivedPhoto(document.createElement("canvas").toDataURL()))`);
  await click("#received-back-btn");
  await click("#received-entry-btn");
  await click(`[data-open-received="${nextPhotoId}"]`);
  await removeAndImmediatelyGoBack("#photo-more-menu-btn", "#photo-back-btn");
  await open(fragment, "#recipient-home-btn");
  await click("#recipient-back-btn");
  await shown(`[data-open-received]`);
  assert.equal(await evaluate("location.hash"), "");
  await open(fragment, "#recipient-home-btn");
  await confirm("#recipient-more-menu-btn", "remove");
  await shown(".list-empty");
  assert.equal(await evaluate("location.hash"), "");

  await click("#received-back-btn");
  await click("[data-open-mine]");
  await click("#share-btn");
  await shown("#share-done-btn");
  assert.notEqual(await evaluate("location.hash"), "");
  await evaluate("requestCardRefresh()");
  await shown("#mine-more-menu-btn");
  assert.equal(await evaluate("location.hash"), "");
  assert.equal(await evaluate("history.state?.mycardShare ?? false"), false);

  const mineId = await evaluate(`import("/src/storage.ts").then(async m => (await m.loadMine())[0].id)`);
  await evaluate(`
    const deleteRecord = IDBObjectStore.prototype.delete;
    IDBObjectStore.prototype.delete = function (id) {
      const request = deleteRecord.call(this, id);
      if (this.name === "mine") {
        IDBObjectStore.prototype.delete = deleteRecord;
        request.addEventListener("success", () => this.transaction.abort(), { once: true });
      }
      return request;
    };
  `);
  await confirm("#mine-more-menu-btn", "remove");
  await waitFor("personal card storage failure", () => evaluate('document.querySelector("#toast").textContent === "Could not delete your card."'));
  await shown("#mine-more-menu-btn");
  await confirm("#mine-more-menu-btn", "remove");
  await shown("#stack-add-card-tile");
  const mineState = await evaluate(`import("/src/storage.ts").then(async m => ({
    count: (await m.loadMine()).length,
    markers: (await m.loadDeletedCardEntries()).filter(entry => entry.kind === "mine").map(entry => entry.id),
    active: m.loadActiveMineId(),
  }))`);
  assert.deepEqual(mineState, { count: 0, markers: [mineId], active: "" });
  assert.deepEqual(errors, []);
  console.log("Card detail, IndexedDB, navigation races, and share fragment smoke passed.");
} finally {
  client?.close();
  await terminateChromeProcess(browser);
  await rm(profile, { recursive: true, force: true });
}
