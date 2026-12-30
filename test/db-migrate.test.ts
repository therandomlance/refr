import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { PrismaClient } from "../generated/prisma";
import {
  decodeEmbeddingVector,
  decodeFloat16,
  encodeFloat16,
  float16BitsToFloat32,
  float32ToFloat16Bits,
} from "refr/lib/float16";
import { decodeSwatches, encodeSwatches, SWATCH_BYTES } from "refr/lib/color-blob";
import { ensureSchemaAndMigrate, maintainDb } from "refr/server/services/dbMigrate";

function dot(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
}

describe("float16 codec", () => {
  it("round-trips zeros, exact powers of two, negatives, subnormals, and clamping", () => {
    expect(float16BitsToFloat32(float32ToFloat16Bits(0))).toBe(0);
    expect(float16BitsToFloat32(float32ToFloat16Bits(1))).toBe(1);
    expect(float16BitsToFloat32(float32ToFloat16Bits(-1))).toBe(-1);
    expect(float16BitsToFloat32(float32ToFloat16Bits(0.5))).toBe(0.5);
    expect(float16BitsToFloat32(float32ToFloat16Bits(-0.125))).toBe(-0.125);
    // Small subnormal survives without turning to NaN/Inf
    const sub = float16BitsToFloat32(float32ToFloat16Bits(1e-5));
    expect(Math.abs(sub - 1e-5)).toBeLessThan(1e-6);
    // Max finite float16 round-trips; larger values follow IEEE-754 overflow to ±Infinity
    expect(float16BitsToFloat32(float32ToFloat16Bits(65504))).toBe(65504);
    expect(float16BitsToFloat32(float32ToFloat16Bits(100_000))).toBe(Infinity);
    expect(float16BitsToFloat32(float32ToFloat16Bits(-100_000))).toBe(-Infinity);
  });

  it("preserves unit embedding cosine similarity > 0.99999 and halves byte size", () => {
    const dim = 1024;
    const raw = new Float32Array(dim);
    let norm = 0;
    for (let i = 0; i < dim; i++) {
      raw[i] = Math.sin(i * 1.37 + 0.5) * Math.cos(i * 0.23);
      norm += raw[i]! * raw[i]!;
    }
    norm = Math.sqrt(norm);
    for (let i = 0; i < dim; i++) raw[i]! /= norm;

    const encoded = encodeFloat16(raw);
    expect(encoded.byteLength).toBe(dim * 2);

    const decoded = decodeFloat16(encoded);
    expect(decoded.length).toBe(dim);
    const cos = dot(raw, decoded) / (Math.sqrt(dot(raw, raw)) * Math.sqrt(dot(decoded, decoded)));
    expect(cos).toBeGreaterThan(0.99999);

    // decodeEmbeddingVector handles both fmt=1 (float16) and fmt=0 (legacy float32)
    expect(decodeEmbeddingVector(encoded, 1).length).toBe(dim);
    const f32Bytes = new Uint8Array(raw.buffer.slice(0));
    const decodedLegacy = decodeEmbeddingVector(f32Bytes, 0);
    expect(decodedLegacy[0]).toBeCloseTo(raw[0]!, 6);
  });
});

describe("color-blob codec", () => {
  it("encodes and decodes Lab + weight + RGB swatches losslessly at 20 bytes/swatch", () => {
    const input = [
      { rank: 0, hex: "#ff8040", l: 68.5, a: 39.25, b: 54.75, weight: 0.45 },
      { rank: 1, hex: "#0010ff", l: 32.125, a: 78.5, b: -106.25, weight: 0.35 },
      { rank: 2, hex: "#123456", l: 21.0, a: -4.5, b: -20.25, weight: 0.2 },
    ];
    const blob = encodeSwatches(input);
    expect(blob.byteLength).toBe(input.length * SWATCH_BYTES);
    expect(SWATCH_BYTES).toBe(20);

    const out = decodeSwatches(blob);
    expect(out).toHaveLength(3);
    for (let i = 0; i < input.length; i++) {
      expect(out[i]!.rank).toBe(i);
      expect(out[i]!.hex).toBe(input[i]!.hex);
      expect(out[i]!.l).toBeCloseTo(input[i]!.l, 4);
      expect(out[i]!.a).toBeCloseTo(input[i]!.a, 4);
      expect(out[i]!.b).toBeCloseTo(input[i]!.b, 4);
      expect(out[i]!.weight).toBeCloseTo(input[i]!.weight, 4);
    }
  });
});

