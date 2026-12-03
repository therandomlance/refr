"""Tests for ml/tagmath.py (no model, numpy only).
Run: ml/.venv/bin/python -m unittest discover -s ml/tests"""
import os
import sys
import unittest

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import tagmath  # noqa: E402


class TagMathTest(unittest.TestCase):
    def test_sibling_negatives_exclude_positives(self):
        rng = np.random.default_rng(1)
        out = tagmath.sibling_negatives(np.arange(10), np.array([2, 3]), 100, rng)
        self.assertEqual(list(out), [0, 1, 4, 5, 6, 7, 8, 9])
        self.assertEqual(len(tagmath.sibling_negatives(np.arange(1000), np.array([]), 50, rng)), 50)

    def test_seed_is_stable(self):
        self.assertEqual(tagmath.seed_for("a/b"), tagmath.seed_for("a/b"))

    def test_disjoint_tagged_rows_skips_ancestors_and_descendants(self):
        direct = {
            "artwork": np.array([0, 1]),                    # bare ancestor -> excluded
            "artwork/fanart": np.array([2]),                # bare parent -> excluded
            "artwork/fanart/warframe": np.array([3]),       # self -> excluded
            "artwork/fanart/warframe/ivara": np.array([4]), # descendant -> excluded
            "artwork/fanart/pokemon": np.array([5, 6]),     # sibling -> included unless excluded
            "camera photo": np.array([6, 7, 8]),            # disjoint root -> included
        }
        out = tagmath.disjoint_tagged_rows(
            direct,
            "artwork/fanart/warframe",
            exclude_rows=np.array([3, 4, 5], dtype=np.int64),
        )
        self.assertEqual(list(out), [6, 7, 8])

    def test_training_sample_weights_balance_and_denial_budget(self):
        # 10 denials should receive the full capped budget (0.20), not be drowned by 3000 other negatives
        sw = tagmath.training_sample_weights(
            n_pos=50, n_deny=10, n_sib=1000, n_tagged=3000, n_fallback=0,
            deny_weight_per=0.025, deny_weight_cap=0.20, sibling_share=0.45,
        )
        self.assertEqual(len(sw), 50 + 10 + 1000 + 3000)
        self.assertAlmostEqual(float(sw[:50].sum()), 0.5, places=5)
        self.assertAlmostEqual(float(sw[50:60].sum()), 0.20, places=5)
        self.assertAlmostEqual(float(sw[60:1060].sum()), 0.30 * 0.45, places=5)
        self.assertAlmostEqual(float(sw[1060:].sum()), 0.30 * 0.55, places=5)
        self.assertAlmostEqual(float(sw.sum()), 1.0, places=5)

    def test_training_sample_weights_edge_cases(self):
        # Denials only (no siblings/tagged/fallback)
        sw = tagmath.training_sample_weights(n_pos=10, n_deny=4, n_sib=0, n_tagged=0, n_fallback=0)
        self.assertAlmostEqual(float(sw[:10].sum()), 0.5, places=5)
        self.assertAlmostEqual(float(sw[10:].sum()), 0.5, places=5)
        # Small denial count scales linearly below cap
        sw2 = tagmath.training_sample_weights(
            n_pos=10, n_deny=2, n_sib=0, n_tagged=100, n_fallback=0,
            deny_weight_per=0.025, deny_weight_cap=0.20,
        )
        self.assertAlmostEqual(float(sw2[10:12].sum()), 0.05, places=5)
        self.assertAlmostEqual(float(sw2[12:].sum()), 0.45, places=5)


if __name__ == "__main__":
    unittest.main()
