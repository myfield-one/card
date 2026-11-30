import { ClientError, type BucketGrant, type InstanceKey } from "@myfield/sdk";

const database = "mf-auth-v1";
const store = "instance";

async function readLegacyRecord<T>(read: (get: <V>(key: string) => Promise<V | undefined>) => Promise<T | null>): Promise<T | null> {
  const opened = await new Promise<IDBDatabase | null>((resolve, reject) => {
    const request = indexedDB.open(database);
    let missing = false;
    request.onupgradeneeded = () => {
      missing = true;
      request.transaction?.abort();
    };
    request.onerror = () => missing ? resolve(null) : reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
  if (!opened) return null;
  const db = opened;

  function get<T>(key: string): Promise<T | undefined> {
    return new Promise((resolve, reject) => {
      const request = db.transaction(store, "readonly").objectStore(store).get(key);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
  }

  try {
    if (!db.objectStoreNames.contains(store)) return null;
    return await read(get);
  } finally {
    db.close();
  }
}

export function readLegacyInstanceKey(appId: string): Promise<InstanceKey | null> {
  return readLegacyRecord<InstanceKey>(async get => {
    const prefix = `instance:${encodeURIComponent(appId)}:`;
    const active = await get<{ v: number; instanceId: string }>(`${prefix}active-instance:current`);
    if (active?.v !== 1 || typeof active.instanceId !== "string") return null;
    const key = await get<InstanceKey & { v: number }>(`${prefix}instance-key:${encodeURIComponent(active.instanceId)}`);
    if (key?.v !== 1 || key.instanceId !== active.instanceId) return null;
    const { instanceId, signingPublicJwk, signingPrivateKey, wrappingPublicJwk, wrappingPrivateKey, createdAt } = key;
    return { instanceId, signingPublicJwk, signingPrivateKey, wrappingPublicJwk, wrappingPrivateKey, createdAt };
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isP256PublicKey(value: unknown): boolean {
  return isRecord(value) && value.kty === "EC" && value.crv === "P-256"
    && typeof value.x === "string" && typeof value.y === "string";
}

function isBucketGrant(value: unknown): value is BucketGrant {
  if (!isRecord(value) || value.v !== 1) return false;
  const { envelope, capabilities } = value;
  return ["mfid", "instanceId", "resourceId", "grantRecordId", "issuedAt", "keyId"]
    .every(field => typeof value[field] === "string")
    && Array.isArray(capabilities) && capabilities.every(capability => capability === "read" || capability === "write")
    && isRecord(envelope) && envelope.kind === "bucket-key" && envelope.wrapAlg === "ECDH-HKDF-SHA-256/AES-GCM-256"
    && ["bucketId", "keyId", "targetInstanceId", "salt", "iv", "aad", "ciphertext"]
      .every(field => typeof envelope[field] === "string")
    && isP256PublicKey(envelope.targetWrappingPublicJwk) && isP256PublicKey(envelope.ephemeralPublicJwk);
}

export function readLegacyBucketGrant(appId: string, instanceId: string): Promise<BucketGrant | null> {
  const resourceId = `urn:myfield:bucket:${appId}`;
  const prefix = `instance:${encodeURIComponent(appId)}:`;
  const key = `${prefix}context:${encodeURIComponent(resourceId)}:${encodeURIComponent(instanceId)}`;
  return readLegacyRecord(async get => {
    const active = await get<{ v: number; instanceId: string }>(`${prefix}active-instance:current`);
    if (active?.v !== 1 || active.instanceId !== instanceId) return null;
    const context = await get(key);
    if (!isRecord(context) || context.v !== 1 || context.instanceId !== instanceId || context.resourceId !== resourceId) return null;
    const grant = context.bucketAccessGrant;
    if (grant == null) return null;
    if (!isBucketGrant(grant) || grant.mfid !== context.mfid) {
      throw new ClientError("NOT_AUTHORIZED", "Invalid legacy Card bucket grant");
    }
    return grant;
  });
}

type IdentityTarget = {
  getKey(): Promise<InstanceKey | null>;
  importKey(key: InstanceKey): Promise<void>;
};

export async function importLegacyIdentity(
  instance: IdentityTarget,
  readLegacy: () => Promise<InstanceKey | null>,
): Promise<void> {
  if (await instance.getKey()) return;
  const legacy = await readLegacy();
  if (!legacy) return;
  try {
    await instance.importKey(legacy);
  } catch (error) {
    if (error instanceof ClientError && error.code === "KEY_EXISTS") return;
    if (!(error instanceof ClientError) || error.code !== "INVALID_INSTANCE_KEY") throw error;
    console.warn("[sync] Legacy Card key could not be imported");
  }
}

type GrantTarget = {
  importKey(key: InstanceKey, options: { bucketGrant: BucketGrant; apiUrl: string }): Promise<void>;
};

export async function importLegacyGrant(
  instance: GrantTarget,
  key: InstanceKey,
  bucketGrant: BucketGrant,
  apiUrl: string,
  syncWanted: () => boolean,
): Promise<boolean> {
  if (!syncWanted()) return false;
  try {
    await instance.importKey(key, { bucketGrant, apiUrl });
  } catch (error) {
    if (error instanceof ClientError && (error.code === "KEY_EXISTS" || error.code === "INVALID_INPUT")) return false;
    throw error;
  }
  return true;
}

// After an explicit disconnect, a grant can survive an interrupted disconnect or a racing import in another tab.
export async function clearAuthorizationAfterDisconnect(
  instance: { disconnect(): Promise<void> },
  intent: boolean | null,
): Promise<void> {
  if (intent === false) await instance.disconnect();
}

export function retriesCardFeed(error: unknown): boolean {
  return !(error instanceof ClientError && (error.code === "NOT_AUTHORIZED" || error.code === "APP_POLICY_DENIED"));
}

export async function needsSyncReconnect(
  reconnected: boolean,
  dismissed: boolean,
  readLegacy: () => Promise<unknown>,
): Promise<boolean> {
  if (reconnected || dismissed) return false;
  try {
    return Boolean(await readLegacy());
  } catch {
    return false;
  }
}
