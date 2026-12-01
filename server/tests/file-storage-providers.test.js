import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import * as sdk from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { LocalStorageProvider, MemoryStorageProvider } from "../services/file-storage/provider.js";
import { S3StorageProvider } from "../services/file-storage/s3-provider.js";
import { storageConfig } from "../services/file-storage/config.js";

// A small in-memory S3: just enough of the API the provider uses, with paged listings so continuation is exercised.
function fakeS3({ pageSize = 2 } = {}) {
  const objects = new Map();
  const calls = [];
  const toBuffer = async (body) => {
    if (Buffer.isBuffer(body)) return body;
    if (typeof body === "string") return Buffer.from(body);
    const chunks = [];
    for await (const chunk of body) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks);
  };
  const notFound = (name = "NoSuchKey") => Object.assign(new Error(name), { name, $metadata: { httpStatusCode: 404 } });
  return {
    objects,
    calls,
    // What the SDK upload helper reads from a client; a real client has all of it.
    config: {
      endpoint: async () => ({ protocol: "https:", hostname: "s3.example.com", port: "", path: "/" }),
      forcePathStyle: true,
      requestChecksumCalculation: async () => "WHEN_REQUIRED",
    },
    async send(command) {
      const name = command.constructor.name;
      const input = command.input;
      calls.push({ name, input });
      switch (name) {
        case "PutObjectCommand":
          objects.set(input.Key, { body: await toBuffer(input.Body), modified: new Date(), sse: input.ServerSideEncryption });
          return { ETag: "etag" };
        case "GetObjectCommand": {
          const found = objects.get(input.Key);
          if (!found) throw notFound();
          let body = found.body;
          const match = /^bytes=(\d+)-(\d*)$/.exec(input.Range || "");
          if (match) body = body.subarray(Number(match[1]), match[2] === "" ? undefined : Number(match[2]) + 1);
          return { Body: Readable.from([body]) };
        }
        case "HeadObjectCommand": {
          const found = objects.get(input.Key);
          if (!found) throw notFound("NotFound");
          return { ContentLength: found.body.length, LastModified: found.modified };
        }
        case "DeleteObjectCommand":
          objects.delete(input.Key);
          return {};
        case "DeleteObjectsCommand":
          for (const { Key } of input.Delete.Objects) objects.delete(Key);
          return {};
        case "CopyObjectCommand": {
          const source = decodeURI(input.CopySource).split("/").slice(1).join("/");
          const found = objects.get(source);
          if (!found) throw notFound();
          objects.set(input.Key, { ...found, modified: new Date(), sse: input.ServerSideEncryption });
          return {};
        }
        case "ListObjectsV2Command": {
          const keys = [...objects.keys()].filter((k) => k.startsWith(input.Prefix || "")).sort();
          const from = input.ContinuationToken ? Number(input.ContinuationToken) : 0;
          const page = keys.slice(from, from + pageSize);
          const more = from + pageSize < keys.length;
          return {
            Contents: page.map((Key) => ({ Key, Size: objects.get(Key).body.length, LastModified: objects.get(Key).modified })),
            IsTruncated: more,
            NextContinuationToken: more ? String(from + pageSize) : undefined,
          };
        }
        default:
          throw new Error(`fake S3 does not implement ${name}`);
      }
    },
  };
}

const makers = {
  local: () => ({ provider: new LocalStorageProvider({ root: fs.mkdtempSync(path.join(os.tmpdir(), "fs-local-")) }) }),
  memory: () => ({ provider: new MemoryStorageProvider() }),
  s3: () => {
    const client = fakeS3();
    return { provider: new S3StorageProvider({ bucket: "b", prefix: "cell-1", client, sdk: { ...sdk, Upload } }), client };
  },
};

const readAll = async (provider, key, range) => {
  const stream = provider.getStreamAsync ? await provider.getStreamAsync(key, range) : provider.getStream(key, range);
  const chunks = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
};

