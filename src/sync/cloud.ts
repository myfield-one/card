import { ClientError, createInstance, type Instance } from "@myfield/sdk";
import { BucketSyncClient } from "./bucket-sync-client";
import { createCardSyncController } from "./card-sync-controller";
import { importLegacyIdentity, needsSyncReconnect, readLegacyBucketGrant, readLegacyInstanceKey } from "./instance-auth";

const appId = "card.myfield.one";
const options = { autoSync: false };
const env = import.meta.env as Record<string, unknown>;
const webBase = typeof env.VITE_WEB_BASE === "string" ? env.VITE_WEB_BASE.trim() : "";
const authUrl = typeof env.VITE_MYFIELD_AUTH_URL === "string" && env.VITE_MYFIELD_AUTH_URL.trim()
  ? env.VITE_MYFIELD_AUTH_URL.trim()
  : new URL("/auth/", webBase || "https://myfield.one").href;
const legacyApiUrl = (typeof env.VITE_API_BASE === "string" ? env.VITE_API_BASE.trim() : "")
  || "https://api.myfield.one";

type SyncRuntime = { instance: Instance; preparingIdentity?: Promise<void> };
let runtime: SyncRuntime | undefined;
let disconnectedHandler: ((error?: ClientError) => void) | undefined;
let unsubscribe: (() => void) | undefined;

function getRuntime(): SyncRuntime {
  if (!runtime) {
    const instance = createInstance({ appId, authUrl });
    runtime = { instance };
    unsubscribe = instance.on("state", (state, error) => {
      if (state === "disconnected") disconnectedHandler?.(error);
    });
  }
  return runtime;
}

function prepareIdentity(current: SyncRuntime): Promise<void> {
  current.preparingIdentity ??= importLegacyIdentity(current.instance, () => readLegacyInstanceKey(appId)).catch((error) => {
    current.preparingIdentity = undefined;
    throw error;
  });
  return current.preparingIdentity;
}

export async function handleCardSyncAuthCallback(): Promise<"none" | "approved" | "handled"> {
  const { searchParams } = new URL(location.href);
  if (!searchParams.has("mf_request_id") || !searchParams.has("state") ||
    (!searchParams.has("mf_result") && !searchParams.has("error"))) return "none";
  try {
    const current = getRuntime();
    await prepareIdentity(current);
    if (current !== runtime) return "handled";
    return await current.instance.resume(options) === "connected" && current === runtime ? "approved" : "handled";
  } catch (error) {
    console.warn("[sync] Card authorization could not be resumed", error);
    return "handled";
  }
}

export async function authorizeCardSync(): Promise<void> {
  const current = getRuntime();
  await prepareIdentity(current);
  if (current === runtime) await current.instance.connect(options);
}

export async function connectCardSync() {
  const current = getRuntime();
  let state = await current.instance.resume(options);
  if (current !== runtime) return null;
  if (state === "disconnected") {
    const legacyKey = await readLegacyInstanceKey(appId);
    if (!legacyKey) return null;
    const bucketGrant = await readLegacyBucketGrant(appId, legacyKey.instanceId);
    if (!bucketGrant || current !== runtime) return null;
    try {
      await current.instance.importKey(legacyKey, { bucketGrant, apiUrl: legacyApiUrl });
    } catch (error) {
      if (error instanceof ClientError && (error.code === "KEY_EXISTS" || error.code === "INVALID_INPUT")) return null;
      throw error;
    }
    if (current !== runtime) return null;
    state = await current.instance.resume(options);
  }
  if (current !== runtime || state !== "connected") return null;
  const remote = current.instance.remote.getBucket();
  const { bucketId, keyId, cryptoKey: bucketKey } = await remote.getBucketKey();
  return createCardSyncController(new BucketSyncClient(remote, { bucketId, keyId, bucketKey }));
}

export function onCardSyncDisconnected(handler: (error?: ClientError) => void): void {
  disconnectedHandler = handler;
}

export function resetCardSyncRuntime(): void {
  unsubscribe?.();
  unsubscribe = undefined;
  runtime = undefined;
}

export function isCardSyncAuthorizationError(error: unknown): boolean {
  return error instanceof ClientError && error.code === "NOT_AUTHORIZED";
}

export async function clearCardSyncAuthorization(): Promise<void> {
  const current = getRuntime();
  resetCardSyncRuntime();
  await current.instance.disconnect();
}

export function needsCardSyncReconnect(reconnected: boolean, dismissed = false): Promise<boolean> {
  return needsSyncReconnect(reconnected, dismissed, async () => {
    const legacy = await readLegacyInstanceKey(appId);
    return legacy ? readLegacyBucketGrant(appId, legacy.instanceId) : null;
  });
}
