-- Normalize File.id from 64-char SHA-256 TEXT to internal SQLite INTEGER PRIMARY KEY
-- with inline UNIQUE File.hash, denormalize File.ext, pack FileColor to 1 row/file
-- (staging existing rows for binary packing by dbMigrate.ts), add FileEmbedding.fmt
-- (0=float32 for existing rows, 1=float16 default for new rows), switch FileMeta to
-- partial indexes, and drop dead/redundant indexes.

PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;

-- 1. Build new File table preserving insertion (rowid) order and populating canonical ext
CREATE TABLE "new_File" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "hash" TEXT NOT NULL,
    "size" BIGINT NOT NULL,
    "mtime" DATETIME NOT NULL,
    "width" INTEGER,
    "height" INTEGER,
    "duration" REAL,
    "mediaType" TEXT NOT NULL,
    "ext" TEXT,
    "addedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

WITH path_ext AS (
    SELECT
        "fileId",
        MAX(CASE WHEN lower("path") LIKE '%.gif' THEN 1 ELSE 0 END) AS has_gif,
        MIN("path") AS p
    FROM "FilePath"
    GROUP BY "fileId"
)
INSERT INTO "new_File" ("hash", "size", "mtime", "width", "height", "duration", "mediaType", "ext", "addedAt")
SELECT
    f."id",
    f."size",
    f."mtime",
    f."width",
    f."height",
    f."duration",
    f."mediaType",
    CASE
        WHEN pe.has_gif = 1 THEN 'gif'
        WHEN lower(pe.p) LIKE '%.jpg' OR lower(pe.p) LIKE '%.jpeg' THEN 'jpg'
        WHEN lower(pe.p) LIKE '%.png' THEN 'png'
        WHEN lower(pe.p) LIKE '%.webp' THEN 'webp'
        WHEN lower(pe.p) LIKE '%.avif' THEN 'avif'
        WHEN lower(pe.p) LIKE '%.bmp' THEN 'bmp'
        WHEN lower(pe.p) LIKE '%.tiff' OR lower(pe.p) LIKE '%.tif' THEN 'tiff'
        WHEN lower(pe.p) LIKE '%.svg' THEN 'svg'
        WHEN lower(pe.p) LIKE '%.mp4' THEN 'mp4'
        WHEN lower(pe.p) LIKE '%.webm' THEN 'webm'
        WHEN lower(pe.p) LIKE '%.mkv' THEN 'mkv'
        WHEN lower(pe.p) LIKE '%.mov' THEN 'mov'
        WHEN lower(pe.p) LIKE '%.avi' THEN 'avi'
        ELSE NULL
    END,
    f."addedAt"
FROM "File" f
LEFT JOIN path_ext pe ON pe."fileId" = f."id"
ORDER BY f.rowid;

CREATE UNIQUE INDEX "File_hash_key" ON "new_File"("hash");

-- 2. Rebuild child tables with INTEGER fileId referencing File(id)
CREATE TABLE "new_FilePath" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "path" TEXT NOT NULL,
    "fileId" INTEGER NOT NULL,
    "size" BIGINT NOT NULL,
    "mtime" DATETIME NOT NULL,
    CONSTRAINT "FilePath_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "File" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_FilePath" ("id", "path", "fileId", "size", "mtime")
SELECT fp."id", fp."path", f."id", fp."size", fp."mtime"
FROM "FilePath" fp
JOIN "new_File" f ON f."hash" = fp."fileId";