for (const [name, make] of Object.entries(makers)) {
  describe(`storage provider contract: ${name}`, () => {
    test("write, read, range, stat, exists, delete", async () => {
      const { provider } = make();
      const data = Buffer.from("hello object storage");
      const put = await provider.putBuffer("objects/1/a.txt", data);
      assert.equal(put.size, data.length);
      assert.match(put.checksum, /^[0-9a-f]{64}$/);
      assert.equal((await readAll(provider, "objects/1/a.txt")).toString(), "hello object storage");
      assert.equal((await readAll(provider, "objects/1/a.txt", { start: 6, end: 11 })).toString(), "object");
      assert.equal((await provider.readBuffer("objects/1/a.txt", { maxBytes: 5 })).toString(), "hello");
      const info = await provider.stat("objects/1/a.txt");
      assert.equal(info.size, data.length);
      assert.equal(await provider.exists("objects/1/a.txt"), true);
      assert.equal((await provider.checksum("objects/1/a.txt")).checksum, put.checksum);
      await provider.delete("objects/1/a.txt");
      assert.equal(await provider.exists("objects/1/a.txt"), false);
      assert.equal(await provider.stat("objects/1/a.txt"), null);
    });

    test("streams in, with size and checksum", async () => {
      const { provider } = make();
      const big = Buffer.alloc(3 * 1024 * 1024 + 17, 7);
      const stored = await provider.putStream("objects/1/big.bin", Readable.from([big.subarray(0, 1000000), big.subarray(1000000)]));
      assert.equal(stored.size, big.length);
      assert.equal((await provider.stat("objects/1/big.bin")).size, big.length);
      assert.equal((await provider.checksum("objects/1/big.bin")).checksum, stored.checksum);
    });

    test("a missing object is an error, not a hang", async () => {
      const { provider } = make();
      await assert.rejects(async () => readAll(provider, "objects/1/none"), (error) => error.status === 404 || /not found/i.test(error.message));
      await assert.rejects(() => provider.move("staging/none", "objects/1/x"), /not found/i);
    });

    test("chunked upload: append, stat as one object, checksum, then move", async () => {
      const { provider } = make();
      const parts = [Buffer.from("alpha-"), Buffer.from("beta-"), Buffer.from("gamma")];
      let total = 0;
      for (const part of parts) {
        const appended = await provider.appendBuffer("staging/up1", part);
        total += part.length;
        assert.equal(appended.size, total);
      }
      assert.equal((await provider.stat("staging/up1")).size, total);
      assert.equal((await readAll(provider, "staging/up1")).toString(), "alpha-beta-gamma");
      assert.equal((await readAll(provider, "staging/up1", { start: 4, end: 9 })).toString(), "a-beta");
      const whole = (await provider.checksum("staging/up1")).checksum;
      const moved = await provider.move("staging/up1", "objects/1/final.bin");
      assert.equal(moved.size, total);
      assert.equal(await provider.exists("staging/up1"), false);
      assert.equal((await readAll(provider, "objects/1/final.bin")).toString(), "alpha-beta-gamma");
      assert.equal((await provider.checksum("objects/1/final.bin")).checksum, whole);
    });

    test("move and copy of a single object, deletePrefix of a staged key and of a folder", async () => {
      const { provider } = make();
      await provider.putBuffer("staging/one", Buffer.from("x"));
      await provider.move("staging/one", "objects/1/one");
      assert.equal(await provider.exists("staging/one"), false);
      assert.equal((await readAll(provider, "objects/1/one")).toString(), "x");
      if (provider.copy) {
        await provider.copy("objects/1/one", "objects/1/two");
        assert.equal((await readAll(provider, "objects/1/two")).toString(), "x");
      }
      await provider.appendBuffer("staging/up2", Buffer.from("abc"));
      await provider.deletePrefix("staging/up2");
      assert.equal(await provider.exists("staging/up2"), false);
      await provider.putBuffer("objects/9/a", Buffer.from("1"));
      await provider.putBuffer("objects/9/b", Buffer.from("2"));
      await provider.putBuffer("objects/90/c", Buffer.from("3"));
      await provider.deletePrefix("objects/9");
      assert.equal(await provider.exists("objects/9/a"), false);
      assert.equal(await provider.exists("objects/9/b"), false);
      assert.equal(await provider.exists("objects/90/c"), true, "a sibling that only shares the prefix text is kept");
    });

    test("keys that could escape are refused", async () => {
      const { provider } = make();
      await assert.rejects(() => provider.putBuffer("../evil", Buffer.from("x")));
      await assert.rejects(() => provider.putBuffer("/abs", Buffer.from("x")));
    });
  });
}

describe("S3 provider specifics", () => {
  test("keys live under the configured prefix and encryption is requested", async () => {
    const client = fakeS3();
    const provider = new S3StorageProvider({ bucket: "b", prefix: "/cell-1/", client, sdk: { ...sdk, Upload }, serverSideEncryption: "aws:kms", kmsKeyId: "alias/files" });
    await provider.putBuffer("objects/1/a", Buffer.from("x"));
    assert.deepEqual([...client.objects.keys()], ["cell-1/objects/1/a"]);
    const put = client.calls.find((c) => c.name === "PutObjectCommand").input;
    assert.equal(put.ServerSideEncryption, "aws:kms");
    assert.equal(put.SSEKMSKeyId, "alias/files");
    assert.equal(put.Bucket, "b");
  });

  test("chunk parts are listed across result pages", async () => {
    const client = fakeS3({ pageSize: 2 });
    const provider = new S3StorageProvider({ bucket: "b", client, sdk: { ...sdk, Upload } });
    for (let i = 0; i < 5; i += 1) await provider.appendBuffer("staging/paged", Buffer.from(String(i)));
    assert.equal((await provider.stat("staging/paged")).size, 5);
    assert.equal((await readAll(provider, "staging/paged")).toString(), "01234");
  });

  test("a failing storage call is passed on, not swallowed as 'missing'", async () => {
    const client = fakeS3();
    client.send = async () => {
      throw Object.assign(new Error("boom"), { name: "InternalError", $metadata: { httpStatusCode: 500 } });
    };
    const provider = new S3StorageProvider({ bucket: "b", client, sdk: { ...sdk, Upload } });
    await assert.rejects(() => provider.stat("objects/1/a"), /boom/);
  });

  test("configuration reads the S3 settings from the environment", () => {
    const names = ["FILE_STORAGE_S3_ENDPOINT", "FILE_STORAGE_S3_FORCE_PATH_STYLE", "FILE_STORAGE_PREFIX", "AWS_REGION"];
    const before = Object.fromEntries(names.map((n) => [n, process.env[n]]));
    try {
      process.env.FILE_STORAGE_S3_ENDPOINT = "http://minio:9000";
      process.env.FILE_STORAGE_S3_FORCE_PATH_STYLE = "true";
      process.env.FILE_STORAGE_PREFIX = "cell-7";
      process.env.AWS_REGION = "ap-south-1";
      const config = storageConfig({ provider: "s3" });
      assert.deepEqual([config.s3.endpoint, config.s3.forcePathStyle, config.s3.prefix, config.s3.region], ["http://minio:9000", true, "cell-7", "ap-south-1"]);
    } finally {
      for (const n of names) {
        if (before[n] === undefined) delete process.env[n];
        else process.env[n] = before[n];
      }
    }
  });
});
