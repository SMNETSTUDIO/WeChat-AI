import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import {
  buildReleaseMeta,
  getWorkerUpdateStatus,
  openDatabase,
  publishRelease,
  putBlobChunks,
  signReleaseMeta,
  type NodeUpdateJob,
  type ReleaseMeta,
} from "@wechat-ai/db";
import { applyOtaJob, scanLocalOtaHashes } from "./ota-apply.js";

function createFakeOtaDb(db: ReturnType<typeof openDatabase>) {
  return {
    db,
    getStatus: (workerId: string) => getWorkerUpdateStatus(db, workerId),
    setMeta: (meta: ReleaseMeta) => publishRelease(db, meta),
  };
}

function makeFakeRepo(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wa-ota-apply-"));
  fs.writeFileSync(path.join(root, "package.json"), '{"version":"1.0.0"}');
  fs.mkdirSync(path.join(root, "apps", "api", "src"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "apps", "api", "src", "index.ts"),
    "export const v = 1;\n",
  );
  return root;
}

function makeJob(version = "1.0.1"): NodeUpdateJob {
  return {
    version,
    requestedAt: new Date().toISOString(),
    requestedBy: "admin",
    force: false,
  };
}

describe("ota-apply scanLocalOtaHashes", () => {
  it("scans allowed files under a fake monorepo", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wa-ota-"));
    try {
      fs.writeFileSync(path.join(root, "package.json"), '{"version":"1.0.0"}');
      fs.writeFileSync(path.join(root, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
      fs.mkdirSync(path.join(root, "apps", "api", "src"), { recursive: true });
      fs.writeFileSync(
        path.join(root, "apps", "api", "src", "index.ts"),
        "export {}\n",
      );
      fs.mkdirSync(path.join(root, "apps", "api", "node_modules", "x"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(root, "apps", "api", "node_modules", "x", "a.js"),
        "nope",
      );
      fs.mkdirSync(path.join(root, "packages", "db", "src"), { recursive: true });
      fs.writeFileSync(
        path.join(root, "packages", "db", "package.json"),
        "{}",
      );
      fs.writeFileSync(
        path.join(root, "packages", "db", "src", "keys.ts"),
        "export {}\n",
      );
      fs.writeFileSync(path.join(root, "packages", "db", "README.md"), "no");

      const map = scanLocalOtaHashes(root);
      assert.ok(map.has("package.json"));
      assert.ok(map.has("apps/api/src/index.ts"));
      assert.ok(map.has("packages/db/src/keys.ts"));
      assert.ok(map.has("packages/db/package.json"));
      assert.equal(map.has("apps/api/node_modules/x/a.js"), false);
      assert.equal(map.has("packages/db/README.md"), false);

      const h = createHash("sha256")
        .update(fs.readFileSync(path.join(root, "package.json")))
        .digest("hex");
      assert.equal(map.get("package.json"), h);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("ota-apply applyOtaJob security and apply", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const sharedDb = openDatabase({ databaseUrl: "pglite://memory", redisUrl: "" });

  after(async () => {
    await sharedDb.close();
  });

  async function seedSignedRelease(fake: ReturnType<typeof createFakeOtaDb>, content = "export const v = 2;\n") {
    const data = Buffer.from(content, "utf8");
    const hash = createHash("sha256").update(data).digest("hex");
    await putBlobChunks(fake.db, hash, data);
    const meta = buildReleaseMeta({
      version: "1.0.1",
      files: [{ path: "apps/api/src/index.ts", sha256: hash, size: data.length }],
      createdBy: "ci",
    });
    meta.signature = signReleaseMeta(meta, privPem);
    await fake.setMeta(meta);
    return meta;
  }

  it("rejects when signingPubkey is missing", async () => {
    const root = makeFakeRepo();
    const fake = createFakeOtaDb(sharedDb);
    try {
      await seedSignedRelease(fake);
      const res = await applyOtaJob(
        {
          db: fake.db,
          workerId: "w1",
          repoRoot: root,
          appVersion: "1.0.0",
          stagingDir: ".wa-update-staging",
          allowInstall: false,
        },
        makeJob(),
      );
      assert.equal(res, "failed");
      assert.equal((await fake.getStatus("w1"))?.error, "ota_signing_pubkey_missing");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects unsigned and tampered releases", async () => {
    const root = makeFakeRepo();
    const fake = createFakeOtaDb(sharedDb);
    try {
      const meta = await seedSignedRelease(fake);
      await fake.setMeta({ ...meta, signature: undefined });
      assert.equal(
        await applyOtaJob(
          {
            db: fake.db,
            workerId: "w1",
            repoRoot: root,
            appVersion: "1.0.0",
            stagingDir: ".wa-update-staging",
            allowInstall: false,
            signingPubkey: pubPem,
          },
          makeJob(),
        ),
        "failed",
      );
      assert.equal((await fake.getStatus("w1"))?.error, "release_signature_invalid");

      await assert.rejects(
        () => fake.setMeta({ ...meta, packSha256: "0".repeat(64) }),
        /pack_sha256_mismatch/,
      );
      const tampered = { ...meta, packSha256: "0".repeat(64) };
      await fake.db.pg.query(
        "UPDATE ota_releases SET meta_json = $1::jsonb WHERE version = $2",
        [JSON.stringify(tampered), meta.version],
      );
      await fake.db.cache.del("ota:current");
      assert.equal(
        await applyOtaJob(
          {
            db: fake.db,
            workerId: "w1",
            repoRoot: root,
            appVersion: "1.0.0",
            stagingDir: ".wa-update-staging",
            allowInstall: false,
            signingPubkey: pubPem,
          },
          makeJob(),
        ),
        "failed",
      );
      assert.equal((await fake.getStatus("w1"))?.error, "release_pack_sha256_mismatch");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses swap before touching files when requiresInstall is true and allowInstall is false", async () => {
    const root = makeFakeRepo();
    const fake = createFakeOtaDb(sharedDb);
    try {
      const code = Buffer.from("export const v = 99;\n", "utf8");
      const codeHash = createHash("sha256").update(code).digest("hex");
      const pkg = Buffer.from('{"version":"1.0.2"}', "utf8");
      const pkgHash = createHash("sha256").update(pkg).digest("hex");
      await putBlobChunks(fake.db, codeHash, code);
      await putBlobChunks(fake.db, pkgHash, pkg);
      const meta = buildReleaseMeta({
        version: "1.0.2",
        files: [
          { path: "apps/api/src/index.ts", sha256: codeHash, size: code.length },
          { path: "package.json", sha256: pkgHash, size: pkg.length },
        ],
        createdBy: "ci",
      });
      meta.signature = signReleaseMeta(meta, privPem);
      assert.equal(meta.requiresInstall, true);
      await fake.setMeta(meta);

      const res = await applyOtaJob(
        {
          db: fake.db,
          workerId: "w-inst",
          repoRoot: root,
          appVersion: "1.0.0",
          stagingDir: ".wa-update-staging",
          allowInstall: false,
          signingPubkey: pubPem,
        },
        makeJob("1.0.2"),
      );
      assert.equal(res, "failed");
      assert.equal(
        fs.readFileSync(path.join(root, "apps", "api", "src", "index.ts"), "utf8"),
        "export const v = 1;\n",
      );
      assert.equal(fs.existsSync(path.join(root, ".wa-version")), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects stagingDir escaping repository root", async () => {
    const root = makeFakeRepo();
    const fake = createFakeOtaDb(sharedDb);
    try {
      await seedSignedRelease(fake);
      const res = await applyOtaJob(
        {
          db: fake.db,
          workerId: "w1",
          repoRoot: root,
          appVersion: "1.0.0",
          stagingDir: "../escape",
          allowInstall: false,
          signingPubkey: pubPem,
        },
        makeJob(),
      );
      assert.equal(res, "failed");
      assert.equal((await fake.getStatus("w1"))?.error, "staging_dir_outside_repo");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("applies a valid Ed25519-signed release and invokes beforeRestart", async () => {
    const root = makeFakeRepo();
    const fake = createFakeOtaDb(sharedDb);
    let restarted = false;
    try {
      await seedSignedRelease(fake, "export const v = 2;\n");
      const res = await applyOtaJob(
        {
          db: fake.db,
          workerId: "w1",
          repoRoot: root,
          appVersion: "1.0.0",
          stagingDir: ".wa-update-staging",
          allowInstall: false,
          signingPubkey: pubPem,
          beforeRestart: () => {
            restarted = true;
          },
        },
        makeJob(),
      );
      assert.equal(res, "applied");
      assert.equal(restarted, true);
      assert.equal(
        fs.readFileSync(path.join(root, "apps", "api", "src", "index.ts"), "utf8"),
        "export const v = 2;\n",
      );
      assert.equal(
        fs.readFileSync(path.join(root, ".wa-version"), "utf8").trim(),
        "1.0.1",
      );
      assert.equal((await fake.getStatus("w1"))?.phase, "restarting");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
