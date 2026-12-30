import { PrismaClient } from "../../generated/prisma";
import { initDataDir, paths } from "./services/dataDir";

const createPrismaClient = () => {
  initDataDir();
  const client = new PrismaClient({
    datasources: { db: { url: `file:${paths.db}?socket_timeout=30&connection_limit=1` } },
    transactionOptions: { maxWait: 15_000, timeout: 15_000 },
    log: process.env.NODE_ENV === "development" ? ["error", "warn"] : ["error"],
  });
  void client.$queryRawUnsafe("PRAGMA journal_mode=WAL").catch(() => undefined);
  void client.$queryRawUnsafe("PRAGMA synchronous=NORMAL").catch(() => undefined);
  void client.$queryRawUnsafe("PRAGMA foreign_keys=ON").catch(() => undefined);
  void client.$queryRawUnsafe("PRAGMA busy_timeout=30000").catch(() => undefined);
  void client.$queryRawUnsafe("PRAGMA cache_size=-65536").catch(() => undefined);
  void client.$queryRawUnsafe("PRAGMA temp_store=MEMORY").catch(() => undefined);
  void client.$queryRawUnsafe("PRAGMA mmap_size=536870912").catch(() => undefined);
  return client;
};

const globalForPrisma = globalThis as unknown as {
  prisma: ReturnType<typeof createPrismaClient> | undefined;
};

// Drop a stale dev singleton after `prisma generate` adds a model while `next dev` is running.
const cached = globalForPrisma.prisma;
const hasCurrentSchema = Boolean(cached && "visualCluster" in cached);
if (cached && !hasCurrentSchema) {
  void cached.$disconnect().catch(() => undefined);
}
export const db = cached && hasCurrentSchema ? cached : createPrismaClient();

if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = db;
