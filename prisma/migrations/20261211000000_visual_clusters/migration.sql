-- Additive only. IF NOT EXISTS because instrumentation-node.ts or clusters.ts
-- may create these first when the Prisma CLI is unavailable or next dev hot-reloads.
-- CreateTable
CREATE TABLE IF NOT EXISTS "VisualCluster" (
    "id" INTEGER NOT NULL PRIMARY KEY,
    "level" INTEGER NOT NULL,
    "parentId" INTEGER,
    "size" INTEGER NOT NULL,
    "label" TEXT NOT NULL,
    "topTagsJson" TEXT NOT NULL,
    "previewJson" TEXT NOT NULL
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "VisualClusterMember" (
    "clusterId" INTEGER NOT NULL,
    "fileId" TEXT NOT NULL,
    "rank" INTEGER NOT NULL,

    PRIMARY KEY ("clusterId", "fileId"),
    CONSTRAINT "VisualClusterMember_clusterId_fkey" FOREIGN KEY ("clusterId") REFERENCES "VisualCluster" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "VisualClusterMember_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "File" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "VisualCluster_level_size_idx" ON "VisualCluster"("level", "size");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "VisualCluster_parentId_idx" ON "VisualCluster"("parentId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "VisualClusterMember_clusterId_rank_idx" ON "VisualClusterMember"("clusterId", "rank");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "VisualClusterMember_fileId_idx" ON "VisualClusterMember"("fileId");
