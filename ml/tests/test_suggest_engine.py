"""Tests for ml/suggest_engine.py and EVoC kNN export (synthetic embeddings, no CLIP download).
Run: ml/.venv/bin/python -m unittest discover -s ml/tests"""
from __future__ import annotations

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
    def __init__(self, rows: dict[str, np.ndarray], direct_rows: dict[str, np.ndarray], hidden: np.ndarray | None = None):
        self.rows = rows
        self.direct_rows = direct_rows
        self.hidden_rows = hidden if hidden is not None else np.zeros(0, dtype=np.int64)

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


if __name__ == "__main__":
    unittest.main()
