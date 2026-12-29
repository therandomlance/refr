"""Tests for ml/suggest_engine.py and EVoC kNN export (synthetic embeddings, no CLIP download).
Run: ml/.venv/bin/python -m unittest discover -s ml/tests"""
from __future__ import annotations

import json
import os
from pathlib import Path
import sys
import tempfile
import time
import unittest

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import cluster  # noqa: E402
import suggest_engine  # noqa: E402


class FakeMembership:
    def __init__(
        self,
        rows: dict[str, np.ndarray],
        direct_rows: dict[str, np.ndarray],
        hidden: np.ndarray | None = None,
        hard_exclusivities: tuple[tuple[str, ...], ...] = (),
    ):
        self.rows = rows
        self.direct_rows = direct_rows
        self.hidden_rows = hidden if hidden is not None else np.zeros(0, dtype=np.int64)
        self.hard_exclusivities = hard_exclusivities

    def of(self, name: str) -> np.ndarray:
        return self.rows.get(name, np.zeros(0, dtype=np.int64))


def make_anisotropic_dataset(seed: int = 11):
    """3 tagged clusters + 1 large untagged background cluster inside a SigLIP-like cone."""
    rng = np.random.default_rng(seed)
    dim = 32
    cone = np.zeros(dim, dtype=np.float32)
    cone[0] = 2.5  # strong global mean cone

    centers = [
        cone + rng.normal(scale=0.6, size=dim).astype(np.float32)
        for _ in range(4)
    ]
    blocks = [
        c[None, :] + rng.normal(scale=0.14, size=(30, dim)).astype(np.float32)
        for c in centers[:3]
    ]
    # Large untagged background (120 items)
    blocks.append(centers[3][None, :] + rng.normal(scale=0.25, size=(120, dim)).astype(np.float32))
    X = suggest_engine.unit_rows(np.vstack(blocks))
    ids = [f"f{i:04d}" for i in range(len(X))]
    index = {fid: i for i, fid in enumerate(ids)}

    # Cluster 0 -> art/alpha (20 train, 10 held-out)
    # Cluster 1 -> art/beta (30 train)
    # Cluster 2 -> ref/gamma (30 train)
    direct = {
        "art/alpha": np.arange(0, 20, dtype=np.int64),
        "art/beta": np.arange(30, 60, dtype=np.int64),
        "ref/gamma": np.arange(60, 90, dtype=np.int64),
    }
    rows = {
        "art": np.concatenate([direct["art/alpha"], direct["art/beta"]]),
        "art/alpha": direct["art/alpha"],
        "art/beta": direct["art/beta"],
        "ref": direct["ref/gamma"],
        "ref/gamma": direct["ref/gamma"],
    }
    mem = FakeMembership(rows, direct)
    return X, ids, index, mem, centers


