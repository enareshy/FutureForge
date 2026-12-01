import { createHash } from "node:crypto";
import { PassThrough, Readable } from "node:stream";
import { HttpError } from "../../validation.js";
import { assertStorageKey } from "./provider.js";

// S3-compatible object storage provider (AWS S3, MinIO, Ceph, ...), selected with FILE_STORAGE_PROVIDER=s3.
//
// It implements the same surface as the local provider so the file and content modules do not change. Two things need
// care because S3 has no append and no rename:
//
//   * Chunked uploads. `appendBuffer(key, chunk)` stores each chunk as its own object `<key>.part.<n>`. Until the upload
//     is completed, the staged key behaves as one object made of those parts (stat, read, checksum all work on it).
//     `move(staged, final)` streams the parts into the final object with a multipart upload and removes them.
//   * Move. A copy followed by a delete.
//
// Credentials come from the standard AWS chain (environment, shared config, IAM role / IRSA), or the MinIO-style
// variables the SDK understands. Nothing secret is configured in this file.

const PART_SUFFIX = ".part.";
const partKey = (key, n) => `${key}${PART_SUFFIX}${String(n).padStart(6, "0")}`;

let sdkPromise = null;
async function loadSdk() {
  if (!sdkPromise) {
    sdkPromise = Promise.all([import("@aws-sdk/client-s3"), import("@aws-sdk/lib-storage")]).then(([s3, lib]) => ({ ...s3, Upload: lib.Upload }));
  }
  return sdkPromise;
}

const isMissing = (error) =>
  error?.name === "NoSuchKey" || error?.name === "NotFound" || error?.$metadata?.httpStatusCode === 404 || error?.Code === "NoSuchKey";

export class S3StorageProvider {
  constructor({ bucket, prefix = "", region, endpoint, forcePathStyle = false, serverSideEncryption = "", kmsKeyId = "", client = null, sdk = null } = {}) {
    if (!bucket) throw new Error("S3StorageProvider requires a bucket");
    this.kind = "s3";
    this.bucket = bucket;
    this.prefix = String(prefix || "").replace(/^\/+|\/+$/g, "");
    this.settings = { region, endpoint, forcePathStyle, serverSideEncryption, kmsKeyId };
    this._client = client;
    this._sdk = sdk;
  }

  // ── plumbing ────────────────────────────────────────────────────────────────

  async sdk() {
    if (!this._sdk) this._sdk = await loadSdk();
    return this._sdk;
  }

  async client() {
    if (!this._client) {
      const { S3Client } = await this.sdk();
      const { region, endpoint, forcePathStyle } = this.settings;
      this._client = new S3Client({ ...(region ? { region } : {}), ...(endpoint ? { endpoint } : {}), forcePathStyle: Boolean(forcePathStyle) });
    }
    return this._client;
  }

  fullKey(key) {
    const safe = assertStorageKey(key);
    return this.prefix ? `${this.prefix}/${safe}` : safe;
  }

  stripPrefix(fullKey) {
    return this.prefix && fullKey.startsWith(`${this.prefix}/`) ? fullKey.slice(this.prefix.length + 1) : fullKey;
  }

  encryption() {
    const { serverSideEncryption, kmsKeyId } = this.settings;
    if (!serverSideEncryption) return {};
    return { ServerSideEncryption: serverSideEncryption, ...(kmsKeyId ? { SSEKMSKeyId: kmsKeyId } : {}) };
  }

  async send(name, input) {
    const sdk = await this.sdk();
    const client = await this.client();
    const Command = sdk[name];
    return client.send(new Command({ Bucket: this.bucket, ...input }));
  }

