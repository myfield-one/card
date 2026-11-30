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
  await client.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: profile });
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
  async function exportCard(menu, filename, contactName) {
    await click(menu);
    assert.equal(await evaluate('document.getElementById("card-menu-export-vcard-btn").textContent'), "Export vCard");
    await click("#card-menu-export-vcard-btn");
    const vcard = await waitFor(filename, () => readFile(join(profile, filename), "utf8").catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    }));
    assert.ok(vcard.startsWith("BEGIN:VCARD\r\n"));
    assert.ok(vcard.includes(`\r\nFN:${contactName}\r\n`));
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
    export const isCardSyncAuthorizationError = () => false;
    export const resetCardSyncRuntime = () => {};
    export const authorizeCardSync = async () => {};
    export const clearCardSyncAuthorization = async () => {
      window.syncIntentAtCleanup = localStorage.getItem("mycard.syncReconnected");
      throw new Error("Simulated authorization cleanup failure");
    };
    export const onCardSyncDisconnected = () => {};
    export async function connectCardSync() {
      window.cardSyncBootstrapped = true;
      if (new URL(location.href).searchParams.has("noSavedSync")) return null;
      let changed = false;
      window.cardSyncChecks = [];
      let finishWatch;
      return {
        async watchIndex(onReady, onUpdate) {
          window.cardSyncWatches = (window.cardSyncWatches || 0) + 1;
          window.requestCardRefresh = () => { changed = true; onUpdate(); };
          onReady();
          await new Promise((resolve, reject) => {
            finishWatch = resolve;
            window.failCardSyncWatch = () => reject(new Error("Simulated feed failure"));
          });
        },
        async syncNow(probe) {
          window.cardSyncChecks.push(probe);
          const result = { changed, status: {}, pulled: 0, pushed: 0 };
          changed = false;
          return result;
        },
        dispose() { finishWatch?.(); },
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
  assert.equal(await evaluate('document.getElementById("recipient-home-btn").textContent'), "Create my card");
  assert.equal(await evaluate('document.getElementById("recipient-received-btn").textContent'), "Received cards");
  await evaluate(`
    Object.defineProperty(navigator, "userAgent", { configurable: true, value: "Mozilla/5.0 (Linux; Android 15) Chrome/130.0.0.0" });
    Object.defineProperty(navigator, "canShare", { configurable: true, value: () => true });
    Object.defineProperty(navigator, "share", { configurable: true, value: async () => { window.sharedVCard = true; } });
  `);
  assert.equal(await evaluate('document.getElementById("recipient-download-vcard-link").textContent'), "Add to Contacts");
  assert.equal(await evaluate('document.getElementById("recipient-download-vcard-link").download'), "Ada.vcf");
  await exportCard("#recipient-more-menu-btn", "Ada.vcf", "Ada");
  assert.equal(await evaluate("Boolean(window.sharedVCard)"), false);
  await evaluate("delete navigator.userAgent; delete navigator.share; delete navigator.canShare");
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
  await evaluate('localStorage.setItem("mycard.locale", "zh-Hans")');
  await open(fragment, "#recipient-home-btn");
  assert.equal(await evaluate('document.getElementById("recipient-home-btn").textContent'), "我的名片");
  await click("#recipient-home-btn");
  await shown("[data-open-mine]");
  assert.equal(await evaluate('document.querySelector(".stack-title").textContent'), "我的名片");
  assert.equal(await evaluate('document.querySelector(".home-cards").getAttribute("aria-label")'), "我的名片");
  await evaluate('localStorage.setItem("mycard.locale", "en")');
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

  await removeAndImmediatelyGoBack("#recipient-more-menu-btn", "#recipient-back-btn");
  await open(fragment, "#recipient-home-btn");
  assert.equal(await evaluate('document.getElementById("recipient-home-btn").textContent'), "My Card");
  await click("#recipient-back-btn");
  await shown(`[data-open-received]`);
  assert.equal(await evaluate("location.hash"), "");
  await open(fragment, "#recipient-home-btn");
  await confirm("#recipient-more-menu-btn", "remove");
  await shown(".list-empty");
  assert.equal(await evaluate('document.getElementById("toast").textContent'), "Removed");
  assert.equal(await evaluate("location.hash"), "");

  await click("#received-back-btn");
  await click("[data-open-mine]");
  const shareFooterVisible = () => evaluate('document.getElementById("detail-footer").getClientRects().length > 0');
  assert.equal(await shareFooterVisible(), false);
  await exportCard("#mine-more-menu-btn", "My_card.vcf", "My card");
  const previousHistoryLength = await evaluate("history.length");
  await evaluate(`const share = document.getElementById("share-btn"); share.click(); share.click();`);
  await shown("#share-done-btn");
  assert.equal(await shareFooterVisible(), true);
  assert.equal(await has("#privacy-info-btn"), true);
  const ownShareHash = await evaluate("location.hash");
  assert.notEqual(ownShareHash, "");
  await evaluate("requestCardRefresh()");
  await waitFor("feed hint refresh", () => evaluate("location.hash === ''"));
  await shown("#mine-more-menu-btn");
  assert.equal(await evaluate("location.hash"), "");
  assert.equal(await evaluate("history.state?.mycardShare ?? false"), false);
  assert.equal(await evaluate("history.length"), previousHistoryLength + 1);
  assert.equal(await shareFooterVisible(), false);
  await click("#share-btn");
  await click("#share-done-btn");
  assert.equal(await shareFooterVisible(), false);
  assert.equal(await has("#privacy-info-btn"), false);

  const mineId = await evaluate(`import("/src/storage.ts").then(async m => (await m.loadMine())[0].id)`);
  await confirm("#mine-more-menu-btn", "remove");
  await shown("#stack-add-card-tile");
  assert.equal(await evaluate('document.getElementById("toast").textContent'), "Deleted");
  const mineState = await evaluate(`import("/src/storage.ts").then(async m => ({
    count: (await m.loadMine()).length,
    markers: (await m.loadDeletedCardEntries()).filter(entry => entry.kind === "mine").map(entry => entry.id),
    active: m.loadActiveMineId(),
  }))`);
  assert.deepEqual(mineState, { count: 0, markers: [mineId], active: "" });
  await evaluate(`history.replaceState({ mycardShare: true }, "", ${JSON.stringify(ownShareHash)})`);
  const reloaded = client.waitForEvent("Page.loadEventFired");
  await client.send("Page.reload");
  await reloaded;
  await shown("#stack-add-card-tile");
  await waitFor("startup probe", () => evaluate("window.cardSyncChecks?.length === 1"));
  assert.deepEqual(await evaluate("window.cardSyncChecks"), [true]);
  assert.equal(await evaluate("location.hash"), "");
  assert.equal(await evaluate(`import("/src/storage.ts").then(async m => (await m.loadReceived()).length)`), 0);

  await evaluate(`
    const setOriginalTimeout = window.setTimeout;
    window.setTimeout = (callback, delay, ...args) => {
      if (delay !== 30_000) return setOriginalTimeout(callback, delay, ...args);
      window.fireFeedRetry = () => callback(...args);
      return setOriginalTimeout(() => {}, delay);
    };
    window.failCardSyncWatch();
  `);
  await waitFor("feed retry scheduled", () => evaluate('typeof window.fireFeedRetry === "function"'));
  assert.equal(await evaluate("window.cardSyncWatches"), 1);
  await evaluate("window.fireFeedRetry()");
  await waitFor("feed restarted", () => evaluate("window.cardSyncWatches === 2"));

  await click("#more-menu-btn");
  await click("#menu-sync-btn");
  await click("#sync-disconnect-btn");
  await waitFor("disconnect cleanup attempted", () => evaluate('window.syncIntentAtCleanup === "0"'));
  const reloadAfterDisconnect = client.waitForEvent("Page.loadEventFired");
  await client.send("Page.reload");
  await reloadAfterDisconnect;
  await shown("#stack-add-card-tile");
  assert.equal(await evaluate('localStorage.getItem("mycard.syncReconnected")'), "0");
  assert.equal(await evaluate("Boolean(window.cardSyncBootstrapped)"), false);

  await click("#more-menu-btn");
  await shown("#more-dropdown");
  await open("invalid-share", ".error-panel");
  assert.equal(await evaluate('document.querySelector(".error-panel h1").textContent'), "Couldn’t open this card");
  assert.deepEqual(await evaluate('Array.from(document.querySelectorAll(".error-panel p"), p => p.textContent)'), [
    "Scan the QR code again or open the full link in your browser.",
  ]);
  assert.equal(await has("#more-dropdown"), false);
  assert.equal(await evaluate('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }))'), true);
  await evaluate('localStorage.removeItem("mycard.syncReconnected")');
  const freshStart = client.waitForEvent("Page.loadEventFired");
  await client.send("Page.navigate", { url: new URL("?noSavedSync=1", preview).href });
  await freshStart;
  await shown("#home-sync-tip-btn");
  await click("#home-sync-tip-btn");
  await waitFor("Connect stays available without saved authorization",
    () => evaluate('document.getElementById("sync-action-btn")?.disabled === false'));

  assert.deepEqual(errors, []);
  console.log("Card detail, IndexedDB, navigation races, and share fragment smoke passed.");
} finally {
  client?.close();
  await terminateChromeProcess(browser);
  await rm(profile, { recursive: true, force: true });
}