async function seedLegacyDb(dbPath: string, withPrismaMigrationsTable: boolean) {
  const client = new PrismaClient({
    datasources: { db: { url: `file:${dbPath}?connection_limit=1` } },
  });
  try {
    // Apply all legacy migrations (everything prior to 20261230000000) in order
    const migrationsDir = path.resolve(__dirname, "..", "prisma", "migrations");
    const legacyDirs = fs
      .readdirSync(migrationsDir)
      .filter((d) => d !== "20261230000000_normalize_file_ids_and_optimize" && fs.statSync(path.join(migrationsDir, d)).isDirectory())
      .sort();

    if (withPrismaMigrationsTable) {
      await client.$executeRawUnsafe(`CREATE TABLE "_prisma_migrations" (
        "id" TEXT PRIMARY KEY NOT NULL,
        "checksum" TEXT NOT NULL,
        "finished_at" DATETIME,
        "migration_name" TEXT NOT NULL,
        "logs" TEXT,
        "rolled_back_at" DATETIME,
        "started_at" DATETIME NOT NULL DEFAULT current_timestamp,
        "applied_steps_count" INTEGER UNSIGNED NOT NULL DEFAULT 0
      )`);
    }

    for (const dir of legacyDirs) {
      const sql = fs.readFileSync(path.join(migrationsDir, dir, "migration.sql"), "utf8");
      const stmts = sql
        .split(/;\s*(?:\r?\n|$)/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0 && !s.split("\n").every((l) => l.trim() === "" || l.trim().startsWith("--")));
      for (const stmt of stmts) {
        await client.$executeRawUnsafe(stmt);
      }
      if (withPrismaMigrationsTable) {
        await client.$executeRawUnsafe(
          `INSERT INTO "_prisma_migrations" ("id", "checksum", "finished_at", "migration_name", "applied_steps_count")
           VALUES (?, 'legacy', CURRENT_TIMESTAMP, ?, 1)`,
          `mig-${dir}`,
          dir,
        );
      }
    }

    // Seed representative legacy data:
    // Insert hashZ BEFORE hashA so rowid(hashZ) = 1 < rowid(hashA) = 2,
    // testing DuplicateDismissal canonicalization when hashA < hashZ but intId(hashA) > intId(hashZ)!
    const hashZ = "z".repeat(64);
    const hashA = "a".repeat(64);
    const hashGif = "g".repeat(64);

    await client.$executeRawUnsafe(
      `INSERT INTO "File" ("id", "size", "mtime", "width", "height", "mediaType") VALUES
        (?, 1000, 1700000000000, 800, 600, 'image'),
        (?, 2000, 1700000100000, 1920, 1080, 'video'),
        (?, 3000, 1700000200000, 400, 400, 'image')`,
      hashZ,
      hashA,
      hashGif,
    );
    await client.$executeRawUnsafe(
      `INSERT INTO "FilePath" ("path", "fileId", "size", "mtime") VALUES
        ('/lib/z.jpeg', ?, 1000, 1700000000000),
        ('/lib/a.MP4', ?, 2000, 1700000100000),
        ('/lib/a_alt.jpg', ?, 3000, 1700000200000),
        ('/lib/z_anim.GIF', ?, 3000, 1700000200000)`,
      hashZ,
      hashA,
      hashGif,
      hashGif,
    );
    await client.$executeRawUnsafe(`INSERT INTO "Tag" ("id", "name") VALUES (1, 'art/sketch')`);
    await client.$executeRawUnsafe(`INSERT INTO "FileTag" ("fileId", "tagId") VALUES (?, 1), (?, 1)`, hashZ, hashA);

    const embZ = new Float32Array([0.6, 0.8, 0.0, 0.0]);
    const embA = new Float32Array([0.0, 0.0, 1.0, 0.0]);
    await client.$executeRawUnsafe(
      `INSERT INTO "FileEmbedding" ("fileId", "vector", "model", "updatedAt") VALUES
        (?, ?, 'TestModel__v1', 1700000000000),
        (?, ?, 'TestModel__v1', 1700000100000)`,
      hashZ,
      Buffer.from(embZ.buffer),
      hashA,
      Buffer.from(embA.buffer),
    );
    await client.$executeRawUnsafe(`INSERT INTO "SuggestionDenial" ("tagName", "fileId") VALUES ('art/sketch', ?)`, hashGif);
    await client.$executeRawUnsafe(
      `INSERT INTO "FileMeta" ("fileId", "favorite", "dhash", "duplicateOf", "source", "note", "exifChecked") VALUES
        (?, 1, 12345, NULL, 'https://example.com', 'fav note', 1),
        (?, 0, 12346, ?, NULL, NULL, 0)`,
      hashZ,
      hashGif,
      hashZ,
    );
    // hashA < hashZ lexicographically, while intId(hashZ) = 1 < intId(hashA) = 2
    await client.$executeRawUnsafe(`INSERT INTO "DuplicateDismissal" ("a", "b") VALUES (?, ?)`, hashA, hashZ);
    await client.$executeRawUnsafe(
      `INSERT INTO "VisualCluster" ("id", "level", "parentId", "size", "label", "topTagsJson", "previewJson")
       VALUES (10, 0, NULL, 2, 'art/sketch', '[]', ?)`,
      JSON.stringify([hashZ, hashA]),
    );
    await client.$executeRawUnsafe(
      `INSERT INTO "VisualClusterMember" ("clusterId", "fileId", "rank") VALUES (10, ?, 0), (10, ?, 1)`,
      hashZ,
      hashA,
    );
    await client.$executeRawUnsafe(
      `INSERT INTO "FileColor" ("fileId", "rank", "hex", "l", "a", "b", "weight") VALUES
        (?, 0, '#ff8040', 68.5, 39.25, 54.75, 0.6),
        (?, 1, '#102030', 12.25, -2.5, -14.0, 0.4)`,
      hashZ,
      hashZ,
    );
  } finally {
    await client.$disconnect();
  }
}

