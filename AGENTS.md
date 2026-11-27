# AGENTS.md

Self-hosted single-user reference-image manager. Single Next.js App Router package with tRPC + Prisma/SQLite; `refr/*` → `./src/*`. `refr.md` is the vision; `SPEC.md` is the design outline, but current code wins where it differs (notably auth, config defaults, and themes).

## Production vs. local

The real production instance runs on a **remote private server**. It redeploys via `redeploy.sh` (`git pull`, `npm run build`, `PORT=3005 npm start`), so whatever is pushed to `main` ships. This working directory is a **small testing-only instance**, not a production deployment target. Its small dataset is not representative of production scale; keep media lists paginated/virtualized.

## Commands

- `npm run dev` — dev server (Turbopack, port 3000)
- `npm run check` — lint + typecheck (run before considering work done)
- `npx vitest run` — tests; `npx vitest run test/search.test.ts` for one file
- `npm run build && npm start` — local production-mode verification, not deployment to the remote server

**Gotcha:** dev and production-mode runs share `.next`. Stop dev and clear only `.next` (`rm -rf .next`) before building after a Turbopack dev run; its artifacts can break `next start`.

## Runtime data

Data directory resolution: `--data <dir>` flag > `DATA_DIR` env > `./data` (relative to the working directory, inside this checkout by default). Settings live in `config.yaml`. `refr.db` holds the catalog plus user data that exists nowhere else (tags, favorites, notes, sources, EXIF, dhashes); `src/server/services/backup.ts` provides JSON-lines export/import and `VACUUM INTO` snapshots in `backups/`. JSON stores (via `jsonStore.ts`): `queues/`, `sessions/`, `searches/` + `searches.json`, `palettes/`, `boards/` + `boards.json`, `tag-rules.json` (aliases/implications). All paths are in `paths` from `src/server/services/dataDir.ts`. Thumbnails are 2-hex sharded (`<id[0..2]>/<id>.webp`); use `thumbPath()` from `src/server/services/thumbs.ts`. `src/instrumentation.ts` only gates on the Node runtime; the real boot code (migrations, legacy-data migrations, thumb/dhash/embedding catch-up, scheduler, ML) is in `src/instrumentation-node.ts`. Keep Node-only imports out of `instrumentation.ts` or the Edge compile warns.

## Prisma quirks

- Client generates to `generated/prisma`, not `node_modules`; `postinstall` and `npm run build` regenerate it. For client-only generation use `npx prisma generate`; misleadingly, `npm run db:generate` runs `prisma migrate dev`.
- `Tag.name` has `COLLATE NOCASE` hand-edited into `prisma/migrations/000000000000_init/migration.sql`. Prisma can't express this; if you regenerate the migration, re-add it.
- Boot runs `npx prisma migrate deploy`, but `npx prisma` can be missing in production. Every migration that creates a table therefore has a hand-written `CREATE TABLE/INDEX IF NOT EXISTS` mirror in `src/instrumentation-node.ts`. When you add a migration, add its fallback there too.
- Prisma CLI commands need `DATABASE_URL`; the app instead sets its datasource URL from the resolved data directory in `src/server/db.ts`. Do not assume the CLI and running app target the same database.

## Tests

All suites share ONE SQLite db (`/tmp/refr-vitest-data`, erased/recreated by `test/globalSetup.ts`) and run sequentially (`vitest.config.ts`). Do not run separate Vitest invocations concurrently. Scope assertions to your fixtures' IDs — other suites' rows exist. `test/setup.ts` sets `DATA_DIR`; `server-only` is aliased to `test/empty.ts` so services are importable. ML tests use an HTTP stub, not real Python/model downloads.

## Architecture notes that bite

- **Server/client boundary:** most services are `server-only`; do not import them into client components. Exception: `src/server/services/search.ts` deliberately contains client-safe token/SQL builders; DB execution is in `fileQuery.ts`. Put new shared constants/helpers in `src/lib/`.
- **Multiple module instances:** Next splits RSC / route handlers / instrumentation into separate module graphs. Background-job state is shared through `globalThis`; config caches remain per-instance. `config.get()` re-reads the file when its mtime changes — don't "optimize" that away.
- **Auth:** no middleware. `src/app/(app)/layout.tsx` guards pages; tRPC `protectedProcedure` guards the API; `/api/file/[id]` and `/api/thumb/[id]` use `requestAuthed()`. `passwordHash: null` in config = open app.
- **Search grammar:** `?q=` is the canonical **JSON-encoded token array**. `parseQuery`/`serializeQuery` are display/legacy forms, not lossless serialization (multi-word tags and similar-image chips).
- **File identity** = sha256 content hash; `FilePath` rows are attributes. Never write under a library path (only Send-to destinations may be written).
- **Hotkeys:** `src/lib/keyboard.ts`. `FILE_SHORTCUTS` (grid/context-menu tile actions: Q, T, Shift+T, P, S, B, L, …) feeds both the handlers and the menu hints, and takes precedence. The viewer has its own `VIEWER_SHORTCUTS` table, which must never reuse a `FILE_SHORTCUTS` key. Check new keys against both tables (`test/keyboard.test.ts`).
- `src/app/_components/media-grid.tsx` is the one grid used by browse/search/queue/similar — extend it rather than building a second grid.

## Optional system deps

`ffmpeg`/`ffprobe` on PATH for video thumbs/probing (absence degrades gracefully). CLIP is off by default; enabling it needs Python ≥ 3.10 with venv/pip, creates `ml/.venv/`, and downloads several GB of dependencies/model weights.

## Conventions

- Styling uses design tokens in `src/styles/globals.css`. `<html>` carries three independent attributes from config: `data-theme` (surfaces and text), `data-accent`, and `data-density` (`--gap`, `--row-h`, `--tile-radius`, `--r-*`). Use the tokens (`--surface-0..3`, `--fill`, `--line-subtle/strong`, `--fg/-muted/-subtle`, `--accent/-soft`, `--fg-on-accent`, `--danger`) or their Tailwind mappings (`bg-surface-1`, `text-fg-muted`, `border-line`, `text-accent`…), not hard-coded colors or inline `style` colors. IDs and the legacy-theme migration map live in `src/lib/themes.ts`; `test/themes.test.ts` enforces contrast. Docs mention `mockups/`, but it is absent from this checkout.
- Bulk scans, thumbnail generation, and embeddings run in-process off request paths. No durable job tables; losing in-flight progress on restart is intentional.
- Deliberate simplifications are marked with `ponytail:` comments.
