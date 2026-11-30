import { ClientError, type FeedHint, type RemoteBucket } from "@myfield/sdk";
import { decryptEnvelope, encryptEnvelopeFields, type BucketCryptoKey } from "./bucket-crypto.ts";

export type PullResult<T> = { found: false } | { found: true; versionId: string; payload: T };
export type PushResult = { ok: true; versionId: string } | { ok: false; conflict: true; remoteVersionId: string | null };

const enc = new TextEncoder();
const dec = new TextDecoder();

export class BucketSyncClient {
  private readonly lifetime = new AbortController();

  private readonly remote: RemoteBucket;
  private readonly key: BucketCryptoKey;

  constructor(remote: RemoteBucket, key: BucketCryptoKey) {
    this.remote = remote;
    this.key = key;
  }

  async pullCurrent<T>(objectId: string, parse: (value: unknown) => T | null): Promise<PullResult<T>> {
    const options = { signal: this.lifetime.signal };
    const head = await this.remote.getCurrent(objectId, options);
    if (!head) return { found: false };
    let versionId = head.versionId;
    let response: Response;
    try {
      response = await this.remote.getPayload(objectId, versionId, options);
    } catch (error) {
      if (!(error instanceof ClientError) || error.status !== 404) throw error;
      const latest = await this.remote.getCurrent(objectId, options);
      if (!latest || latest.versionId === versionId) throw error;
      versionId = latest.versionId;
      response = await this.remote.getPayload(objectId, versionId, options);
    }
    const payload = parse(JSON.parse(dec.decode(await decryptEnvelope(
      this.key, objectId, versionId, new Uint8Array(await response.arrayBuffer()),
    ))));
    if (payload == null) throw new Error("Invalid Card sync payload");
    return { found: true, versionId, payload };
  }

  async push<T>(
    objectId: string,
    payload: T,
    options: { expectedHeadVersionId: string | null; parentVersionIds: string[] },
  ): Promise<PushResult> {
    const versionId = crypto.randomUUID();
    const { expectedHeadVersionId, parentVersionIds } = options;
    const kind = parentVersionIds.length === 0 ? "create" : "update";
    const fields = await encryptEnvelopeFields(this.key, objectId, versionId, enc.encode(JSON.stringify(payload)));
    const bytes = enc.encode(JSON.stringify({ objectId, versionId, kind, parentVersionIds, ...fields }));
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const payloadHash = `sha256:${btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
    const result = await this.remote.commit({
      meta: { objectId, versionId, parentVersionIds, payloadHash, kind, timestamp: Date.now() },
      payload: bytes,
      expectedHeadVersionId,
    }, { signal: this.lifetime.signal });
    return result.ok ? { ok: true, versionId } : { ok: false, conflict: true, remoteVersionId: null };
  }

  async getHeadVersion(objectId: string): Promise<string | null> {
    const head = await this.remote.getCurrent(objectId, { signal: this.lifetime.signal });
    return head?.versionId ?? null;
  }

  watchFeed(): Promise<AsyncGenerator<FeedHint>> {
    return this.remote.watchFeed({ signal: this.lifetime.signal });
  }

  dispose(): void {
    this.lifetime.abort();
  }
}