async function assertMigratedDbValid(client: PrismaClient) {
  const hashZ = "z".repeat(64);
  const hashA = "a".repeat(64);
  const hashGif = "g".repeat(64);

  const files = await client.file.findMany({ orderBy: { id: "asc" } });
  expect(files.map((f) => ({ id: f.id, hash: f.hash, ext: f.ext }))).toEqual([
    { id: 1, hash: hashZ, ext: "jpg" },
    { id: 2, hash: hashA, ext: "mp4" },
    { id: 3, hash: hashGif, ext: "gif" }, // GIF precedence over .jpg!
  ]);

  const paths = await client.filePath.findMany({ include: { file: true } });
  expect(paths).toHaveLength(4);
  expect(paths.find((p) => p.path === "/lib/z.jpeg")?.file.hash).toBe(hashZ);

  const tags = await client.fileTag.findMany({ include: { file: true, tag: true } });
  expect(tags.map((t) => `${t.file.hash}:${t.tag.name}`).sort()).toEqual([
    `${hashA}:art/sketch`,
    `${hashZ}:art/sketch`,
  ]);

  const embs = await client.fileEmbedding.findMany({ include: { file: true } });
  expect(embs).toHaveLength(2);
  for (const e of embs) {
    expect(e.fmt).toBe(1);
    expect(e.vector.byteLength).toBe(8); // 4 dims * 2 bytes
  }
  const embZ = embs.find((e) => e.file.hash === hashZ)!;
  const decZ = decodeEmbeddingVector(embZ.vector, embZ.fmt);
  expect(decZ[0]).toBeCloseTo(0.6, 2);
  expect(decZ[1]).toBeCloseTo(0.8, 2);

  const metas = await client.fileMeta.findMany({ include: { file: true } });
  expect(metas.find((m) => m.file.hash === hashZ)?.favorite).toBe(true);
  expect(metas.find((m) => m.file.hash === hashGif)?.duplicateOf).toBe(1); // int id of hashZ

  // DuplicateDismissal must preserve a < b on integer IDs (1 < 2)
  const dismissals = await client.duplicateDismissal.findMany();
  expect(dismissals).toEqual([{ a: 1, b: 2 }]);

  const denials = await client.suggestionDenial.findMany({ include: { file: true } });
  expect(denials.map((d) => ({ tagName: d.tagName, hash: d.file.hash }))).toEqual([
    { tagName: "art/sketch", hash: hashGif },
  ]);

  const members = await client.visualClusterMember.findMany({
    include: { file: true },
    orderBy: { rank: "asc" },
  });
  expect(members.map((m) => m.file.hash)).toEqual([hashZ, hashA]);

  // Packed FileColor: 1 row for hashZ with 2 decoded swatches, staging table dropped
  const colors = await client.fileColor.findMany({ include: { file: true } });
  expect(colors).toHaveLength(1);
  expect(colors[0]!.file.hash).toBe(hashZ);
  const decodedSwatches = decodeSwatches(colors[0]!.swatches);
  expect(decodedSwatches).toHaveLength(2);
  expect(decodedSwatches[0]!.hex).toBe("#ff8040");
  expect(decodedSwatches[1]!.hex).toBe("#102030");

  const staging = await client.$queryRawUnsafe<{ name: string }[]>(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_FileColor_v1_staging'`,
  );
  expect(staging).toHaveLength(0);

  // Page size, auto_vacuum, sqlite_stat1, integrity, foreign keys, indexes
  const [ps] = await client.$queryRawUnsafe<{ page_size: number | bigint }[]>(`PRAGMA page_size`);
  const [av] = await client.$queryRawUnsafe<{ auto_vacuum: number | bigint }[]>(`PRAGMA auto_vacuum`);
  const [ic] = await client.$queryRawUnsafe<{ integrity_check: string }[]>(`PRAGMA integrity_check`);
  const fkc = await client.$queryRawUnsafe<unknown[]>(`PRAGMA foreign_key_check`);
  const stat1 = await client.$queryRawUnsafe<{ name: string }[]>(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_stat1'`,
  );
  expect(Number(ps!.page_size)).toBe(16384);
  expect(Number(av!.auto_vacuum)).toBe(2);
  expect(ic!.integrity_check).toBe("ok");
  expect(fkc).toEqual([]);
  expect(stat1).toHaveLength(1);

  // Obsolete indexes gone; partial indexes present
  const indexes = (
    await client.$queryRawUnsafe<{ name: string }[]>(`SELECT name FROM sqlite_master WHERE type = 'index'`)
  ).map((r) => r.name);
  expect(indexes).toContain("FileMeta_favorite_partial_idx");
  expect(indexes).toContain("FileMeta_duplicateOf_partial_idx");
  expect(indexes).toContain("FileColor_updatedAt_idx");
  expect(indexes).not.toContain("FileColor_l_a_b_fileId_idx");
  expect(indexes).not.toContain("VisualClusterMember_clusterId_rank_idx");
  expect(indexes).not.toContain("Tag_name_idx");
  expect(indexes).not.toContain("SuggestionDenial_tagName_idx");
}