class SuggestEngineTest(unittest.TestCase):
    def test_mode_b_zca_folding_matches_explicit_transform(self):
        X, _, _, _, _ = make_anisotropic_dataset()
        gc = suggest_engine.GeometryCache()
        geom = gc.get(X, stamp=(len(X), 1))
        Z = geom.transform_zca(X)
        rng = np.random.default_rng(0)
        w = suggest_engine.unit_vec(rng.normal(size=X.shape[1]).astype(np.float32))
        folded = geom.dot_z(X, w)
        explicit = Z @ w
        self.assertLess(float(np.max(np.abs(folded - explicit))), 1e-5)

    def test_option_2b_local_and_option_3_graph_end_to_end(self):
        X, ids, index, mem, centers = make_anisotropic_dataset()
        with tempfile.TemporaryDirectory() as td:
            shared_path = Path(td) / "ml-shared-model.pt"
            graph_path = Path(td) / "ml-knn-graph.npz"
            model_id = "test-model__v1"

            # Export kNN graph via EVoC just like ml/cluster.py --out-knn
            params = cluster.resolve_evoc_params(len(X), strictness="balanced")
            knn_out: dict = {}
            cluster.run_evoc(X, params, on_progress=lambda *_: None, knn_out=knn_out)
            self.assertIn("nn_inds", knn_out)
            cluster.export_knn_graph(graph_path, model_id, ids, X, knn_out["nn_inds"])
            self.assertTrue(graph_path.exists())

            engine = suggest_engine.SuggestionEngine(model_id, "cpu", shared_path, graph_path)
            stamp = (len(X), 1)
            snap_fn = lambda: (X, index, stamp, mem)
            text_fn = lambda texts: np.stack([suggest_engine.unit_vec(centers[0]) for _ in texts])

            # Warm Shared MTL and wait briefly for background thread
            engine.mtl.ensure_warm_async(snap_fn, engine.geom_cache)
            deadline = time.time() + 15.0
            while engine.mtl.status()["training"] and time.time() < deadline:
                time.sleep(0.05)
            st = engine.status(index=index, n=len(X), mat_stamp=stamp)
            self.assertTrue(st["ready"])
            self.assertEqual(st["trainedTags"], 5)
            self.assertTrue(st["graphLoaded"])
            self.assertEqual(st["graphFiles"], len(X))
            self.assertTrue(shared_path.exists())

            # Option 2b ('local') should recover held-out art/alpha (rows 20..29) at top!
            heldout_ids = {ids[i] for i in range(20, 30)}
            res_local = engine.suggest_images(
                tag="art/alpha",
                mode="local",
                mat=X,
                ids=ids,
                index=index,
                mat_stamp=stamp,
                mem=mem,
                mem_stamp=1,
                get_snapshot=snap_fn,
                encode_text_fn=text_fn,
                k=15,
                exclude_tag="art/alpha",
                deny_ids=[ids[30], ids[31]],
            )
            self.assertEqual(len(res_local), 15)
            local_top10 = {r["fileId"] for r in res_local[:10]}
            self.assertGreaterEqual(len(local_top10 & heldout_ids), 8)
            self.assertNotIn(ids[30], {r["fileId"] for r in res_local})

            # Option 3 ('graph') should also recover held-out art/alpha at top!
            res_graph = engine.suggest_images(
                tag="art/alpha",
                mode="graph",
                mat=X,
                ids=ids,
                index=index,
                mat_stamp=stamp,
                mem=mem,
                mem_stamp=1,
                get_snapshot=snap_fn,
                encode_text_fn=text_fn,
                k=15,
                exclude_tag="art/alpha",
                deny_ids=[ids[30], ids[31]],
            )
            self.assertEqual(len(res_graph), 15)
            graph_top10 = {r["fileId"] for r in res_graph[:10]}
            self.assertGreaterEqual(len(graph_top10 & heldout_ids), 8)

            # Brand-new tag not in Shared MTL works immediately via M5
            mem.rows["brand_new"] = np.array([20, 21, 22, 23], dtype=np.int64)
            res_new = engine.suggest_images(
                tag="brand_new",
                mode="local",
                mat=X,
                ids=ids,
                index=index,
                mat_stamp=stamp,
                mem=mem,
                mem_stamp=2,
                get_snapshot=snap_fn,
                encode_text_fn=text_fn,
                k=10,
                exclude_tag="brand_new",
            )
            self.assertEqual(len(res_new), 10)
            self.assertTrue(all(np.isfinite(r["score"]) for r in res_new))

            # Image -> Tags (flat & grouped) predicts art/alpha for held-out row 25
            t_flat = engine.suggest_tags(
                vector=X[25],
                mat=X,
                mat_stamp=stamp,
                mem=mem,
                get_snapshot=snap_fn,
                exclude_names=set(),
                limit=5,
            )
            self.assertTrue(t_flat["ready"])
            top_names = [t["tag"] for t in t_flat["tags"][:2]]
            self.assertIn("art/alpha", top_names)

            t_grp = engine.suggest_tags(
                vector=X[25],
                mat=X,
                mat_stamp=stamp,
                mem=mem,
                get_snapshot=snap_fn,
                exclude_names={"art"},
                per_group=2,
            )
            self.assertTrue(t_grp["ready"])
            art_group = next(g for g in t_grp["groups"] if g["root"] == "art")
            self.assertEqual(art_group["tags"][0]["tag"], "art/alpha")

            # Multi-selection probability averaging: mixed art/alpha + ref/gamma selection surfaces BOTH!
            t_multi = engine.suggest_tags(
                vectors=np.stack([X[25], X[65]]),
                mat=X,
                mat_stamp=stamp,
                mem=mem,
                get_snapshot=snap_fn,
                exclude_names=set(),
                limit=5,
            )
            self.assertTrue(t_multi["ready"])
            multi_names = {t["tag"] for t in t_multi["tags"][:4]}
            self.assertIn("art/alpha", multi_names)
            self.assertIn("ref/gamma", multi_names)

            # Reloading persisted Shared MTL from disk works without retraining
            engine2 = suggest_engine.SuggestionEngine(model_id, "cpu", shared_path, None)
            self.assertTrue(engine2.mtl.status()["ready"])
            self.assertFalse(engine2.graph_cache.status()["graphLoaded"])
            # Option 3 gracefully falls back when graph file is missing
            res_fb = engine2.suggest_images(
                tag="art/alpha",
                mode="graph",
                mat=X,
                ids=ids,
                index=index,
                mat_stamp=stamp,
                mem=mem,
                mem_stamp=1,
                get_snapshot=snap_fn,
                encode_text_fn=text_fn,
                k=10,
                exclude_tag="art/alpha",
            )
            self.assertEqual(len(res_fb), 10)

    def test_in_ram_scopes_and_caches(self):
        rng = np.random.default_rng(7)
        X = suggest_engine.unit_rows(rng.normal(size=(24, 16)).astype(np.float32))
        ids = [f"s{i:02d}" for i in range(len(X))]
        index = {fid: i for i, fid in enumerate(ids)}

        # Hierarchy under sibroot/par:
        #   0,1: sibroot/par/a (self)
        #   2:   sibroot/par/a/leaf (self subtag)
        #   3,4: sibroot/par (bare parent; 4 is hidden duplicate!)
        #   5:   sibroot/par/b (direct sibling)
        #   6:   sibroot/par/b/sub (sibling subtag)
        #   7:   both sibroot/par/b AND sibroot/par/a (excluded from siblings)
        #   8:   sibroot/other/c (cousin)
        #   9..23: untagged outside root
        direct = {
            "sibroot/par": np.array([3, 4], dtype=np.int64),
            "sibroot/par/a": np.array([0, 1, 7], dtype=np.int64),
            "sibroot/par/a/leaf": np.array([2], dtype=np.int64),
            "sibroot/par/b": np.array([5, 7], dtype=np.int64),
            "sibroot/par/b/sub": np.array([6], dtype=np.int64),
            "sibroot/other/c": np.array([8], dtype=np.int64),
        }
        rows = {
            "sibroot": np.array([0, 1, 2, 3, 5, 6, 7, 8], dtype=np.int64),
            "sibroot/par": np.array([0, 1, 2, 3, 5, 6, 7], dtype=np.int64),
            "sibroot/par/a": np.array([0, 1, 2, 7], dtype=np.int64),
            "sibroot/par/a/leaf": np.array([2], dtype=np.int64),
            "sibroot/par/b": np.array([5, 6, 7], dtype=np.int64),
            "sibroot/par/b/sub": np.array([6], dtype=np.int64),
            "sibroot/other": np.array([8], dtype=np.int64),
            "sibroot/other/c": np.array([8], dtype=np.int64),
        }
        mem = FakeMembership(rows, direct, hidden=np.array([4], dtype=np.int64))
        engine = suggest_engine.SuggestionEngine("m__v1", "cpu", None, None)
        stamp = (len(X), 1, 1)
        snap_fn = lambda: (X, index, stamp, mem)
        text_fn = lambda texts: np.stack([suggest_engine.unit_vec(X[0]) for _ in texts])

        def run(tag: str, scope: str, mem_stamp: int = 1):
            return engine.suggest_images(
                tag=tag,
                mode="local",
                mat=X,
                ids=ids,
                index=index,
                mat_stamp=stamp,
                mem=mem,
                mem_stamp=mem_stamp,
                get_snapshot=snap_fn,
                encode_text_fn=text_fn,
                k=60,
                scope=scope,
            )

        # withinParent: only bare parent (row 3), hidden dup (row 4) excluded
        self.assertEqual([r["fileId"] for r in run("sibroot/par/a", "withinParent")], ["s03"])
        # siblings: direct sibling (5) + sibling subtag (6), excludes self/sub/both/bare/cousin
        self.assertEqual(sorted(r["fileId"] for r in run("sibroot/par/a", "siblings")), ["s05", "s06"])
        # cousin has no siblings under sibroot/other
        self.assertEqual(run("sibroot/other/c", "siblings"), [])
        # excludeParent: excludes 0..7 (and hidden 4), includes cousin (8) + untagged (9..23)
        excl_par = {r["fileId"] for r in run("sibroot/par/a", "excludeParent")}
        self.assertIn("s08", excl_par)
        self.assertNotIn("s05", excl_par)
        self.assertNotIn("s03", excl_par)
        # excludeRoot: excludes cousin (8) too
        excl_root = {r["fileId"] for r in run("sibroot/par/a", "excludeRoot")}
        self.assertNotIn("s08", excl_root)
        self.assertIn("s09", excl_root)

        # Per-tag M5 cache & TagScoreCache survive unrelated tag edits (mem_stamp changes)
        orig_fit = suggest_engine.fit_m5_model
        fit_calls = 0

        def counting_fit(*args, **kwargs):
            nonlocal fit_calls
            fit_calls += 1
            return orig_fit(*args, **kwargs)

        suggest_engine.fit_m5_model = counting_fit
        try:
            # Scope switch + unrelated mem_stamp bump must hit caches without re-fitting M5
            res_global = run("sibroot/par/a", "global", mem_stamp=999)
            self.assertGreater(len(res_global), 0)
            self.assertEqual(fit_calls, 0)
        finally:
            suggest_engine.fit_m5_model = orig_fit

    def test_incremental_geometry_and_mtl_logits_append(self):
        X, ids, index, mem, _ = make_anisotropic_dataset(seed=23)
        base_n = len(X) - 10
        X_base = X[:base_n]
        stamp1 = (base_n, 100, 1)
        stamp2 = (len(X), 110, 1)  # same base_gen=1 -> incremental append

        gc = suggest_engine.GeometryCache(drift_ratio=0.20)
        g1 = gc.get(X_base, stamp1)
        g2 = gc.get(X, stamp2)
        self.assertEqual(g2.base_stamp, stamp1)
        self.assertEqual(g2.n, len(X))
        self.assertTrue(np.allclose(g2.inv_norm[:base_n], g1.inv_norm))
        # Folded dot product stays exact on newly appended rows
        rng = np.random.default_rng(3)
        w = suggest_engine.unit_vec(rng.normal(size=X.shape[1]).astype(np.float32))
        self.assertLess(float(np.max(np.abs(g2.dot_z(X, w) - g2.transform_zca(X) @ w))), 1e-5)

        # SharedMTL incremental logit append matches full forward pass
        mtl = suggest_engine.SharedMTLManager(None, "m__v1", "cpu")
        snap_fn = lambda: (X_base, {f: i for i, f in enumerate(ids[:base_n])}, stamp1, FakeMembership(
            {k: v[v < base_n] for k, v in mem.rows.items()},
            {k: v[v < base_n] for k, v in mem.direct_rows.items()},
        ))
        mtl.ensure_warm_async(snap_fn, gc, debounce_s=0.0)
        deadline = time.time() + 15.0
        while mtl.status()["training"] and time.time() < deadline:
            time.sleep(0.05)
        mtl.prewarm_logits(X_base, g1, stamp1)
        self.assertIsNotNone(mtl._logits_fp16)
        assert mtl._logits_fp16 is not None
        self.assertEqual(mtl._logits_fp16.shape[0], base_n)
        s_appended = mtl.score_tag_all("art/alpha", X, g2, stamp2)
        self.assertIsNotNone(s_appended)
        assert s_appended is not None
        self.assertEqual(s_appended.shape[0], len(X))
        self.assertEqual(mtl._logits_fp16.shape[0], len(X))

    def test_exclude_tags_masks_exclusive_members_across_scopes(self):
        X, ids, index, mem, centers = make_anisotropic_dataset(seed=31)
        engine = suggest_engine.SuggestionEngine("test-excl__v1", "cpu", None, None)
        stamp = (len(X), 1)
        snap_fn = lambda: (X, index, stamp, mem)
        text_fn = lambda texts: np.stack([suggest_engine.unit_vec(centers[0]) for _ in texts])

        beta_ids = {ids[i] for i in mem.of("art/beta")}
        gamma_ids = {ids[i] for i in mem.of("ref/gamma")}

        # Global scope with exclude_tags drops art/beta and ref/gamma rows
        res_excl = engine.suggest_images(
            tag="art/alpha",
            mode="local",
            mat=X,
            ids=ids,
            index=index,
            mat_stamp=stamp,
            mem=mem,
            mem_stamp=1,
            get_snapshot=snap_fn,
            encode_text_fn=text_fn,
            k=200,
            scope="global",
            exclude_tag="art/alpha",
            exclude_tags=["art/beta", "ref/gamma"],
        )
        got_excl = {r["fileId"] for r in res_excl}
        self.assertTrue(got_excl.isdisjoint(beta_ids))
        self.assertTrue(got_excl.isdisjoint(gamma_ids))

        # Siblings scope with exclude_tags=["art/beta"] excludes all sibling rows -> []
        res_sib_excl = engine.suggest_images(
            tag="art/alpha",
            mode="local",
            mat=X,
            ids=ids,
            index=index,
            mat_stamp=stamp,
            mem=mem,
            mem_stamp=1,
            get_snapshot=snap_fn,
            encode_text_fn=text_fn,
            k=200,
            scope="siblings",
            exclude_tag="art/alpha",
            exclude_tags=["art/beta"],
        )
        self.assertEqual(res_sib_excl, [])

        # Same siblings scope without exclude_tags (ignoreExclusivity) returns art/beta rows
        res_sib_ign = engine.suggest_images(
            tag="art/alpha",
            mode="local",
            mat=X,
            ids=ids,
            index=index,
            mat_stamp=stamp,
            mem=mem,
            mem_stamp=1,
            get_snapshot=snap_fn,
            encode_text_fn=text_fn,
            k=200,
            scope="siblings",
            exclude_tag="art/alpha",
        )
        self.assertEqual({r["fileId"] for r in res_sib_ign}, beta_ids)

    def test_tag_rules_reader_loads_only_hard_sets_and_reloads_on_change(self):
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "tag-rules.json"
            reader = suggest_engine.TagRulesReader(p)
            # Missing file -> empty
            self.assertEqual(reader.hard_exclusivities(), ())

            p.write_text(json.dumps({
                "aliases": {},
                "implications": {},
                "folderImplications": {},
                "exclusivities": [
                    {"id": "e1", "mode": "hard", "tags": ["Rating/Safe", "rating/explicit", "rating/questionable"]},
                    {"id": "e2", "mode": "soft", "tags": ["off topic", "rating"]},
                    {"id": "e3", "mode": "hard", "tags": ["solo"]},
                ],
            }), encoding="utf-8")
            self.assertEqual(
                reader.hard_exclusivities(),
                (("rating/explicit", "rating/questionable", "rating/safe"),),
            )

            # Updating the file refreshes cached sets
            p.write_text(json.dumps({
                "exclusivities": [
                    {"id": "e1", "mode": "hard", "tags": ["time/night", "time/day"]},
                ],
            }), encoding="utf-8")
            self.assertEqual(reader.hard_exclusivities(), (("time/day", "time/night"),))

    def test_hard_exclusivity_trains_m5_and_shared_mtl_boundaries(self):
        # Two visually close sibling clusters (rating/a vs rating/b) plus distant background:
        # without hard exclusivity, rating/b sits right inside k_skip; with hard exclusivity,
        # both M5 and Shared MTL learn a crisp boundary separating rating/a from rating/b.
        rng = np.random.default_rng(77)
        dim = 32
        base = np.zeros(dim, dtype=np.float32)
        base[0] = 2.0
        shared_dir = np.zeros(dim, dtype=np.float32)
        shared_dir[1] = 1.2
        split_dir = np.zeros(dim, dtype=np.float32)
        split_dir[2] = 0.25

        c_a = base + shared_dir + split_dir
        c_b = base + shared_dir - split_dir
        c_bg = base - shared_dir

        # 30 rating/a (20 train, 10 heldout), 30 rating/b (20 train, 10 heldout), 140 background
        X_a = c_a[None, :] + rng.normal(scale=0.10, size=(30, dim)).astype(np.float32)
        X_b = c_b[None, :] + rng.normal(scale=0.10, size=(30, dim)).astype(np.float32)
        X_bg = c_bg[None, :] + rng.normal(scale=0.25, size=(140, dim)).astype(np.float32)
        X = suggest_engine.unit_rows(np.vstack([X_a, X_b, X_bg]))
        ids = [f"hx{i:04d}" for i in range(len(X))]
        index = {fid: i for i, fid in enumerate(ids)}

        train_a = np.arange(0, 20, dtype=np.int64)
        held_a = np.arange(20, 30, dtype=np.int64)
        train_b = np.arange(30, 50, dtype=np.int64)
        held_b = np.arange(50, 60, dtype=np.int64)
        train_bg = np.arange(60, 110, dtype=np.int64)

        direct = {"rating/a": train_a, "rating/b": train_b, "other": train_bg}
        rows = {
            "rating": np.concatenate([train_a, train_b]),
            "rating/a": train_a,
            "rating/b": train_b,
            "other": train_bg,
        }
        mem_no_excl = FakeMembership(rows, direct)
        mem_hard = FakeMembership(rows, direct, hard_exclusivities=(("rating/a", "rating/b"),))

        # Helper resolves peers for member and subtag, skips parent
        self.assertTrue(np.array_equal(suggest_engine.hard_exclusive_peer_rows("rating/a", mem_hard), train_b))
        self.assertTrue(np.array_equal(suggest_engine.hard_exclusive_peer_rows("rating/a/sub", mem_hard), train_b))
        self.assertEqual(len(suggest_engine.hard_exclusive_peer_rows("rating", mem_hard)), 0)

        # Method 1: M5 with hard-exclusive confirmed negatives achieves larger margin between held_a and held_b
        gc = suggest_engine.GeometryCache()
        stamp = (len(X), 1, 1)
        geom = gc.get(X, stamp)
        empty = np.zeros(0, dtype=np.int64)

        m5_base = suggest_engine.fit_m5_model("rating/a", X, geom, train_a, empty, empty)
        m5_excl = suggest_engine.fit_m5_model("rating/a", X, geom, train_a, empty, empty, excl_neg_rows=train_b)
        s_base = geom.dot_z(X, m5_base.w_z_unit)
        s_excl = geom.dot_z(X, m5_excl.w_z_unit)
        margin_base = float(s_base[held_a].mean() - s_base[held_b].mean())
        margin_excl = float(s_excl[held_a].mean() - s_excl[held_b].mean())
        self.assertGreater(margin_excl, margin_base)

        # Method 2: Shared MTL changes signature when hard rules change and cleanly separates held_a vs held_b
        mtl = suggest_engine.SharedMTLManager(None, "hx__v1", "cpu")
        self.assertNotEqual(mtl._membership_sig(mem_no_excl, stamp), mtl._membership_sig(mem_hard, stamp))

        net, tags, logits = mtl._fit_once(X, geom, mem_hard)
        self.assertIsNotNone(net)
        self.assertIsNotNone(logits)
        assert logits is not None
        self.assertTrue(np.all(np.isfinite(logits)))
        col_a = tags.index("rating/a")
        col_b = tags.index("rating/b")
        # Held-out rating/a images score higher on rating/a than rating/b, and vice versa
        self.assertGreater(float(logits[held_a, col_a].mean()), float(logits[held_a, col_b].mean()))
        self.assertGreater(float(logits[held_b, col_b].mean()), float(logits[held_b, col_a].mean()))

    def test_debounced_warm_avoids_sync_snapshot_and_suggest_reuses_loaded_snapshot(self):
        X, ids, index, mem, centers = make_anisotropic_dataset(seed=41)
        stamp = (len(X), 1, 1)
        gc = suggest_engine.GeometryCache()
        mtl = suggest_engine.SharedMTLManager(None, "debounce__v1", "cpu")
        snap_calls = 0

        def counting_snap():
            nonlocal snap_calls
            snap_calls += 1
            return X, index, stamp, mem

        # Initial cold-start warm trains immediately
        mtl.ensure_warm_async(counting_snap, gc, debounce_s=0.0)
        deadline = time.time() + 15.0
        while mtl.status()["training"] and time.time() < deadline:
            time.sleep(0.05)
        self.assertTrue(mtl.status()["ready"])

        # Once trained, a debounced /shared/warm ping resets the timer without scanning SQLite synchronously
        before = snap_calls
        started = mtl.ensure_warm_async(counting_snap, gc, debounce_s=60.0)
        self.assertFalse(started)
        self.assertEqual(snap_calls, before)
        self.assertIsNotNone(mtl._debounce_timer)
        mtl.clear()

        # SuggestionEngine.suggest_images passes its already-loaded snapshot to ensure_warm_async
        # so get_snapshot is never redundantly called during a suggestion query (when already trained).
        engine = suggest_engine.SuggestionEngine("reuse-snap__v1", "cpu", None, None)
        engine.mtl.ensure_warm_async(counting_snap, engine.geom_cache, debounce_s=0.0)
        deadline = time.time() + 15.0
        while engine.mtl.status()["training"] and time.time() < deadline:
            time.sleep(0.05)
        before_req = snap_calls
        text_fn = lambda texts: np.stack([suggest_engine.unit_vec(centers[0]) for _ in texts])
        res = engine.suggest_images(
            tag="art/alpha",
            mode="local",
            mat=X,
            ids=ids,
            index=index,
            mat_stamp=stamp,
            mem=mem,
            mem_stamp=1,
            get_snapshot=counting_snap,
            encode_text_fn=text_fn,
            k=20,
            scope="global",
            exclude_tag="art/alpha",
        )
        self.assertGreater(len(res), 0)
        self.assertEqual(snap_calls, before_req)
        engine.mtl.clear()

    def test_include_ids_fast_path_and_order_cache_match_full_ranking(self):
        X, ids, index, mem, centers = make_anisotropic_dataset(seed=53)
        engine = suggest_engine.SuggestionEngine("subset-test__v1", "cpu", None, None)
        stamp = (len(X), 1, 1)
        snap_fn = lambda: (X, index, stamp, mem)
        text_fn = lambda texts: np.stack([suggest_engine.unit_vec(centers[0]) for _ in texts])

        # Full ranking excluding art/alpha, ref/gamma, and one denied id
        denied = ids[21]
        full = engine.suggest_images(
            tag="art/alpha",
            mode="local",
            mat=X,
            ids=ids,
            index=index,
            mat_stamp=stamp,
            mem=mem,
            mem_stamp=1,
            get_snapshot=snap_fn,
            encode_text_fn=text_fn,
            k=len(ids),
            skip=0,
            exclude_tag="art/alpha",
            exclude_tags=["ref/gamma"],
            deny_ids=[denied],
        )
        # Subset includes duplicates, unknown IDs, an excluded art/alpha id, a ref/gamma id, and the denied id
        subset_pool = [
            ids[0], ids[20], ids[21], ids[22], ids[22], ids[25],
            ids[30], ids[60], ids[100], ids[150], "missing-id",
        ]
        subset_set = set(subset_pool)
        expected_ids = [r["fileId"] for r in full if r["fileId"] in subset_set]
        self.assertGreater(len(expected_ids), 3)

        # Page 1 and page 2 via include_ids fast path match exact global order
        page1 = engine.suggest_images(
            tag="art/alpha",
            mode="local",
            mat=X,
            ids=ids,
            index=index,
            mat_stamp=stamp,
            mem=mem,
            mem_stamp=1,
            get_snapshot=snap_fn,
            encode_text_fn=text_fn,
            k=3,
            skip=0,
            exclude_tag="art/alpha",
            exclude_tags=["ref/gamma"],
            deny_ids=[denied],
            include_ids=subset_pool,
        )
        page2 = engine.suggest_images(
            tag="art/alpha",
            mode="local",
            mat=X,
            ids=ids,
            index=index,
            mat_stamp=stamp,
            mem=mem,
            mem_stamp=1,
            get_snapshot=snap_fn,
            encode_text_fn=text_fn,
            k=10,
            skip=3,
            exclude_tag="art/alpha",
            exclude_tags=["ref/gamma"],
            deny_ids=[denied],
            include_ids=subset_pool,
        )
        got_ids = [r["fileId"] for r in page1] + [r["fileId"] for r in page2]
        self.assertEqual(got_ids, expected_ids)

        # Order cache path (k + skip > 4096) returns identical slices and respects mask changes
        deep = engine.suggest_images(
            tag="art/alpha",
            mode="local",
            mat=X,
            ids=ids,
            index=index,
            mat_stamp=stamp,
            mem=mem,
            mem_stamp=1,
            get_snapshot=snap_fn,
            encode_text_fn=text_fn,
            k=5000,
            skip=5,
            exclude_tag="art/alpha",
            exclude_tags=["ref/gamma"],
            deny_ids=[denied],
        )
        self.assertEqual([r["fileId"] for r in deep], [r["fileId"] for r in full[5:]])
        # Second call hits order_cache; adding exclude_ids busts mask key and drops that id
        drop_id = full[5]["fileId"]
        deep2 = engine.suggest_images(
            tag="art/alpha",
            mode="local",
            mat=X,
            ids=ids,
            index=index,
            mat_stamp=stamp,
            mem=mem,
            mem_stamp=1,
            get_snapshot=snap_fn,
            encode_text_fn=text_fn,
            k=5000,
            skip=5,
            exclude_tag="art/alpha",
            exclude_tags=["ref/gamma"],
            deny_ids=[denied],
            exclude_ids=[drop_id],
        )
        self.assertNotIn(drop_id, [r["fileId"] for r in deep2])
        engine.mtl.clear()


if __name__ == "__main__":
    unittest.main()
