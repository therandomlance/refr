import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { expect, it } from "vitest";
import { db } from "refr/server/db";
import * as config from "refr/server/services/config";
import { scanNow } from "refr/server/services/scanner";
import { parseQuery } from "refr/server/services/search";
import { setTags } from "refr/server/services/tags";
import { vectorSearch } from "refr/server/services/semantic";
import { searchRouter } from "refr/server/api/routers/search";
import { searchesRouter } from "refr/server/api/routers/searches";
import { filesRouter } from "refr/server/api/routers/files";

it("indexes excluded libraries without showing them in the main timeline", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "refr-timeline-"));
  const visible = path.join(root, "visible_%");
  const hidden = path.join(root, "hidden");
  const previous = config.get().libraries;
  const previousExclude = config.get().timelineExclude;
  const search = searchRouter.createCaller({ db, authed: true, headers: new Headers() });
  const files = filesRouter.createCaller({ db, authed: true, headers: new Headers() });
  const ids: string[] = [];
  try {
    fs.mkdirSync(visible);
    fs.mkdirSync(hidden);
    config.patch({
      libraries: [{ path: visible }, { path: hidden, alias: "hidden" }],
      timelineExclude: { paths: ["hidden"] },
    });
    for (const [index, library] of [visible, visible, hidden].entries()) {
      const content = `${root}-${index}`;
      const file = path.join(library, `${index}.jpg`);
      fs.writeFileSync(file, content);
      const date = new Date(2020 + index, 0, 15, 12);
      fs.utimesSync(file, date, date);
      ids.push(crypto.createHash("sha256").update(content).digest("hex"));
    }
    await scanNow();
    expect(await db.file.count({ where: { hash: { in: ids } } })).toBe(3);

    const first = await search.query({ tokens: [], limit: 1 });
    expect(first.items.map((f) => f.id)).toEqual([ids[1]]);
    const next = await search.query({ tokens: [], limit: 1, cursor: first.nextCursor });
    expect(next.items.map((f) => f.id)).toEqual([ids[0]]);
    expect(next.nextCursor).toBeNull();
    const seek = await search.query({ tokens: [], limit: 1, seek: `!${new Date(2020, 0, 16).getTime()}|` });
    expect(seek.items.map((f) => f.id)).toEqual([ids[0]]);
    const back = await search.query({ tokens: [], cursor: seek.prevCursor });
    expect(back.items.map((f) => f.id)).toEqual([ids[1]]);
    expect((await files.list({})).items.map((f) => f.id)).toEqual([ids[1], ids[0]]);
    expect((await search.timeline({ tokens: [] })).map((b) => b.year)).toEqual([2021, 2020]);
    expect((await files.timeline({})).map((b) => b.year)).toEqual([2021, 2020]);
    expect((await files.list({ month: { year: 2021, month: 1 } })).items.map((f) => f.id)).toEqual([ids[1]]);
    expect((await search.query({ tokens: [], month: { year: 2022, month: 1 } })).items).toEqual([]);

    const tokens = parseQuery("path:hidden");
    expect((await search.query({ tokens })).items.map((f) => f.id)).toEqual([ids[2]]);
    expect((await search.timeline({ tokens })).map((b) => b.year)).toEqual([2022]);
    expect((await files.list({ pathPrefix: hidden })).items.map((f) => f.id)).toEqual([ids[2]]);
    expect((await files.timeline({ pathPrefix: hidden })).map((b) => b.year)).toEqual([2022]);
    expect((await search.query({ tokens, month: { year: 2022, month: 1 } })).items.map((f) => f.id)).toEqual([ids[2]]);
    expect((await files.list({ pathPrefix: hidden, month: { year: 2022, month: 1 } })).items.map((f) => f.id)).toEqual([ids[2]]);
    await expect(files.list({ month: { year: 2024, month: 13 } })).rejects.toThrow();

    config.patch({ libraries: [{ path: hidden, alias: "hidden" }] });
    expect((await search.query({ tokens: [] })).items).toEqual([]);
    expect((await files.list({})).items).toEqual([]);
    expect(await search.timeline({ tokens: [] })).toEqual([]);
    expect((await search.query({ tokens })).items.map((f) => f.id)).toEqual([ids[2]]);

    // a folder inside a library, by absolute path or alias/sub; an alias with no library excludes nothing
    const sub = path.join(hidden, "sub");
    fs.mkdirSync(sub);
    const content = `${root}-sub`;
    fs.writeFileSync(path.join(sub, "s.jpg"), content);
    ids.push(crypto.createHash("sha256").update(content).digest("hex"));
    await scanNow();
    const mainIds = async () => (await files.list({})).items.map((f) => f.id).sort();
    config.patch({ libraries: [{ path: visible }, { path: hidden, alias: "hidden" }], timelineExclude: { paths: ["hidden/sub/", "nope"] } });
    expect(config.get().timelineExclude.paths).toEqual(["hidden/sub", "nope"]);
    expect(await mainIds()).toEqual([ids[0], ids[1], ids[2]].sort());
    config.patch({ timelineExclude: { paths: [sub, visible] } });
    expect(await mainIds()).toEqual([ids[2]]);
  } finally {
    config.patch({ libraries: previous, timelineExclude: previousExclude });
    await db.file.deleteMany({ where: { hash: { in: ids } } });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("migrates libraries with timeline: false into excluded paths", () => {
  const previous = config.get();
  try {
    config.patch({
      libraries: [{ path: "/lib-a", timeline: false }, { path: "/lib-b", alias: "b", timeline: false }, { path: "/lib-c", timeline: true }],
      timelineExclude: { paths: ["/elsewhere"] },
    });
    const cfg = config.get();
    expect(cfg.libraries).toEqual([{ path: "/lib-a" }, { path: "/lib-b", alias: "b" }, { path: "/lib-c" }]);
    expect(cfg.timelineExclude.paths).toEqual(["/elsewhere", "/lib-a", "b"]);
    expect(config.timelineExcludedPaths()).toEqual(["/elsewhere", "/lib-a", "/lib-b"]);
  } finally {
    config.patch({ libraries: previous.libraries, timelineExclude: previous.timelineExclude });
  }
});

it("timelineFilter option applies the default timeline filter to search queries, buckets, months, vector search, and saved searches", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "refr-tl-opt-"));
  const visible = path.join(root, "visible");
  const hidden = path.join(root, "hidden");
  const previousLibs = config.get().libraries;
  const previousExclude = config.get().timelineExclude;
  const search = searchRouter.createCaller({ db, authed: true, headers: new Headers() });
  const savedSearches = searchesRouter.createCaller({ db, authed: true, headers: new Headers() });
  const ids: string[] = [];
  const savedName = "tl-opt-test-search";
  try {
    fs.mkdirSync(visible);
    fs.mkdirSync(hidden);
    config.patch({
      libraries: [{ path: visible }, { path: hidden, alias: "hidden" }],
      timelineExclude: { paths: ["hidden"], tags: ["tlopt-secret"] },
    });

    // 0: visible, tagged tlopt-common (on timeline) — 2020
    // 1: visible, tagged tlopt-common + tlopt-secret/sub (excluded by tag) — 2021
    // 2: hidden, tagged tlopt-common (excluded by path) — 2022
    const specs = [
      { dir: visible, year: 2020, tags: ["tlopt-common"] },
      { dir: visible, year: 2021, tags: ["tlopt-common", "tlopt-secret/sub"] },
      { dir: hidden, year: 2022, tags: ["tlopt-common"] },
    ];
    for (const [i, spec] of specs.entries()) {
      const content = `${root}-opt-${i}`;
      const file = path.join(spec.dir, `${i}.jpg`);
      fs.writeFileSync(file, content);
      const date = new Date(spec.year, 0, 15, 12);
      fs.utimesSync(file, date, date);
      ids.push(crypto.createHash("sha256").update(content).digest("hex"));
    }
    await scanNow();
    for (const [i, spec] of specs.entries()) {
      await setTags([ids[i]!], spec.tags, []);
    }

    const commonTokens = parseQuery("tlopt-common");

    // Without timelineFilter, all 3 files match
    expect((await search.query({ tokens: commonTokens })).items.map((f) => f.id)).toEqual([ids[2], ids[1], ids[0]]);
    expect((await search.timeline({ tokens: commonTokens })).map((b) => b.year)).toEqual([2022, 2021, 2020]);

    // With timelineFilter: true, excluded path & excluded tag are filtered out across query, buckets, and month queries
    expect((await search.query({ tokens: commonTokens, timelineFilter: true })).items.map((f) => f.id)).toEqual([ids[0]]);
    expect((await search.timeline({ tokens: commonTokens, timelineFilter: true })).map((b) => b.year)).toEqual([2020]);
    expect((await search.query({ tokens: commonTokens, timelineFilter: true, month: { year: 2020, month: 1 } })).items.map((f) => f.id)).toEqual([ids[0]]);
    expect((await search.query({ tokens: commonTokens, timelineFilter: true, month: { year: 2021, month: 1 } })).items).toEqual([]);
    expect((await search.query({ tokens: commonTokens, timelineFilter: true, month: { year: 2022, month: 1 } })).items).toEqual([]);

    // Vector search with empty tagChips + timelineFilter: true still filters out excluded files
    const stubKnn = async () => ids.map((fileId, i) => ({ fileId, score: 1 - i * 0.1 }));
    const vecUnfiltered = await vectorSearch(new Float32Array([1]), [], null, 10, null, stubKnn);
    expect(vecUnfiltered.items.map((f) => f.id)).toEqual(ids);
    const vecFiltered = await vectorSearch(new Float32Array([1]), [], null, 10, null, stubKnn, { timelineFilter: true });
    expect(vecFiltered.items.map((f) => f.id)).toEqual([ids[0]]);

    // Saved searches persist and update timelineFilter state
    await savedSearches.save({ name: savedName, tokens: commonTokens, sort: "date", timelineFilter: true });
    const foundTrue = (await savedSearches.list()).find((n) => n.t === "search" && n.name === savedName);
    expect(foundTrue).toMatchObject({ t: "search", name: savedName, timelineFilter: true });
    await savedSearches.save({ name: savedName, tokens: commonTokens, sort: "date", timelineFilter: false });
    const foundFalse = (await savedSearches.list()).find((n) => n.t === "search" && n.name === savedName);
    expect(foundFalse).toMatchObject({ t: "search", name: savedName, timelineFilter: false });

    // Unrestricted timeline (no libraries or exclusions): timelineFilter keeps all matches
    config.patch({ libraries: [], timelineExclude: { paths: [], tags: [] } });
    expect((await search.query({ tokens: commonTokens, timelineFilter: true })).items.map((f) => f.id)).toEqual([ids[2], ids[1], ids[0]]);
  } finally {
    await savedSearches.delete({ name: savedName });
    config.patch({ libraries: previousLibs, timelineExclude: previousExclude });
    await db.file.deleteMany({ where: { hash: { in: ids } } });
    await db.tag.deleteMany({ where: { name: { in: ["tlopt-common", "tlopt-secret/sub"] } } });
    fs.rmSync(root, { recursive: true, force: true });
  }
});