describe("end-to-end DB migration", () => {
  it("migrates a legacy TEXT-PK DB via prisma migrate deploy + ensureSchemaAndMigrate and is idempotent", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "refr-mig-prisma-"));
    const dbPath = path.join(tmpDir, "refr.db");
    let client: PrismaClient | undefined;
    try {
      await seedLegacyDb(dbPath, true);
      execFileSync("npx", ["prisma", "migrate", "deploy"], {
        cwd: path.resolve(__dirname, ".."),
        env: { ...process.env, DATABASE_URL: `file:${dbPath}` },
        stdio: "pipe",
      });
      client = new PrismaClient({ datasources: { db: { url: `file:${dbPath}?connection_limit=1` } } });
      const first = await ensureSchemaAndMigrate(client);
      expect(first.rebuilt).toBe(false);
      expect(first.packedColors).toBe(1);
      expect(first.convertedEmbeddings).toBe(2);
      expect(first.repacked).toBe(true);

      await assertMigratedDbValid(client);

      // Second run is a complete no-op
      const second = await ensureSchemaAndMigrate(client);
      expect(second).toEqual({
        rebuilt: false,
        packedColors: 0,
        convertedEmbeddings: 0,
        repacked: false,
      });

      // Nightly maintenance succeeds cleanly
      await maintainDb(client);
    } finally {
      await client?.$disconnect();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("migrates a legacy TEXT-PK DB via fallback ensureSchemaAndMigrate when prisma CLI did not run", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "refr-mig-fallback-"));
    const dbPath = path.join(tmpDir, "refr.db");
    let client: PrismaClient | undefined;
    try {
      await seedLegacyDb(dbPath, false);
      client = new PrismaClient({ datasources: { db: { url: `file:${dbPath}?connection_limit=1` } } });
      const res = await ensureSchemaAndMigrate(client);
      expect(res.rebuilt).toBe(true);
      expect(res.packedColors).toBe(1);
      expect(res.convertedEmbeddings).toBe(2);
      expect(res.repacked).toBe(true);

      await assertMigratedDbValid(client);
    } finally {
      await client?.$disconnect();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
