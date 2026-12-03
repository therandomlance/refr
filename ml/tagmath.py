"""Model-free numpy helpers for classifier sampling and weighting.

Kept separate from server.py (which imports torch/open_clip at module load) so
it can be unit-tested with synthetic vectors: `python -m unittest discover -s ml/tests`.
"""
from __future__ import annotations

import zlib

import numpy as np


def seed_for(name: str) -> int:
    return zlib.crc32(name.encode())


def ancestors(name: str) -> list[str]:
    parts = name.split("/")
    return ["/".join(parts[: i + 1]) for i in range(len(parts))]


def sample_rows(pool: np.ndarray, limit: int, rng: np.random.Generator) -> np.ndarray:
    """Sample up to `limit` unique row indices without replacement, sorted."""
    if limit <= 0 or len(pool) == 0:
        return np.zeros(0, dtype=np.int64)
    if len(pool) > limit:
        return np.sort(rng.choice(pool, limit, replace=False)).astype(np.int64)
    return np.sort(pool).astype(np.int64)


def sibling_negatives(
    sibling_rows: np.ndarray, pos_rows: np.ndarray, limit: int, rng: np.random.Generator
) -> np.ndarray:
    """Hard negatives for /train: files tagged with a sibling subtree that aren't positives."""
    cand = np.setdiff1d(sibling_rows, pos_rows)
    return sample_rows(cand, limit, rng)


def disjoint_tagged_rows(
    direct_rows: dict[str, np.ndarray],
    tag: str,
    exclude_rows: np.ndarray,
) -> np.ndarray:
    """Visible files carrying any tag outside `tag`'s ancestry and descendants.

    Bare-ancestor files (e.g. `artwork/fanart` when training `artwork/fanart/warframe`)
    are intentionally excluded so uncategorized parent-level images aren't treated as
    hard negatives for their own children.
    """
    anc = set(ancestors(tag))
    prefix = tag + "/"
    parts = [
        rows
        for name, rows in direct_rows.items()
        if len(rows) > 0 and name not in anc and not name.startswith(prefix)
    ]
    if not parts:
        return np.zeros(0, dtype=np.int64)
    combined = np.unique(np.concatenate(parts))
    return np.setdiff1d(combined, exclude_rows).astype(np.int64)


def training_sample_weights(
    n_pos: int,
    n_deny: int,
    n_sib: int,
    n_tagged: int,
    n_fallback: int,
    *,
    deny_weight_per: float = 0.025,
    deny_weight_cap: float = 0.20,
    sibling_share: float = 0.45,
    fallback_share: float = 0.15,
) -> np.ndarray:
    """Balanced class weights (0.5 positives, 0.5 negatives) with a dedicated
    negative-weight budget for manual denials so they aren't drowned out by
    thousands of other negatives."""
    pos_w = np.full(n_pos, 0.5 / n_pos, dtype=np.float32)

    other_total = n_sib + n_tagged + n_fallback
    if n_deny > 0 and other_total == 0:
        deny_budget = 0.5
    elif n_deny > 0:
        deny_budget = min(deny_weight_cap, deny_weight_per * n_deny)
    else:
        deny_budget = 0.0

    rem = 0.5 - deny_budget
    shares = (
        sibling_share if n_sib > 0 else 0.0,
        (1.0 - sibling_share) if n_tagged > 0 else 0.0,
        fallback_share if n_fallback > 0 else 0.0,
    )
    share_sum = sum(shares)

    parts = [pos_w]
    if n_deny > 0:
        parts.append(np.full(n_deny, deny_budget / n_deny, dtype=np.float32))
    if n_sib > 0:
        parts.append(np.full(n_sib, (rem * shares[0] / share_sum) / n_sib, dtype=np.float32))
    if n_tagged > 0:
        parts.append(np.full(n_tagged, (rem * shares[1] / share_sum) / n_tagged, dtype=np.float32))
    if n_fallback > 0:
        parts.append(np.full(n_fallback, (rem * shares[2] / share_sum) / n_fallback, dtype=np.float32))
    return np.concatenate(parts)