CREATE TABLE "new_FileTag" (
    "fileId" INTEGER NOT NULL,
    "tagId" INTEGER NOT NULL,
    PRIMARY KEY ("fileId", "tagId"),
    CONSTRAINT "FileTag_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "File" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "FileTag_tagId_fkey" FOREIGN KEY ("tagId") REFERENCES "Tag" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT OR IGNORE INTO "new_FileTag" ("fileId", "tagId")
SELECT f."id", ft."tagId"
FROM "FileTag" ft
JOIN "new_File" f ON f."hash" = ft."fileId";

CREATE TABLE "new_FileEmbedding" (
    "fileId" INTEGER NOT NULL PRIMARY KEY,
    "vector" BLOB NOT NULL,
    "fmt" INTEGER NOT NULL DEFAULT 1,
    "model" TEXT NOT NULL,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "FileEmbedding_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "File" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_FileEmbedding" ("fileId", "vector", "fmt", "model", "updatedAt")
SELECT f."id", fe."vector", 0, fe."model", fe."updatedAt"
FROM "FileEmbedding" fe
JOIN "new_File" f ON f."hash" = fe."fileId";

CREATE TABLE "new_SuggestionDenial" (
    "tagName" TEXT NOT NULL,
    "fileId" INTEGER NOT NULL,
    PRIMARY KEY ("tagName", "fileId"),
    CONSTRAINT "SuggestionDenial_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "File" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT OR IGNORE INTO "new_SuggestionDenial" ("tagName", "fileId")
SELECT sd."tagName", f."id"
FROM "SuggestionDenial" sd
JOIN "new_File" f ON f."hash" = sd."fileId";

CREATE TABLE "new_FileMeta" (
    "fileId" INTEGER NOT NULL PRIMARY KEY,
    "favorite" BOOLEAN NOT NULL DEFAULT false,
    "dhash" BIGINT,
    "duplicateOf" INTEGER,
    "source" TEXT,
    "note" TEXT,
    "takenAt" DATETIME,
    "camera" TEXT,
    "exifChecked" BOOLEAN NOT NULL DEFAULT false,
    CONSTRAINT "FileMeta_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "File" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_FileMeta" ("fileId", "favorite", "dhash", "duplicateOf", "source", "note", "takenAt", "camera", "exifChecked")
SELECT f."id", fm."favorite", fm."dhash", d."id", fm."source", fm."note", fm."takenAt", fm."camera", fm."exifChecked"
FROM "FileMeta" fm
JOIN "new_File" f ON f."hash" = fm."fileId"
LEFT JOIN "new_File" d ON d."hash" = fm."duplicateOf";

CREATE TABLE "new_DuplicateDismissal" (
    "a" INTEGER NOT NULL,
    "b" INTEGER NOT NULL,
    PRIMARY KEY ("a", "b")
);
INSERT OR IGNORE INTO "new_DuplicateDismissal" ("a", "b")
SELECT MIN(ha."id", hb."id"), MAX(ha."id", hb."id")
FROM "DuplicateDismissal" dd
JOIN "new_File" ha ON ha."hash" = dd."a"
JOIN "new_File" hb ON hb."hash" = dd."b"
WHERE ha."id" != hb."id";

CREATE TABLE "new_VisualClusterMember" (
    "clusterId" INTEGER NOT NULL,
    "fileId" INTEGER NOT NULL,
    "rank" INTEGER NOT NULL,
    PRIMARY KEY ("clusterId", "fileId"),
    CONSTRAINT "VisualClusterMember_clusterId_fkey" FOREIGN KEY ("clusterId") REFERENCES "VisualCluster" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "VisualClusterMember_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "File" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT OR IGNORE INTO "new_VisualClusterMember" ("clusterId", "fileId", "rank")
SELECT vcm."clusterId", f."id", vcm."rank"
FROM "VisualClusterMember" vcm
JOIN "new_File" f ON f."hash" = vcm."fileId";

-- Stage existing relational FileColor rows for binary packing by dbMigrate.ts
CREATE TABLE "_FileColor_v1_staging" (
    "fileId" INTEGER NOT NULL,
    "rank" INTEGER NOT NULL,
    "hex" TEXT NOT NULL,
    "l" REAL NOT NULL,
    "a" REAL NOT NULL,
    "b" REAL NOT NULL,
    "weight" REAL NOT NULL
);
INSERT INTO "_FileColor_v1_staging" ("fileId", "rank", "hex", "l", "a", "b", "weight")
SELECT f."id", fc."rank", fc."hex", fc."l", fc."a", fc."b", fc."weight"
FROM "FileColor" fc
JOIN "new_File" f ON f."hash" = fc."fileId";

CREATE TABLE "new_FileColor" (
    "fileId" INTEGER NOT NULL PRIMARY KEY,
    "swatches" BLOB NOT NULL,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "FileColor_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "File" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- 3. Drop old tables and swap in new tables
DROP TABLE "FileColor";
DROP TABLE "VisualClusterMember";
DROP TABLE "DuplicateDismissal";
DROP TABLE "FileMeta";
DROP TABLE "SuggestionDenial";
DROP TABLE "FileEmbedding";
DROP TABLE "FileTag";
DROP TABLE "FilePath";
DROP TABLE "File";

ALTER TABLE "new_File" RENAME TO "File";
ALTER TABLE "new_FilePath" RENAME TO "FilePath";
ALTER TABLE "new_FileTag" RENAME TO "FileTag";
ALTER TABLE "new_FileEmbedding" RENAME TO "FileEmbedding";
ALTER TABLE "new_SuggestionDenial" RENAME TO "SuggestionDenial";
ALTER TABLE "new_FileMeta" RENAME TO "FileMeta";
ALTER TABLE "new_DuplicateDismissal" RENAME TO "DuplicateDismissal";
ALTER TABLE "new_VisualClusterMember" RENAME TO "VisualClusterMember";
ALTER TABLE "new_FileColor" RENAME TO "FileColor";

-- 4. Create clean, minimal indexes (no dead FileColor_l_a_b, no duplicate Tag_name_idx / SuggestionDenial_tagName_idx)
CREATE INDEX "File_mtime_id_idx" ON "File"("mtime", "id");
CREATE INDEX "File_mediaType_mtime_id_idx" ON "File"("mediaType", "mtime", "id");

CREATE UNIQUE INDEX "FilePath_path_key" ON "FilePath"("path");
CREATE INDEX "FilePath_fileId_path_idx" ON "FilePath"("fileId", "path");
CREATE INDEX "FilePath_path_fileId_idx" ON "FilePath"("path", "fileId");

CREATE INDEX "FileTag_tagId_fileId_idx" ON "FileTag"("tagId", "fileId");

CREATE INDEX "FileEmbedding_model_updatedAt_idx" ON "FileEmbedding"("model", "updatedAt");

CREATE INDEX "FileMeta_favorite_partial_idx" ON "FileMeta"("fileId") WHERE "favorite" = 1;
CREATE INDEX "FileMeta_duplicateOf_partial_idx" ON "FileMeta"("fileId") WHERE "duplicateOf" IS NOT NULL;

CREATE INDEX "VisualClusterMember_clusterId_rank_fileId_idx" ON "VisualClusterMember"("clusterId", "rank", "fileId");
CREATE INDEX "VisualClusterMember_fileId_idx" ON "VisualClusterMember"("fileId");

CREATE INDEX "FileColor_updatedAt_idx" ON "FileColor"("updatedAt");

-- Drop redundant Tag index (Tag_name_key already enforces uniqueness & indexes Tag.name)
DROP INDEX IF EXISTS "Tag_name_idx";

PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
