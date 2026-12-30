"""Tests for ml/cluster.py (synthetic embeddings with EVoC).
Run: ml/.venv/bin/python -m unittest discover -s ml/tests"""
import os
import sqlite3
import sys
import tempfile
import unittest

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import cluster  # noqa: E402


def make_synthetic_blobs(n_clusters=6, per_cluster=25, dim=32, seed=7):
    rng = np.random.default_rng(seed)
    centers = rng.normal(size=(n_clusters, dim)).astype(np.float32)
    parts = [c + 0.12 * rng.normal(size=(per_cluster, dim)).astype(np.float32) for c in centers]
    X = np.vstack(parts)
    X /= np.linalg.norm(X, axis=1, keepdims=True)
    file_ids = [f"f{i:04d}" for i in range(len(X))]
    file_tags = [[f"group_{i // per_cluster}", "common/all"] for i in range(len(X))]
    return X, file_ids, file_tags


class ClusterTest(unittest.TestCase):
    def test_compute_top_tags_auto_label_and_redundancy(self):
        file_tags = [
            ["artwork", "artwork/fanart", "artwork/fanart/zelda", "portrait"],
            ["artwork", "artwork/fanart", "artwork/fanart/zelda", "portrait"],
            ["artwork", "artwork/fanart", "artwork/fanart/zelda"],
            ["artwork", "portrait"],
        ]
        label, top = cluster.compute_top_tags([0, 1, 2, 3], file_tags)
        top_names = [t["tag"] for t in top]
        self.assertIn("artwork/fanart/zelda", top_names)
        self.assertIn("portrait", top_names)
        self.assertEqual(label, "artwork/fanart/zelda · portrait")

    def test_untagged_returns_empty_label(self):
        label, top = cluster.compute_top_tags([0, 1, 2], [[], [], []])
        self.assertEqual(label, "")
        self.assertEqual(top, [])

    def test_prune_layers_drops_redundant_and_caps_depth(self):
        # 5 layers where layer 0 is degenerate (1 cluster), layer 1 & 2 are near-identical (4 vs 5)
        l0 = np.zeros(100, dtype=np.int32)
        l1 = np.repeat(np.arange(4, dtype=np.int32), 25)
        l2 = np.concatenate([np.repeat(np.arange(4, dtype=np.int32), 22), np.full(12, 4, dtype=np.int32)])
        l3 = np.repeat(np.arange(10, dtype=np.int32), 10)
        l4 = np.repeat(np.arange(20, dtype=np.int32), 5)
        kept = cluster.prune_layers([l0, l1, l2, l3, l4], max_levels=3)
        self.assertLessEqual(len(kept), 3)
        self.assertNotIn(0, kept)  # degenerate 1-cluster root dropped
        self.assertIn(4, kept)  # finest kept

    def test_evoc_clean_tree(self):
        X, file_ids, file_tags = make_synthetic_blobs(n_clusters=6, per_cluster=30, dim=32, seed=19)
        params = cluster.resolve_evoc_params(len(file_ids), strictness="balanced")
        layers, tree = cluster.run_evoc(X, params, on_progress=lambda *_: None)
        self.assertGreaterEqual(len(layers), 1)
        nodes, members_by_id, unclustered, level_count = cluster.build_clean_tree(
            X, file_ids, file_tags, layers, explicit_tree=tree, max_levels=3
        )
        self.assertGreaterEqual(len(nodes), 2)
        self.assertLessEqual(level_count, 3)
        ids = {n["id"] for n in nodes}
        self.assertEqual(len(ids), len(nodes))
        for n in nodes:
            self.assertEqual(n["size"], len(members_by_id[n["id"]]))
            self.assertTrue(len(n["previewIds"]) > 0)
            if n["parentId"] is not None:
                self.assertIn(n["parentId"], ids)
        self.assertLess(len(unclustered), len(file_ids))

    def test_child_label_differentiates_from_parent(self):
        file_tags = [
            ["portrait", "lighting/rim"],
            ["portrait", "lighting/rim"],
            ["portrait", "lighting/rim"],
            ["portrait"],
        ]
        # Distinct qualifying tag wins over parent-dominant "portrait"
        label, _ = cluster.compute_top_tags([0, 1, 2, 3], file_tags, parent_tags={"portrait"})
        self.assertEqual(label, "lighting/rim")
        # Falls back to parent tag when no distinct tag qualifies
        only_parent = [["portrait"], ["portrait"], ["portrait"]]
        fallback, _ = cluster.compute_top_tags([0, 1, 2], only_parent, parent_tags={"portrait"})
        self.assertEqual(fallback, "portrait")

    def test_assign_stable_ids_preserves_matching_and_allocates_fresh(self):
        file_ids = [f"f{i}" for i in range(12)]
        nodes = [
            {"id": 1, "level": 0, "parentId": None, "size": 6, "label": "", "topTags": [], "previewIds": []},
            {"id": 2, "level": 1, "parentId": 1, "size": 3, "label": "", "topTags": [], "previewIds": []},
            {"id": 3, "level": 0, "parentId": None, "size": 3, "label": "", "topTags": [], "previewIds": []},
        ]
        members_by_id = {1: [0, 1, 2, 3, 4, 5], 2: [0, 1, 2], 3: [9, 10, 11]}
        existing = [
            (40, 0, {"f0", "f1", "f2", "f3", "f4"}),
            (41, 1, {"f0", "f1", "f2"}),
        ]
        mapped_nodes, mapped_members = cluster.assign_stable_ids(nodes, members_by_id, file_ids, existing)
        by_id = {n["id"]: n for n in mapped_nodes}
        # Node 1 matches old 40, node 2 matches old 41 (and parentId remaps to 40), node 3 gets fresh 42
        self.assertEqual(set(by_id.keys()), {40, 41, 42})
        self.assertEqual(by_id[41]["parentId"], 40)
        self.assertEqual(mapped_members[40], [0, 1, 2, 3, 4, 5])
        self.assertEqual(mapped_members[42], [9, 10, 11])

    def test_load_embeddings_and_tags_chunked_allowed_ids(self):
        with tempfile.TemporaryDirectory() as td:
            db_path = os.path.join(td, "test.db")
            conn = sqlite3.connect(db_path)
            conn.executescript(
                """
                CREATE TABLE File (id INTEGER PRIMARY KEY AUTOINCREMENT, hash TEXT UNIQUE NOT NULL);
                CREATE TABLE FileEmbedding (fileId INTEGER PRIMARY KEY, vector BLOB, fmt INTEGER NOT NULL DEFAULT 1, model TEXT);
                CREATE TABLE FileMeta (fileId INTEGER PRIMARY KEY, duplicateOf INTEGER);
                CREATE TABLE Tag (id INTEGER PRIMARY KEY, name TEXT);
                CREATE TABLE FileTag (fileId INTEGER, tagId INTEGER);
                """
            )
            conn.executemany("INSERT INTO File (id, hash) VALUES (?, ?)", [(1, "a"), (2, "b"), (3, "c"), (4, "dup")])
            vec_f16 = np.array([1.0, 0.0, 0.0, 0.0], dtype="<f2").tobytes()
            vec_f32 = np.array([1.0, 0.0, 0.0, 0.0], dtype="<f4").tobytes()
            conn.executemany(
                "INSERT INTO FileEmbedding (fileId, vector, fmt, model) VALUES (?, ?, ?, ?)",
                [(1, vec_f16, 1, "m1"), (2, vec_f32, 0, "m1"), (3, vec_f16, 1, "m1"), (4, vec_f16, 1, "m1")],
            )
            conn.execute("INSERT INTO FileMeta (fileId, duplicateOf) VALUES (4, 1)")
            conn.execute("INSERT INTO Tag (id, name) VALUES (1, 'sky')")
            conn.executemany("INSERT INTO FileTag (fileId, tagId) VALUES (?, ?)", [(1, 1), (3, 1)])
            conn.commit()
            conn.close()

            fids, X, ftags = cluster.load_embeddings_and_tags(db_path, "m1", allowed_ids={"a", "b", "dup"})
            self.assertEqual(fids, ["a", "b"])
            self.assertEqual(X.shape, (2, 4))
            self.assertEqual(ftags, [["sky"], []])

            # With include_duplicates=True (e.g. `is:duplicate` search regroup), hidden duplicates are kept.
            fids_dup, X_dup, _ = cluster.load_embeddings_and_tags(
                db_path, "m1", allowed_ids={"a", "b", "dup"}, include_duplicates=True
            )
            self.assertEqual(fids_dup, ["a", "b", "dup"])
            self.assertEqual(X_dup.shape, (3, 4))

    def test_write_canonical_to_db_skips_files_deleted_mid_run(self):
        with tempfile.TemporaryDirectory() as td:
            db_path = os.path.join(td, "test.db")
            conn = sqlite3.connect(db_path)
            conn.executescript(
                """
                CREATE TABLE File (id INTEGER PRIMARY KEY AUTOINCREMENT, hash TEXT UNIQUE NOT NULL);
                CREATE TABLE Meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                CREATE TABLE VisualCluster (
                    id INTEGER NOT NULL PRIMARY KEY,
                    level INTEGER NOT NULL,
                    parentId INTEGER,
                    size INTEGER NOT NULL,
                    label TEXT NOT NULL,
                    topTagsJson TEXT NOT NULL,
                    previewJson TEXT NOT NULL
                );
                CREATE TABLE VisualClusterMember (
                    clusterId INTEGER NOT NULL,
                    fileId INTEGER NOT NULL,
                    rank INTEGER NOT NULL,
                    PRIMARY KEY (clusterId, fileId),
                    FOREIGN KEY (clusterId) REFERENCES VisualCluster(id) ON DELETE CASCADE,
                    FOREIGN KEY (fileId) REFERENCES File(id) ON DELETE CASCADE
                );
                """
            )
            # Only f0 (id=10) and f1 (id=20) still exist; f2 was deleted mid-run
            conn.executemany("INSERT INTO File (id, hash) VALUES (?, ?)", [(10, "f0"), (20, "f1")])
            # Seed custom labels for cluster 1 (survives) and cluster 2 (dropped)
            conn.execute(
                "INSERT INTO Meta (key, value) VALUES ('visualClusters:customLabels', '{\"1\":\"My Custom Name\",\"2\":\"Will Prune\"}')"
            )
            conn.commit()
            conn.close()

            nodes = [
                {"id": 1, "level": 0, "parentId": None, "size": 3, "label": "sky", "topTags": [], "previewIds": ["f2", "f0"]},
                {"id": 2, "level": 0, "parentId": None, "size": 1, "label": "gone", "topTags": [], "previewIds": ["f2"]},
            ]
            members = {1: [2, 0, 1], 2: [2]}
            cluster.write_canonical_to_db(
                db_path,
                nodes,
                members,
                ["f0", "f1", "f2"],
                {"model": "m1", "totalFiles": 3, "clusteredFiles": 3, "unclusteredCount": 0, "groupCount": 2, "rootCount": 2},
            )

            conn = sqlite3.connect(db_path)
            saved_clusters = conn.execute("SELECT id, label, size, previewJson FROM VisualCluster ORDER BY id").fetchall()
            saved_members = conn.execute("SELECT clusterId, fileId, rank FROM VisualClusterMember ORDER BY clusterId, rank").fetchall()
            saved_custom = conn.execute("SELECT value FROM Meta WHERE key = 'visualClusters:customLabels'").fetchone()
            conn.close()
            # Cluster 2 became empty and was dropped; cluster 1 shrank to 2 members and kept its custom label.
            self.assertEqual(saved_clusters, [(1, "My Custom Name", 2, '["f0","f1"]')])
            self.assertEqual(saved_members, [(1, 10, 0), (1, 20, 1)])
            self.assertEqual(saved_custom[0], '{"1":"My Custom Name"}')


if __name__ == "__main__":
    unittest.main()