  async list(fullPrefix) {
    const out = [];
    let token;
    do {
      const page = await this.send("ListObjectsV2Command", { Prefix: fullPrefix, ...(token ? { ContinuationToken: token } : {}) });
      for (const item of page.Contents || []) out.push({ key: item.Key, size: Number(item.Size || 0), modifiedAt: item.LastModified });
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return out;
  }

  async head(fullKey) {
    try {
      return await this.send("HeadObjectCommand", { Key: fullKey });
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  // What a key currently is: one object, a set of chunk parts (an upload in progress), or nothing.
  async locate(key) {
    const full = this.fullKey(key);
    const head = await this.head(full);
    if (head) return { kind: "object", size: Number(head.ContentLength || 0), modifiedAt: head.LastModified, fullKey: full };
    const parts = (await this.list(`${full}${PART_SUFFIX}`)).sort((a, b) => (a.key < b.key ? -1 : 1));
    if (!parts.length) return null;
    const latest = parts.reduce((m, p) => (p.modifiedAt && (!m || p.modifiedAt > m) ? p.modifiedAt : m), null);
    return { kind: "parts", parts, size: parts.reduce((n, p) => n + p.size, 0), modifiedAt: latest, fullKey: full };
  }

  // ── writes ──────────────────────────────────────────────────────────────────

  async putBuffer(key, buffer) {
    await this.send("PutObjectCommand", { Key: this.fullKey(key), Body: buffer, ContentLength: buffer.length, ...this.encryption() });
    return { key, size: buffer.length, checksum: createHash("sha256").update(buffer).digest("hex"), provider: this.kind, bucket: this.bucket };
  }

  async putStream(key, readable) {
    const { Upload } = await this.sdk();
    const client = await this.client();
    const hash = createHash("sha256");
    let size = 0;
    const body = new PassThrough();
    const upload = new Upload({
      client,
      params: { Bucket: this.bucket, Key: this.fullKey(key), Body: body, ...this.encryption() },
      queueSize: 3,
      partSize: 8 * 1024 * 1024,
    });
    const done = upload.done();
    try {
      for await (const chunk of readable) {
        size += chunk.length;
        hash.update(chunk);
        if (!body.write(chunk)) await new Promise((resolve) => body.once("drain", resolve));
      }
      body.end();
      await done;
    } catch (error) {
      body.destroy();
      await done.catch(() => {});
      throw error;
    }
    return { key, size, checksum: hash.digest("hex"), provider: this.kind, bucket: this.bucket };
  }

  async appendBuffer(key, buffer) {
    const full = this.fullKey(key);
    const existing = (await this.list(`${full}${PART_SUFFIX}`)).sort((a, b) => (a.key < b.key ? -1 : 1));
    const next = existing.length ? Number(existing[existing.length - 1].key.slice(existing[existing.length - 1].key.lastIndexOf(".") + 1)) + 1 : 1;
    await this.send("PutObjectCommand", { Key: partKey(full, next), Body: buffer, ContentLength: buffer.length, ...this.encryption() });
    const size = existing.reduce((n, p) => n + p.size, 0) + buffer.length;
    // The checksum of the whole is computed when the upload completes (checksum()), not on every chunk.
    return { key, size, checksum: "" };
  }

  async copy(fromKey, toKey) {
    const from = await this.locate(fromKey);
    if (!from) throw new HttpError(404, "Stored object not found");
    if (from.kind === "parts") {
      await this.putStream(toKey, await this.getStreamAsync(fromKey));
    } else {
      await this.send("CopyObjectCommand", { Key: this.fullKey(toKey), CopySource: encodeURI(`${this.bucket}/${from.fullKey}`), ...this.encryption() });
    }
    return this.stat(toKey);
  }

  async move(fromKey, toKey) {
    const from = await this.locate(fromKey);
    if (!from) throw new HttpError(404, "Staged object not found");
    await this.copy(fromKey, toKey);
    await this.delete(fromKey);
    return this.stat(toKey);
  }

  async delete(key) {
    const full = this.fullKey(key);
    await this.send("DeleteObjectCommand", { Key: full });
    const parts = await this.list(`${full}${PART_SUFFIX}`);
    await this.deleteMany(parts.map((p) => p.key));
    return { key, deleted: true };
  }

  async deleteMany(fullKeys) {
    for (let i = 0; i < fullKeys.length; i += 1000) {
      const batch = fullKeys.slice(i, i + 1000);
      await this.send("DeleteObjectsCommand", { Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true } });
    }
  }

  // The key itself, its chunk parts and everything below it (the local provider removes the file or directory).
  async deletePrefix(prefix) {
    const safe = assertStorageKey(prefix).replace(/\/+$/, "");
    const full = this.prefix ? `${this.prefix}/${safe}` : safe;
    const found = (await this.list(full)).filter((o) => o.key === full || o.key.startsWith(`${full}/`) || o.key.startsWith(`${full}${PART_SUFFIX}`));
    await this.deleteMany(found.map((o) => o.key));
    return { prefix: safe, deleted: true };
  }

  // ── reads ───────────────────────────────────────────────────────────────────

  async stat(key) {
    const found = await this.locate(key);
    if (!found) return null;
    return { key, size: found.size, modifiedAt: found.modifiedAt ? new Date(found.modifiedAt).toISOString() : null, provider: this.kind, bucket: this.bucket };
  }

  async exists(key) {
    return Boolean(await this.locate(key));
  }

  async objectStream(fullKey, start, end) {
    const range = start !== undefined || end !== undefined ? { Range: `bytes=${start ?? 0}-${end ?? ""}` } : {};
    try {
      const response = await this.send("GetObjectCommand", { Key: fullKey, ...range });
      return response.Body;
    } catch (error) {
      if (isMissing(error)) throw new HttpError(404, "Stored object not found");
      throw error;
    }
  }

  // Resolves once the object is known to exist, so a missing object is a 404 before any byte is sent.
  async getStreamAsync(key, range = {}) {
    const found = await this.locate(key);
    if (!found) throw new HttpError(404, "Stored object not found");
    const start = range.start;
    const end = range.end;
    if (found.kind === "object") return this.objectStream(found.fullKey, start, end);
    const self = this;
    return Readable.from(
      (async function* () {
        let offset = 0;
        for (const part of found.parts) {
          const partStart = offset;
          const partEnd = offset + part.size - 1;
          offset += part.size;
          if (end !== undefined && partStart > end) break;
          if (start !== undefined && partEnd < start) continue;
          const from = Math.max(0, (start ?? 0) - partStart);
          const to = Math.min(part.size - 1, (end ?? partEnd) - partStart);
          const body = await self.objectStream(part.key, from === 0 && to === part.size - 1 ? undefined : from, from === 0 && to === part.size - 1 ? undefined : to);
          for await (const chunk of body) yield chunk;
        }
      })()
    );
  }

  // Synchronous form for callers that pipe straight into a response. Prefer getStreamAsync where a 404 matters.
  getStream(key, range = {}) {
    const out = new PassThrough();
    out.on("error", () => {});
    this.getStreamAsync(key, range)
      .then((body) => {
        body.on("error", (error) => out.destroy(error));
        body.pipe(out);
      })
      .catch((error) => out.destroy(error));
    return out;
  }

  async readBuffer(key, { maxBytes = 0 } = {}) {
    const stream = await this.getStreamAsync(key, maxBytes ? { start: 0, end: maxBytes - 1 } : {});
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    return Buffer.concat(chunks);
  }

  async checksum(key) {
    const hash = createHash("sha256");
    let size = 0;
    for await (const chunk of await this.getStreamAsync(key)) {
      size += chunk.length;
      hash.update(chunk);
    }
    return { checksum: hash.digest("hex"), size };
  }

  info() {
    return { provider: this.kind, bucket: this.bucket, prefix: this.prefix, endpoint: this.settings.endpoint || "" };
  }
}
