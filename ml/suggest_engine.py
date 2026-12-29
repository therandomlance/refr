"""Production suggestion engine for refr's Option 2b ('local') and Option 3 ('graph').

Strictly content- and user-agnostic. Designed for CPU-only production servers:
  - GeometryCache: Mode-B algebraic ZCA folding (+~9 MB RAM, zero second 638 MB matrix)
  - PerTagM5Cache: 2-stage mid-rank hard-negative PU LogReg with asymmetric denial margin
    (instant ~100ms per-tag retrain on tag/denial edits; works down to 1 positive)
  - SharedMTLManager: single shared residual MLP (D -> 512 -> n_tags) trained in a
    background thread (pinned to <=4 CPU threads for optimal throughput), persisted to disk,
    serving cached fp16 logits in <1 ms/tag and sub-ms Image -> Tag scoring
  - Local Polish (Option 2b): on-the-fly ZCA transform of top-8k candidates + multi-scale
    Soft-kNN (<=128 spherical k-means centroids) + margin-shielded local denial carving
  - Neighbor Graph Diffusion (Option 3): loads EVoC's exported kNN graph (ml-knn-graph.npz)
    for 1-step row-stochastic smoothing + signed Personalized PageRank
"""
from __future__ import annotations

from collections import OrderedDict
import hashlib
import json
import os
from pathlib import Path
import threading
import time
from typing import Any, Callable

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

import tagmath


def unit_vec(v: np.ndarray) -> np.ndarray:
    n = float(np.linalg.norm(v))
    return (v / n).astype(np.float32) if n > 1e-12 else np.zeros_like(v, dtype=np.float32)


def unit_rows(x: np.ndarray) -> np.ndarray:
    n = np.linalg.norm(x, axis=1, keepdims=True)
    return (x / np.maximum(n, 1e-12)).astype(np.float32)


def zscore(x: np.ndarray) -> np.ndarray:
    mu = float(x.mean())
    sd = float(x.std())
    if sd < 1e-8:
        return np.zeros_like(x, dtype=np.float32)
    return ((x - mu) / sd).astype(np.float32)


def spherical_kmeans(x: np.ndarray, k: int, rng: np.random.Generator, iters: int = 10) -> np.ndarray:
    """Fast k-means++ on L2-normalized rows. Returns (K, D) float32 unit centroids."""
    m, d = x.shape
    k = min(k, m)
    if k <= 1:
        return unit_vec(x.mean(axis=0))[None, :]
    centers = np.empty((k, d), dtype=np.float32)
    centers[0] = x[int(rng.integers(0, m))]
    min_dist = np.maximum(0.0, 1.0 - x @ centers[0])
    for c in range(1, k):
        s = float(min_dist.sum())
        if s <= 1e-12:
            centers[c] = x[int(rng.integers(0, m))]
        else:
            centers[c] = x[int(rng.choice(m, p=min_dist / s))]
        min_dist = np.minimum(min_dist, np.maximum(0.0, 1.0 - x @ centers[c]))
    labels = np.zeros(m, dtype=np.int64)
    for _ in range(iters):
        nl = np.argmax(x @ centers.T, axis=1)
        if np.array_equal(nl, labels):
            break
        labels = nl
        for c in range(k):
            mask = labels == c
            centers[c] = unit_vec(x[mask].mean(axis=0)) if np.any(mask) else x[int(rng.integers(0, m))]
    return centers


def _rows_hash(rows: np.ndarray) -> bytes:
    if len(rows) == 0:
        return b""
    return hashlib.blake2b(rows.tobytes(), digest_size=8).digest()


def _stamp_base_gen(stamp: Any) -> Any:
    """Extract the full-reload generation from a 3-tuple KnnCache stamp (count, mx, base_gen)."""
    if isinstance(stamp, tuple) and len(stamp) >= 3:
        return stamp[2]
    return None


def _is_under(tag: str, prefix: str) -> bool:
    return tag == prefix or tag.startswith(prefix + "/")


class TagRulesReader:
    """Reads hard mutual-exclusivity sets from tag-rules.json, cached by file mtime+size."""

    def __init__(self, path: Path):
        self.path = path
        self._lock = threading.Lock()
        self._stat_key: tuple[int, int] | None = None
        self._hard_sets: tuple[tuple[str, ...], ...] = ()

    def hard_exclusivities(self) -> tuple[tuple[str, ...], ...]:
        try:
            st = self.path.stat()
            key = (st.st_mtime_ns, st.st_size)
        except OSError:
            with self._lock:
                self._stat_key = None
                self._hard_sets = ()
            return ()
        with self._lock:
            if key == self._stat_key:
                return self._hard_sets
            try:
                raw = json.loads(self.path.read_text("utf-8"))
            except Exception:
                return self._hard_sets
            sets: list[tuple[str, ...]] = []
            for rule in (raw.get("exclusivities") if isinstance(raw, dict) else None) or []:
                if not isinstance(rule, dict) or rule.get("mode") != "hard":
                    continue
                tags = sorted({
                    "/".join(part for part in str(t).strip().lower().split("/") if part)
                    for t in (rule.get("tags") or [])
                    if isinstance(t, str)
                } - {""})
                if len(tags) >= 2:
                    sets.append(tuple(tags))
            sets.sort()
            self._stat_key = key
            self._hard_sets = tuple(sets)
            return self._hard_sets


def hard_exclusive_peer_rows(tag: str, mem: Any) -> np.ndarray:
    """Sorted unique matrix rows carrying any tag hard-exclusive with `tag`
    (including subtags), excluding rows already carrying `tag` or hidden duplicates."""
    hard_sets = getattr(mem, "hard_exclusivities", ()) or ()
    if not hard_sets:
        return np.zeros(0, dtype=np.int64)
    peers: set[str] = set()
    for group in hard_sets:
        if len(group) < 2:
            continue
        for member in group:
            if _is_under(tag, member):
                for other in group:
                    if other != member:
                        peers.add(other)
    if not peers:
        return np.zeros(0, dtype=np.int64)
    parts = [mem.of(p) for p in sorted(peers)]
    parts = [p for p in parts if len(p)]
    if not parts:
        return np.zeros(0, dtype=np.int64)
    union = np.unique(np.concatenate(parts))
    pos = mem.of(tag)
    if len(pos):
        union = np.setdiff1d(union, pos, assume_unique=True)
    if len(mem.hidden_rows):
        union = np.setdiff1d(union, mem.hidden_rows, assume_unique=True)
    return union


def resolve_scope_rows(tag: str, scope: str, mem: Any) -> tuple[np.ndarray | None, str | None, bool]:
    """Resolve a suggestion scope directly from an in-RAM MembershipSnapshot.
    Returns (include_rows, exclude_tag, empty_result).
      - include_rows: sorted int64 array of allowed matrix rows, or None for full catalog.
      - exclude_tag: tag name whose rows (and descendants) should be masked out, or None.
      - empty_result: True when the scope is inapplicable/empty for `tag` (short-circuit [])."""
    slash = tag.rfind("/")
    parent = None if slash <= 0 else tag[:slash]
    root = tag.split("/", 1)[0]

    if scope == "global":
        return None, tag, False
    if scope == "excludeRoot":
        if root == tag:
            return None, None, True
        return None, root, False
    if scope == "excludeParent":
        if parent is None:
            return None, None, True
        return None, parent, False
    if scope == "withinParent":
        if parent is None:
            return None, None, True
        bare = mem.direct_rows.get(parent)
        if bare is None or len(bare) == 0:
            return None, None, True
        prefix = parent + "/"
        child_parts = [r for k, r in mem.direct_rows.items() if k.startswith(prefix) and len(r)]
        if child_parts:
            children = np.unique(np.concatenate(child_parts))
            allowed = np.setdiff1d(bare, children, assume_unique=True)
        else:
            allowed = bare
        if len(allowed) == 0:
            return None, None, True
        return allowed, None, False
    if scope == "siblings":
        if parent is None:
            return None, None, True
        parent_prefix = parent + "/"
        tag_prefix = tag + "/"
        sib_parts = [
            r
            for k, r in mem.direct_rows.items()
            if k.startswith(parent_prefix) and k != tag and not k.startswith(tag_prefix) and len(r)
        ]
        if not sib_parts:
            return None, None, True
        sib_union = np.unique(np.concatenate(sib_parts))
        own = mem.of(tag)
        allowed = np.setdiff1d(sib_union, own, assume_unique=True) if len(own) else sib_union
        if len(allowed) == 0:
            return None, None, True
        return allowed, tag, False
    return None, None, False


# ------------------------------------------------------------------ Unsupervised Geometry Cache


class GeometrySnapshot:
    def __init__(
        self,
        stamp: Any,
        n: int,
        d: int,
        mu: np.ndarray,
        W_zca: np.ndarray,
        W_mtl: np.ndarray,
        inv_norm: np.ndarray,
        mu_Z: np.ndarray,
        S_Z: np.ndarray,
        hub_raw: np.ndarray,
        hub_z: np.ndarray,
        *,
        base_stamp: Any = None,
        base_n: int | None = None,
        base_gen: Any = None,
        Z_bg: np.ndarray | None = None,
        k_hub: int = 1,
    ):
        self.stamp = stamp
        self.base_stamp = stamp if base_stamp is None else base_stamp
        self.base_n = n if base_n is None else base_n
        self.base_gen = base_gen
        self.n = n
        self.d = d
        self.mu = mu
        self.W_zca = W_zca
        self.W_mtl = W_mtl
        self.inv_norm = inv_norm
        self.mu_Z = mu_Z
        self.S_Z = S_Z
        self.hub_raw = hub_raw
        self.hub_z = hub_z
        self.Z_bg = Z_bg
        self.k_hub = k_hub

    def transform_zca(self, X_sub: np.ndarray) -> np.ndarray:
        if X_sub.shape[0] == 0:
            return np.zeros((0, self.d), dtype=np.float32)
        return unit_rows((X_sub - self.mu[None, :]) @ self.W_zca.T)

    def transform_mtl(self, X_sub: np.ndarray) -> np.ndarray:
        if X_sub.shape[0] == 0:
            return np.zeros((0, self.d), dtype=np.float32)
        return unit_rows((X_sub - self.mu[None, :]) @ self.W_mtl.T)

    def dot_z(self, mat: np.ndarray, w_z: np.ndarray) -> np.ndarray:
        """Mode-B algebraic folding: Z @ w_z == (mat @ w_orig + c0) * inv_norm."""
        w_orig = (self.W_zca.T @ w_z).astype(np.float32)
        c0 = -float(self.mu @ w_orig)
        return ((mat @ w_orig) + c0) * self.inv_norm


class GeometryCache:
    """Computes global mean, shrinkage ZCA & MTL whitening matrices, Mode-B inv_norm,
    exact catalog Z-space covariance, and CSLS hubness in bounded chunked RAM.
    Incrementally extends inv_norm/hub_raw when new embeddings are appended (<2% drift)
    so embedding batches never trigger multi-second full rebuilds on the request path."""

    def __init__(self, lam_zca: float = 3e-3, lam_mtl: float = 0.50, drift_ratio: float = 0.02):
        self.lam_zca = lam_zca
        self.lam_mtl = lam_mtl
        self.drift_ratio = drift_ratio
        self._lock = threading.Lock()
        self._snap: GeometrySnapshot | None = None

    def get(self, mat: np.ndarray, stamp: Any) -> GeometrySnapshot:
        snap = self._snap
        if snap is not None and snap.stamp == stamp and snap.n == len(mat):
            return snap
        with self._lock:
            snap = self._snap
            if snap is not None and snap.stamp == stamp and snap.n == len(mat):
                return snap
            base_gen = _stamp_base_gen(stamp)
            if (
                snap is not None
                and base_gen is not None
                and snap.base_gen == base_gen
                and snap.Z_bg is not None
                and mat.ndim == 2
                and mat.shape[1] == snap.d
                and len(mat) > snap.n
                and (len(mat) - snap.base_n) <= max(64, int(snap.base_n * self.drift_ratio))
            ):
                snap = self._extend_incremental(snap, mat, stamp)
                self._snap = snap
                return snap
            snap = self._build(mat, stamp)
            self._snap = snap
            return snap

    def _extend_incremental(self, snap: GeometrySnapshot, mat: np.ndarray, stamp: Any) -> GeometrySnapshot:
        old_n = snap.n
        n = len(mat)
        delta = n - old_n
        chunk = 16384
        inv_new = np.empty(delta, dtype=np.float32)
        hub_new = np.empty(delta, dtype=np.float32)
        Z_bg = snap.Z_bg
        assert Z_bg is not None
        n_bg = Z_bg.shape[0]
        k_hub = snap.k_hub

        for off in range(0, delta, chunk):
            end = min(delta, off + chunk)
            zb = (mat[old_n + off : old_n + end] - snap.mu[None, :]) @ snap.W_zca.T
            norms = np.linalg.norm(zb, axis=1)
            inv_b = (1.0 / np.maximum(norms, 1e-12)).astype(np.float32)
            inv_new[off:end] = inv_b
            zb *= inv_b[:, None]
            if n_bg <= 1:
                hub_new[off:end] = 0.0
            else:
                sims = zb @ Z_bg.T
                if k_hub >= sims.shape[1]:
                    hub_new[off:end] = sims.mean(axis=1)
                else:
                    part = np.partition(sims, -k_hub, axis=1)[:, -k_hub:]
                    hub_new[off:end] = part.mean(axis=1)

        inv_norm = np.concatenate([snap.inv_norm, inv_new])
        hub_raw = np.concatenate([snap.hub_raw, hub_new])
        hub_z = zscore(hub_raw)
        return GeometrySnapshot(
            stamp,
            n,
            snap.d,
            snap.mu,
            snap.W_zca,
            snap.W_mtl,
            inv_norm,
            snap.mu_Z,
            snap.S_Z,
            hub_raw,
            hub_z,
            base_stamp=snap.base_stamp,
            base_n=snap.base_n,
            base_gen=snap.base_gen,
            Z_bg=Z_bg,
            k_hub=k_hub,
        )

    def _build(self, mat: np.ndarray, stamp: Any) -> GeometrySnapshot:
        n, d = mat.shape
        base_gen = _stamp_base_gen(stamp)
        if n == 0 or d == 0:
            eye = np.eye(d, dtype=np.float32)
            z0 = np.zeros(0, dtype=np.float32)
            return GeometrySnapshot(
                stamp, n, d, np.zeros(d, dtype=np.float32), eye, eye, z0,
                np.zeros(d, dtype=np.float32), np.zeros((d, d), dtype=np.float32), z0, z0,
                base_stamp=stamp, base_n=n, base_gen=base_gen, Z_bg=None, k_hub=1,
            )

        # Pass 1: exact mean & covariance in chunks (avoids allocating a full (N, D) copy)
        chunk = 16384
        mu64 = np.zeros(d, dtype=np.float64)
        for i in range(0, n, chunk):
            mu64 += mat[i : i + chunk].sum(axis=0, dtype=np.float64)
        mu = (mu64 / float(n)).astype(np.float32)

        cov = np.zeros((d, d), dtype=np.float64)
        for i in range(0, n, chunk):
            sub = mat[i : i + chunk] - mu[None, :]
            cov += sub.T @ sub
        cov /= float(max(1, n))

        eigvals, eigvecs = np.linalg.eigh(cov)
        eigvals = np.maximum(eigvals, 1e-9)
        W_zca = ((eigvecs * (1.0 / np.sqrt(eigvals + self.lam_zca))[None, :]) @ eigvecs.T).astype(np.float32)
        W_mtl = ((eigvecs * (1.0 / np.sqrt(eigvals + self.lam_mtl))[None, :]) @ eigvecs.T).astype(np.float32)

        # Pass 2: Mode-B inv_norm + exact catalog Z-space mean/second-moment + CSLS background sample
        rng = np.random.default_rng(123)
        n_bg = min(10000, n)
        bg_idx = rng.choice(n, n_bg, replace=False) if n > n_bg else np.arange(n, dtype=np.int64)
        Z_bg = unit_rows((mat[bg_idx] - mu[None, :]) @ W_zca.T)
        k_hub = min(20, max(1, n_bg - 1)) if n_bg > 1 else 1

        inv_norm = np.empty(n, dtype=np.float32)
        hub_raw = np.empty(n, dtype=np.float32)
        sum_z = np.zeros(d, dtype=np.float64)
        xxt_z = np.zeros((d, d), dtype=np.float64)

        for i in range(0, n, chunk):
            end = min(n, i + chunk)
            zb = (mat[i:end] - mu[None, :]) @ W_zca.T
            norms = np.linalg.norm(zb, axis=1)
            inv_b = (1.0 / np.maximum(norms, 1e-12)).astype(np.float32)
            inv_norm[i:end] = inv_b
            zb *= inv_b[:, None]
            sum_z += zb.sum(axis=0, dtype=np.float64)
            xxt_z += zb.T @ zb
            if n_bg <= 1:
                hub_raw[i:end] = 0.0
            else:
                sims = zb @ Z_bg.T
                if k_hub >= sims.shape[1]:
                    hub_raw[i:end] = sims.mean(axis=1)
                else:
                    part = np.partition(sims, -k_hub, axis=1)[:, -k_hub:]
                    hub_raw[i:end] = part.mean(axis=1)

        mu_Z = (sum_z / float(n)).astype(np.float32)
        S_Z = (xxt_z / float(n) - np.outer(mu_Z.astype(np.float64), mu_Z.astype(np.float64))).astype(np.float32)
        hub_z = zscore(hub_raw)
        return GeometrySnapshot(
            stamp, n, d, mu, W_zca, W_mtl, inv_norm, mu_Z, S_Z, hub_raw, hub_z,
            base_stamp=stamp, base_n=n, base_gen=base_gen, Z_bg=Z_bg, k_hub=k_hub,
        )


# ------------------------------------------------------------------ Per-Tag Mode-B M5 Cache


class M5Model:
    __slots__ = ("w_z", "b_z", "w_z_unit", "n_pos")

    def __init__(self, w_z: np.ndarray, b_z: float, n_pos: int):
        self.w_z = w_z
        self.b_z = b_z
        self.w_z_unit = unit_vec(w_z)
        self.n_pos = n_pos


class PerTagM5Cache:
    """LRU-cached per-tag Mode-B ZCA 2-stage mid-rank HN PU LogReg.
    Keyed on the tag's own positive/denial/hidden rows (not global FileTag stamp)
    with single-flight deduplication so unrelated tag edits never bust this tag's cache."""

    def __init__(self, max_entries: int = 512):
        self._max = max_entries
        self._lock = threading.Lock()
        self._cache: OrderedDict[tuple, M5Model] = OrderedDict()
        self._inflight: dict[tuple, threading.Event] = {}

    def clear(self) -> None:
        with self._lock:
            self._cache.clear()

    def get_or_fit(
        self,
        tag: str,
        mat: np.ndarray,
        geom: GeometrySnapshot,
        pos_rows: np.ndarray,
        deny_rows: np.ndarray,
        hidden_rows: np.ndarray,
        mem_stamp: Any = None,
        excl_neg_rows: np.ndarray | None = None,
    ) -> M5Model | None:
        if len(pos_rows) == 0 or geom.n == 0:
            return None
        excl_arr = excl_neg_rows if excl_neg_rows is not None else np.zeros(0, dtype=np.int64)
        key = (
            tag,
            geom.base_stamp,
            _rows_hash(pos_rows),
            _rows_hash(deny_rows),
            _rows_hash(excl_arr),
            _rows_hash(hidden_rows),
        )
        while True:
            with self._lock:
                hit = self._cache.get(key)
                if hit is not None:
                    self._cache.move_to_end(key)
                    return hit
                waiter = self._inflight.get(key)
                if waiter is None:
                    event = threading.Event()
                    self._inflight[key] = event
                    break
            waiter.wait()

        try:
            model = fit_m5_model(tag, mat, geom, pos_rows, deny_rows, hidden_rows, excl_neg_rows=excl_arr)
            with self._lock:
                self._cache[key] = model
                self._cache.move_to_end(key)
                while len(self._cache) > self._max:
                    self._cache.popitem(last=False)
            return model
        finally:
            with self._lock:
                ev = self._inflight.pop(key, None)
            if ev is not None:
                ev.set()


class TagScoreCache:
    """LRU cache of pre-mask (N,) float32 suggestion score vectors with single-flight dedup.
    Allows scope switches and pagination on the same tag to reuse Stage-1 + Stage-2 scores
    in <1 ms without re-running M5 scoring, local polish, or graph diffusion."""

    def __init__(self, max_entries: int = 32):
        self._max = max_entries
        self._lock = threading.Lock()
        self._cache: OrderedDict[tuple, np.ndarray] = OrderedDict()
        self._inflight: dict[tuple, threading.Event] = {}

    def clear(self) -> None:
        with self._lock:
            self._cache.clear()

    def get_or_compute(self, key: tuple, compute_fn: Callable[[], np.ndarray]) -> np.ndarray:
        while True:
            with self._lock:
                hit = self._cache.get(key)
                if hit is not None:
                    self._cache.move_to_end(key)
                    return hit
                waiter = self._inflight.get(key)
                if waiter is None:
                    event = threading.Event()
                    self._inflight[key] = event
                    break
            waiter.wait()

        try:
            scores = compute_fn()
            with self._lock:
                self._cache[key] = scores
                self._cache.move_to_end(key)
                while len(self._cache) > self._max:
                    self._cache.popitem(last=False)
            return scores
        finally:
            with self._lock:
                ev = self._inflight.pop(key, None)
            if ev is not None:
                ev.set()


def fit_m5_model(
    tag: str,
    mat: np.ndarray,
    geom: GeometrySnapshot,
    pos_rows: np.ndarray,
    deny_rows: np.ndarray,
    hidden_rows: np.ndarray,
    *,
    excl_neg_rows: np.ndarray | None = None,
    lam_stage1: float = 0.20,
    l2_lr: float = 1.5e-2,
    m_deny: float = 1.0,
    dcap: float = 0.12,
    wh_hn: float = 0.20,
    wh_excl: float = 0.40,
) -> M5Model:
    """Fit Mode-B ZCA 2-stage mid-rank HN Newton/L-BFGS PU LogReg for one tag,
    optionally incorporating confirmed hard-exclusivity negatives."""
    n = geom.n
    d = geom.d
    n_pos = len(pos_rows)
    rng = np.random.default_rng(tagmath.seed_for("m5:" + tag))

    pos_tr = tagmath.sample_rows(pos_rows, 2000, rng)
    Zp = geom.transform_zca(mat[pos_tr])
    mu_p = Zp.mean(axis=0).astype(np.float32)

    # Stage 1: exact closed-form full-catalog Fisher/Ridge LDA in ZCA space
    if len(pos_tr) >= 2:
        Zpc = Zp - mu_p[None, :]
        Sp = (Zpc.T @ Zpc) / float(len(pos_tr))
    else:
        Sp = np.zeros((d, d), dtype=np.float32)
    lam1 = 0.40 if n_pos < 5 else lam_stage1
    A = 0.5 * Sp + 0.5 * geom.S_Z + lam1 * np.eye(d, dtype=np.float32)
    rhs = (mu_p - geom.mu_Z).astype(np.float32)
    w1 = np.linalg.solve(A, rhs).astype(np.float32)
    w1_u = unit_vec(w1)

    excl_rows = np.zeros(0, dtype=np.int64)
    if excl_neg_rows is not None and len(excl_neg_rows):
        excl_rows = np.setdiff1d(excl_neg_rows, pos_rows, assume_unique=True)
        if len(deny_rows):
            excl_rows = np.setdiff1d(excl_rows, deny_rows, assume_unique=True)
        if len(hidden_rows):
            excl_rows = np.setdiff1d(excl_rows, hidden_rows, assume_unique=True)

    # Tiny library or < 3 positives with no confirmed negatives -> closed-form Stage 1 is already optimal
    blocked = np.zeros(n, dtype=bool)
    blocked[pos_rows] = True
    if len(deny_rows):
        blocked[deny_rows] = True
    if len(excl_rows):
        blocked[excl_rows] = True
    if len(hidden_rows):
        blocked[hidden_rows] = True
    bg_pool = np.flatnonzero(~blocked)
    if (n_pos < 3 and len(deny_rows) == 0 and len(excl_rows) < 5) or len(bg_pool) + len(deny_rows) + len(excl_rows) == 0:
        return M5Model(w1, 0.0, n_pos)

    s1_full: np.ndarray | None = None
    if len(bg_pool) >= 40 or len(excl_rows) > 2000:
        s1_full = geom.dot_z(mat, w1_u)

    # Confirmed hard-exclusivity negatives: keep all if <= 2000, else 1200 hardest boundary + 800 diverse
    excl_sel = excl_rows
    if len(excl_rows) > 2000:
        assert s1_full is not None
        s1_e = s1_full[excl_rows]
        n_hard_e = 1200
        hard_idx = np.argpartition(-s1_e, n_hard_e - 1)[:n_hard_e]
        hard_mask = np.zeros(len(excl_rows), dtype=bool)
        hard_mask[hard_idx] = True
        rest_e = excl_rows[~hard_mask]
        div_e = tagmath.sample_rows(rest_e, 800, rng)
        excl_sel = np.concatenate([excl_rows[hard_idx], div_e]).astype(np.int64)

    # Mid-rank hard-negative mining (skip top K_skip suspected unlabeled positives!)
    hn = np.zeros(0, dtype=np.int64)
    if len(bg_pool) >= 40:
        assert s1_full is not None
        s1 = s1_full.copy()
        s1[blocked] = -np.inf
        avail = len(bg_pool)
        k_skip = int(np.clip(4 * n_pos, min(350, avail // 4), min(8000, avail // 2)))
        n_hn = min(2000, max(0, avail - k_skip))
        if n_hn > 0:
            top_need = min(k_skip + n_hn, n - 1)
            top_idx = np.argpartition(-s1, top_need)[:top_need]
            top_idx = top_idx[np.argsort(-s1[top_idx])]
            hn_cand = top_idx[k_skip : k_skip + n_hn]
            hn = hn_cand[np.isfinite(s1[hn_cand])].astype(np.int64)

    if len(hn):
        blocked[hn] = True
        bg_pool = np.flatnonzero(~blocked)
    bg = tagmath.sample_rows(bg_pool, 3000, rng)

    # Stage 2: Balanced PU Logistic Regression with confirmed exclusive negatives & asymmetric margin on denials
    X_parts = [Zp]
    y_parts = [np.ones(len(pos_tr), dtype=np.float32)]
    m_parts = [np.zeros(len(pos_tr), dtype=np.float32)]
    sw_parts = [np.full(len(pos_tr), 0.5 / len(pos_tr), dtype=np.float32)]

    n_d = len(deny_rows)
    n_e = len(excl_sel)
    n_h = len(hn)
    n_b = len(bg)
    other_neg = n_e + n_h + n_b
    if n_d > 0 and other_neg == 0:
        d_budget = 0.5
    elif n_d > 0:
        d_budget = min(dcap, 0.02 * n_d)
    else:
        d_budget = 0.0
    rem = 0.5 - d_budget

    unlabeled_neg = n_h + n_b
    if n_e > 0 and unlabeled_neg == 0:
        e_budget = rem
    elif n_e > 0:
        e_budget = rem * min(wh_excl, 0.02 * n_e)
    else:
        e_budget = 0.0
    rem_u = rem - e_budget

    w_h_share = wh_hn if n_h > 0 else 0.0
    w_b_share = (1.0 - wh_hn) if n_b > 0 else 0.0
    w_sum = w_h_share + w_b_share

    if n_h > 0 and w_sum > 0:
        X_parts.append(geom.transform_zca(mat[hn]))
        y_parts.append(np.full(n_h, 0.02, dtype=np.float32))
        m_parts.append(np.zeros(n_h, dtype=np.float32))
        sw_parts.append(np.full(n_h, (rem_u * w_h_share / w_sum) / n_h, dtype=np.float32))
    if n_b > 0 and w_sum > 0:
        X_parts.append(geom.transform_zca(mat[bg]))
        y_parts.append(np.full(n_b, 0.02, dtype=np.float32))
        m_parts.append(np.zeros(n_b, dtype=np.float32))
        sw_parts.append(np.full(n_b, (rem_u * w_b_share / w_sum) / n_b, dtype=np.float32))
    if n_e > 0 and e_budget > 0:
        X_parts.append(geom.transform_zca(mat[excl_sel]))
        y_parts.append(np.zeros(n_e, dtype=np.float32))
        m_parts.append(np.zeros(n_e, dtype=np.float32))
        sw_parts.append(np.full(n_e, e_budget / n_e, dtype=np.float32))
    if n_d > 0:
        X_parts.append(geom.transform_zca(mat[deny_rows]))
        y_parts.append(np.zeros(n_d, dtype=np.float32))
        m_parts.append(np.full(n_d, m_deny, dtype=np.float32))
        sw_parts.append(np.full(n_d, d_budget / n_d, dtype=np.float32))

    X_np = np.vstack(X_parts).astype(np.float32, copy=False)
    Y_np = np.concatenate(y_parts).astype(np.float64, copy=False)
    MARG_np = np.concatenate(m_parts).astype(np.float64, copy=False)
    SW_np = np.concatenate(sw_parts).astype(np.float64, copy=False)

    l2_eff = l2_lr * (2.0 if n_pos < 10 else 1.0)
    try:
        from scipy.optimize import minimize

        def obj_grad(params: np.ndarray) -> tuple[float, np.ndarray]:
            w_f32 = params[:-1].astype(np.float32)
            b_val = float(params[-1])
            logits = (X_np @ w_f32).astype(np.float64) + b_val + MARG_np
            # Numerically stable BCE with logits: max(z, 0) - z*y + log1p(exp(-|z|))
            loss_vec = np.maximum(logits, 0.0) - logits * Y_np + np.log1p(np.exp(-np.abs(logits)))
            loss = float(np.dot(SW_np, loss_vec) + 0.5 * l2_eff * np.dot(params[:-1], params[:-1]))
            sig = 1.0 / (1.0 + np.exp(-np.clip(logits, -30.0, 30.0)))
            diff = ((sig - Y_np) * SW_np).astype(np.float32)
            grad = np.empty(d + 1, dtype=np.float64)
            grad[:-1] = (X_np.T @ diff).astype(np.float64) + l2_eff * params[:-1]
            grad[-1] = float(diff.sum())
            return loss, grad

        res = minimize(
            obj_grad,
            np.zeros(d + 1, dtype=np.float64),
            jac=True,
            method="L-BFGS-B",
            options={"maxiter": 80},
        )
        return M5Model(res.x[:-1].astype(np.float32), float(res.x[-1]), n_pos)
    except ImportError:
        X = torch.from_numpy(X_np)
        Y = torch.from_numpy(Y_np.astype(np.float32))
        MARG = torch.from_numpy(MARG_np.astype(np.float32))
        SW = torch.from_numpy(SW_np.astype(np.float32))

        w = torch.zeros(d, dtype=torch.float32, requires_grad=True)
        b = torch.zeros(1, dtype=torch.float32, requires_grad=True)
        opt = torch.optim.LBFGS([w, b], lr=1.0, max_iter=80, line_search_fn="strong_wolfe")

        def closure():
            opt.zero_grad()
            logits = X @ w + b + MARG
            loss = (SW * F.binary_cross_entropy_with_logits(logits, Y, reduction="none")).sum()
            loss = loss + 0.5 * l2_eff * (w * w).sum()
            loss.backward()
            return loss

        with torch.enable_grad():
            opt.step(closure)
        return M5Model(w.detach().numpy().astype(np.float32), float(b.detach().item()), n_pos)


def score_m5_all(
    mat: np.ndarray,
    geom: GeometrySnapshot,
    model: M5Model | None,
    text_full: np.ndarray | None,
    text_leaf: np.ndarray | None,
) -> np.ndarray:
    """Compute full-catalog M5 score: z(visual_folded) + adaptive_text - 0.12 * hub_z."""
    if text_full is not None and text_leaf is not None:
        t_vec = unit_vec(0.75 * text_full + 0.25 * text_leaf)
    elif text_full is not None:
        t_vec = unit_vec(text_full)
    else:
        t_vec = None

    if model is None:
        if t_vec is None:
            return np.zeros(geom.n, dtype=np.float32)
        return (mat @ t_vec).astype(np.float32)

    vis = geom.dot_z(mat, model.w_z_unit)
    score = zscore(vis) - 0.12 * geom.hub_z
    if t_vec is not None:
        txt = (mat @ t_vec).astype(np.float32)
        alpha_txt = float(np.clip(0.85 / np.sqrt(max(1, model.n_pos)), 0.14, 0.30))
        score = score + alpha_txt * zscore(txt)
    return score.astype(np.float32)


# ------------------------------------------------------------------ Shared Multi-Label Residual MLP


class SharedMTLNet(nn.Module):
    def __init__(self, d_in: int, d_hid: int, n_tags: int):
        super().__init__()
        self.fc1 = nn.Linear(d_in, d_hid)
        self.ln1 = nn.LayerNorm(d_hid)
        self.drop = nn.Dropout(0.25)
        self.fc2 = nn.Linear(d_hid, n_tags)
        self.skip = nn.Linear(d_in, n_tags)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        h = self.drop(F.gelu(self.ln1(self.fc1(x))))
        return self.fc2(h) + self.skip(x)


MAX_CACHED_LOGITS_BYTES = 250 * 1024 * 1024  # cap cached fp16 logits at 250 MB


class SharedMTLManager:
    """Manages one shared residual MLP across all active tags.
    Trains in a background thread (<=4 CPU threads or CUDA), persists to disk (~5 MB),
    and caches fp16 full-catalog logits (~95 MB at 207k x 229) for <1 ms tag queries."""

    def __init__(self, persist_path: Path | None, model_id: str, device: str):
        self.persist_path = persist_path
        self.model_id = model_id
        self.device = device
        self._lock = threading.Lock()
        self._net: SharedMTLNet | None = None
        self._tags: list[str] = []
        self._tag_to_col: dict[str, int] = {}
        self._trained_stamp: Any = None
        self._logits_fp16: np.ndarray | None = None
        self._logits_matrix_stamp: Any = None
        self._logits_base_gen: Any = None
        self._logits_warming: bool = False
        self._training: bool = False
        self._last_error: str | None = None
        self._pending_rerun: bool = False
        self._pending_immediate: bool = False
        self._pending_debounce_s: float = 0.0
        self._debounce_timer: threading.Timer | None = None
        self._load_persisted()

    def _load_persisted(self) -> None:
        if self.persist_path is None or not self.persist_path.exists():
            return
        try:
            ckpt = torch.load(self.persist_path, map_location="cpu", weights_only=True)
            if ckpt.get("model_id") != self.model_id:
                return
            tags = list(ckpt["tags"])
            d_in = int(ckpt["d_in"])
            d_hid = int(ckpt["d_hid"])
            net = SharedMTLNet(d_in, d_hid, len(tags))
            net.load_state_dict(ckpt["state_dict"])
            net.eval()
            with self._lock:
                self._net = net
                self._tags = tags
                self._tag_to_col = {t: i for i, t in enumerate(tags)}
                self._trained_stamp = ckpt.get("tag_stamp")
        except Exception:
            pass

    def status(self) -> dict[str, Any]:
        with self._lock:
            return {
                "ready": self._net is not None,
                "training": self._training,
                "trainedTags": len(self._tags),
                "error": self._last_error,
            }

    def clear(self) -> None:
        with self._lock:
            if self._debounce_timer is not None:
                self._debounce_timer.cancel()
                self._debounce_timer = None
            self._net = None
            self._tags = []
            self._tag_to_col = {}
            self._trained_stamp = None
            self._logits_fp16 = None
            self._logits_matrix_stamp = None
            self._logits_base_gen = None
            self._last_error = None

    def trained_stamp_for(self, tag: str) -> Any:
        with self._lock:
            if self._net is None or tag not in self._tag_to_col:
                return None
            return self._trained_stamp

    def ensure_warm_async(
        self,
        get_snapshot: Callable[[], tuple[np.ndarray, dict, Any, Any]],
        geom_cache: GeometryCache,
        *,
        debounce_s: float = 0.0,
        current: tuple[np.ndarray, Any, Any] | None = None,
    ) -> bool:
        """Start background training if tags/embeddings changed since last train.
        When `debounce_s > 0` and a trained model already exists, waits for a quiet
        window before retraining so rapid tagging bursts don't burn CPU mid-browse.
        Returns True if training is running or was just started."""
        # Fast O(1) path for debounced warm pings (/shared/warm during active tagging):
        # reset the quiet-window timer without scanning FileTag from SQLite on the HTTP thread.
        if current is None and debounce_s > 0.0:
            with self._lock:
                if self._net is not None:
                    if self._training:
                        self._pending_rerun = True
                        self._pending_debounce_s = max(self._pending_debounce_s, debounce_s)
                        return True
                    self._schedule_debounce_locked(debounce_s, get_snapshot, geom_cache)
                    return False

        if current is not None:
            mat, mat_stamp, mem = current
        else:
            mat, _index, mat_stamp, mem = get_snapshot()
        if mat is None or len(mat) < 10:
            return False
        sig = self._membership_sig(mem, mat_stamp)
        with self._lock:
            if self._net is not None and self._trained_stamp == sig:
                return False
            if self._training:
                self._pending_rerun = True
                if debounce_s <= 0.0:
                    self._pending_immediate = True
                else:
                    self._pending_debounce_s = max(self._pending_debounce_s, debounce_s)
                return True
            if debounce_s > 0.0 and self._net is not None:
                self._schedule_debounce_locked(debounce_s, get_snapshot, geom_cache)
                return False
            if self._debounce_timer is not None:
                self._debounce_timer.cancel()
                self._debounce_timer = None
            self._training = True
            self._pending_rerun = False
            self._pending_immediate = False
            self._pending_debounce_s = 0.0
            self._last_error = None

        t = threading.Thread(
            target=self._train_worker,
            args=(get_snapshot, geom_cache),
            daemon=True,
        )
        t.start()
        return True

    def _schedule_debounce_locked(
        self,
        debounce_s: float,
        get_snapshot: Callable[[], tuple[np.ndarray, dict, Any, Any]],
        geom_cache: GeometryCache,
    ) -> None:
        if self._debounce_timer is not None:
            self._debounce_timer.cancel()
        timer = threading.Timer(
            debounce_s,
            self._on_debounce_fire,
            args=(get_snapshot, geom_cache),
        )
        timer.daemon = True
        self._debounce_timer = timer
        timer.start()

    def _on_debounce_fire(
        self,
        get_snapshot: Callable[[], tuple[np.ndarray, dict, Any, Any]],
        geom_cache: GeometryCache,
    ) -> None:
        with self._lock:
            self._debounce_timer = None
        try:
            self.ensure_warm_async(get_snapshot, geom_cache, debounce_s=0.0)
        except Exception:
            pass

    def _membership_sig(self, mem: Any, mat_stamp: Any) -> str:
        # Compact deterministic signature of active tags, counts, and hard exclusivity sets
        h = hashlib.blake2b(digest_size=16)
        h.update(f"{self.model_id}|{mat_stamp}".encode("utf-8"))
        for k in sorted(mem.rows.keys()):
            h.update(f"|{k}:{len(mem.rows[k])}".encode("utf-8"))
        for group in getattr(mem, "hard_exclusivities", ()) or ():
            h.update(f"|hx:{','.join(group)}".encode("utf-8"))
        return h.hexdigest()

    def _train_worker(
        self,
        get_snapshot: Callable[[], tuple[np.ndarray, dict, Any, Any]],
        geom_cache: GeometryCache,
    ) -> None:
        try:
            while True:
                try:
                    mat, _index, mat_stamp, mem = get_snapshot()
                    if mat is None or len(mat) < 10:
                        break
                    sig = self._membership_sig(mem, mat_stamp)
                    with self._lock:
                        if self._net is not None and self._trained_stamp == sig:
                            break
                    geom = geom_cache.get(mat, mat_stamp)
                    net, tags, logits_fp16 = self._fit_once(mat, geom, mem)
                    if net is not None:
                        with self._lock:
                            self._net = net
                            self._tags = tags
                            self._tag_to_col = {t: i for i, t in enumerate(tags)}
                            self._trained_stamp = sig
                            self._logits_fp16 = logits_fp16
                            self._logits_matrix_stamp = mat_stamp
                            self._logits_base_gen = geom.base_gen
                            self._last_error = None
                        self._save_persisted(net, tags, sig, geom.d)
                except Exception as exc:
                    with self._lock:
                        self._last_error = f"{type(exc).__name__}: {exc}"
                with self._lock:
                    if self._pending_rerun:
                        self._pending_rerun = False
                        if self._pending_immediate or self._pending_debounce_s <= 0.0:
                            self._pending_immediate = False
                            self._pending_debounce_s = 0.0
                            continue
                        delay = self._pending_debounce_s
                        self._pending_debounce_s = 0.0
                        self._schedule_debounce_locked(delay, get_snapshot, geom_cache)
                break
        finally:
            with self._lock:
                self._training = False

    def _save_persisted(self, net: SharedMTLNet, tags: list[str], sig: str, d_in: int) -> None:
        if self.persist_path is None:
            return
        try:
            self.persist_path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.persist_path.with_name(self.persist_path.name + ".tmp")
            torch.save(
                {
                    "model_id": self.model_id,
                    "tag_stamp": sig,
                    "tags": tags,
                    "d_in": d_in,
                    "d_hid": 512,
                    "state_dict": {k: v.cpu() for k, v in net.state_dict().items()},
                },
                tmp,
            )
            os.replace(tmp, self.persist_path)
        except Exception:
            pass

    def _fit_once(
        self,
        mat: np.ndarray,
        geom: GeometrySnapshot,
        mem: Any,
    ) -> tuple[SharedMTLNet | None, list[str], np.ndarray | None]:
        active_tags = sorted(k for k, r in mem.rows.items() if len(r) >= 2)
        if len(active_tags) < 2:
            return None, [], None

        n = geom.n
        d = geom.d
        n_tags = len(active_tags)
        tag_to_col = {t: i for i, t in enumerate(active_tags)}

        hidden_mask = np.zeros(n, dtype=bool)
        if len(mem.hidden_rows):
            hidden_mask[mem.hidden_rows] = True

        tagged_mask = np.zeros(n, dtype=bool)
        for rows in mem.direct_rows.values():
            if len(rows):
                tagged_mask[rows] = True
        tagged_mask &= ~hidden_mask
        lab_rows = np.flatnonzero(tagged_mask)
        if len(lab_rows) < 4:
            return None, [], None

        row_to_lab = {int(r): i for i, r in enumerate(lab_rows)}
        n_lab = len(lab_rows)
        Y = np.zeros((n_lab, n_tags), dtype=np.float32)
        M = np.ones((n_lab, n_tags), dtype=np.float32)

        desc_cols: dict[str, list[int]] = {}
        for t in active_tags:
            pref = t + "/"
            desc_cols[t] = [tag_to_col[o] for o in active_tags if o.startswith(pref)]

        for t, col in tag_to_col.items():
            for r in mem.rows[t]:
                li = row_to_lab.get(int(r))
                if li is not None:
                    Y[li, col] = 1.0

        # Bare-ancestor descendant masking (don't treat bare parent images as negatives for children)
        for direct_tag, rows in mem.direct_rows.items():
            dcols = desc_cols.get(direct_tag)
            if not dcols:
                continue
            for r in rows:
                li = row_to_lab.get(int(r))
                if li is not None and Y[li, dcols].sum() == 0:
                    M[li, dcols] = 0.0

        # Hard mutual-exclusivity training signals:
        # 1) Boost BCE negative weight on confirmed exclusive-peer pairs (including subtags)
        # 2) Build per-group softmax cross-entropy targets across competing members
        hard_sets = getattr(mem, "hard_exclusivities", ()) or ()
        excl_groups_np: list[tuple[np.ndarray, np.ndarray]] = []
        for group in hard_sets:
            if len(group) < 2:
                continue
            member_desc_cols = [
                [tag_to_col[t] for t in active_tags if _is_under(t, m)]
                for m in group
            ]
            for i_m, m_a in enumerate(group):
                rows_a = mem.of(m_a)
                if len(rows_a) == 0:
                    continue
                other_cols: list[int] = []
                for j_m, cols_b in enumerate(member_desc_cols):
                    if j_m != i_m:
                        other_cols.extend(cols_b)
                if not other_cols:
                    continue
                lab_idx = np.fromiter(
                    (row_to_lab[int(r)] for r in rows_a if int(r) in row_to_lab),
                    dtype=np.int64,
                )
                if len(lab_idx) == 0:
                    continue
                col_arr = np.array(other_cols, dtype=np.int64)
                sub_y = Y[np.ix_(lab_idx, col_arr)]
                sub_m = M[np.ix_(lab_idx, col_arr)]
                boost = (sub_y == 0.0) & (sub_m > 0.0)
                if boost.any():
                    sub_m[boost] = 2.5
                    M[np.ix_(lab_idx, col_arr)] = sub_m

            m_cols = [tag_to_col[m] for m in group if m in tag_to_col]
            if len(m_cols) >= 2:
                sub_y = Y[:, m_cols]
                exact_one = sub_y.sum(axis=1) == 1.0
                if int(exact_one.sum()) >= 2:
                    targets = np.full(n_lab, -100, dtype=np.int64)
                    targets[exact_one] = np.argmax(sub_y[exact_one], axis=1)
                    excl_groups_np.append((np.array(m_cols, dtype=np.int64), targets))

        untagged_pool = np.flatnonzero((~tagged_mask) & (~hidden_mask))
        pos_counts = np.maximum(Y.sum(axis=0), 1.0)
        pos_weight = np.clip(np.sqrt(n_lab / pos_counts), 2.0, 25.0).astype(np.float32)

        X_lab = geom.transform_mtl(mat[lab_rows])
        dev = torch.device(self.device if (self.device == "cuda" and torch.cuda.is_available()) else "cpu")

        prev_threads = torch.get_num_threads()
        if dev.type == "cpu":
            # 4 threads avoids OpenMP sync overhead on small batches (~2.7x faster than 8t on CPU)
            torch.set_num_threads(min(4, os.cpu_count() or 4))

        try:
            torch.manual_seed(42)
            rng = np.random.default_rng(42)
            net = SharedMTLNet(d, 512, n_tags).to(dev)
            opt = torch.optim.AdamW(net.parameters(), lr=2.5e-3, weight_decay=2e-2)
            epochs = 20
            sched = torch.optim.lr_scheduler.CosineAnnealingLR(opt, T_max=epochs)

            X_lab_t = torch.from_numpy(X_lab).to(dev)
            Y_t = torch.from_numpy(Y).to(dev)
            M_t = torch.from_numpy(M).to(dev)
            pw_t = torch.from_numpy(pos_weight).to(dev)
            excl_groups_t = [
                (torch.from_numpy(cols).to(dev), torch.from_numpy(tgts).to(dev))
                for cols, tgts in excl_groups_np
            ]

            bs = min(1024, max(64, n_lab))
            net.train()
            for _ in range(epochs):
                perm = torch.randperm(n_lab, device=dev)
                if len(untagged_pool) > 0:
                    n_u = min(n_lab, len(untagged_pool))
                    u_sel = rng.choice(untagged_pool, size=n_u, replace=False)
                    X_unt_ep = torch.from_numpy(geom.transform_mtl(mat[u_sel])).to(dev)
                else:
                    X_unt_ep = None

                for start in range(0, n_lab, bs):
                    idx_b = perm[start : start + bs]
                    xb = X_lab_t[idx_b]
                    yb = Y_t[idx_b]
                    mb = M_t[idx_b]

                    opt.zero_grad(set_to_none=True)
                    logits_l = net(xb)
                    loss_l = F.binary_cross_entropy_with_logits(logits_l, yb, pos_weight=pw_t, reduction="none")
                    loss = (loss_l * mb).sum() / (mb.sum() + 1e-6)

                    if excl_groups_t:
                        ce_losses = []
                        for g_cols, g_tgts in excl_groups_t:
                            tb = g_tgts[idx_b]
                            valid = tb >= 0
                            if valid.any():
                                ce_losses.append(F.cross_entropy(logits_l[valid][:, g_cols], tb[valid]))
                        if ce_losses:
                            loss = loss + 0.15 * torch.stack(ce_losses).mean()

                    if X_unt_ep is not None and start < len(X_unt_ep):
                        xu = X_unt_ep[start : start + len(idx_b)]
                        logits_u = net(xu)
                        yu = torch.full_like(logits_u, 0.005)
                        loss = loss + 0.65 * F.binary_cross_entropy_with_logits(logits_u, yu)

                    loss.backward()
                    opt.step()
                sched.step()

            net.eval()
            net_cpu = net.to("cpu")

            # Precompute fp16 logits matrix when within RAM cap (~95 MB at 207k x 229)
            logits_fp16: np.ndarray | None = None
            if n * n_tags * 2 <= MAX_CACHED_LOGITS_BYTES:
                logits_fp16 = self._compute_all_logits_fp16(net_cpu, mat, geom, dev)
            return net_cpu, active_tags, logits_fp16
        finally:
            if dev.type == "cpu":
                torch.set_num_threads(prev_threads)

    def _compute_all_logits_fp16(
        self,
        net_cpu: SharedMTLNet,
        mat: np.ndarray,
        geom: GeometrySnapshot,
        dev: torch.device,
    ) -> np.ndarray:
        return self._compute_slice_logits_fp16(net_cpu, mat, geom, dev)

    def _compute_slice_logits_fp16(
        self,
        net_cpu: SharedMTLNet,
        mat_slice: np.ndarray,
        geom: GeometrySnapshot,
        dev: torch.device,
    ) -> np.ndarray:
        m = len(mat_slice)
        n_tags = net_cpu.fc2.out_features
        out = np.empty((m, n_tags), dtype=np.float16)
        net_run = net_cpu.to(dev) if dev.type == "cuda" else net_cpu
        chunk = 8192
        with torch.inference_mode():
            for i in range(0, m, chunk):
                end = min(m, i + chunk)
                zm = geom.transform_mtl(mat_slice[i:end])
                xb = torch.from_numpy(zm).to(dev)
                lg = net_run(xb).cpu().numpy()
                out[i:end] = np.clip(lg, -60000.0, 60000.0).astype(np.float16)
        if dev.type == "cuda":
            net_cpu.to("cpu")
        return out

    def _score_single_tag_column(
        self,
        net: SharedMTLNet,
        col: int,
        mat: np.ndarray,
        geom: GeometrySnapshot,
    ) -> np.ndarray:
        out = np.empty(geom.n, dtype=np.float32)
        chunk = 8192
        w_fc2 = net.fc2.weight[col : col + 1].detach()
        b_fc2 = net.fc2.bias[col : col + 1].detach()
        w_skip = net.skip.weight[col : col + 1].detach()
        b_skip = net.skip.bias[col : col + 1].detach()
        with torch.inference_mode():
            for i in range(0, geom.n, chunk):
                end = min(geom.n, i + chunk)
                xb = torch.from_numpy(geom.transform_mtl(mat[i:end]))
                h = F.gelu(net.ln1(net.fc1(xb)))
                lg = F.linear(h, w_fc2, b_fc2) + F.linear(xb, w_skip, b_skip)
                out[i:end] = lg[:, 0].numpy()
        return out

    def prewarm_logits(self, mat: np.ndarray, geom: GeometrySnapshot, mat_stamp: Any) -> None:
        """Synchronously populate the fp16 logits cache (called from boot daemon thread)."""
        with self._lock:
            net = self._net
            n_tags = len(self._tags)
            if (
                net is None
                or n_tags == 0
                or geom.n == 0
                or geom.n * n_tags * 2 > MAX_CACHED_LOGITS_BYTES
                or (self._logits_fp16 is not None and self._logits_matrix_stamp == mat_stamp and self._logits_fp16.shape[0] == geom.n)
            ):
                return
        dev = torch.device(self.device if (self.device == "cuda" and torch.cuda.is_available()) else "cpu")
        fresh = self._compute_all_logits_fp16(net, mat, geom, dev)
        with self._lock:
            if self._net is net:
                self._logits_fp16 = fresh
                self._logits_matrix_stamp = mat_stamp
                self._logits_base_gen = geom.base_gen

    def _warm_logits_async(self, net: SharedMTLNet, mat: np.ndarray, geom: GeometrySnapshot, mat_stamp: Any) -> None:
        with self._lock:
            if self._logits_warming:
                return
            self._logits_warming = True

        def _worker() -> None:
            try:
                dev = torch.device(self.device if (self.device == "cuda" and torch.cuda.is_available()) else "cpu")
                fresh = self._compute_all_logits_fp16(net, mat, geom, dev)
                with self._lock:
                    if self._net is net:
                        self._logits_fp16 = fresh
                        self._logits_matrix_stamp = mat_stamp
                        self._logits_base_gen = geom.base_gen
            except Exception:
                pass
            finally:
                with self._lock:
                    self._logits_warming = False

        threading.Thread(target=_worker, daemon=True).start()

    def score_tag_all(self, tag: str, mat: np.ndarray, geom: GeometrySnapshot, mat_stamp: Any) -> np.ndarray | None:
        """Return (N,) float32 logits for `tag`, or None if Shared MTL is not trained for `tag` yet."""
        with self._lock:
            net = self._net
            col = self._tag_to_col.get(tag)
            logits = self._logits_fp16
            l_stamp = self._logits_matrix_stamp
            l_base_gen = self._logits_base_gen
            n_tags = len(self._tags)
        if net is None or col is None:
            return None

        if logits is not None and l_stamp == mat_stamp and logits.shape[0] == geom.n:
            return logits[:, col].astype(np.float32)

        # Incremental append: compute logits ONLY for newly appended rows (<5 ms)
        if (
            logits is not None
            and l_base_gen is not None
            and geom.base_gen == l_base_gen
            and logits.shape[0] < geom.n
            and logits.shape[1] == n_tags
            and geom.n * n_tags * 2 <= MAX_CACHED_LOGITS_BYTES
        ):
            dev = torch.device(self.device if (self.device == "cuda" and torch.cuda.is_available()) else "cpu")
            tail = self._compute_slice_logits_fp16(net, mat[logits.shape[0] :], geom, dev)
            fresh = np.vstack([logits, tail])
            with self._lock:
                if self._net is net:
                    self._logits_fp16 = fresh
                    self._logits_matrix_stamp = mat_stamp
                    self._logits_base_gen = geom.base_gen
            return fresh[:, col].astype(np.float32)

        # Cold cache: kick off full fp16 cache build in background and score ONLY this
        # tag column synchronously so the first request after restart never stalls on all tags.
        if geom.n * n_tags * 2 <= MAX_CACHED_LOGITS_BYTES:
            self._warm_logits_async(net, mat, geom, mat_stamp)

        return self._score_single_tag_column(net, col, mat, geom)

    def score_tags_for_vector(self, vec: np.ndarray, geom: GeometrySnapshot) -> dict[str, float]:
        """Return {tag: probability} for one image vector in <1 ms."""
        return self.score_tags_for_vectors(vec[None, :], geom)

    def score_tags_for_vectors(self, vecs: np.ndarray, geom: GeometrySnapshot) -> dict[str, float]:
        """Return {tag: mean probability} across one or more image vectors in a single batched pass."""
        with self._lock:
            net = self._net
            tags = self._tags
        if net is None or not tags or vecs.shape[0] == 0:
            return {}
        zm = geom.transform_mtl(vecs)
        with torch.inference_mode():
            logits = net(torch.from_numpy(zm)).numpy()
        probs = 1.0 / (1.0 + np.exp(-np.clip(logits, -30.0, 30.0)))
        mean_probs = probs.mean(axis=0)
        return {t: float(mean_probs[i]) for i, t in enumerate(tags)}


# ------------------------------------------------------------------ Option 2b: Stage-2 Local Polish


def apply_local_polish(
    tag: str,
    mat: np.ndarray,
    geom: GeometrySnapshot,
    stage1_score: np.ndarray,
    pos_rows: np.ndarray,
    deny_rows: np.ndarray,
    *,
    stage1_k: int = 8000,
    w_knn: float = 0.30,
    max_pos_protos: int = 128,
    carve_strength: float = 1.4,
) -> np.ndarray:
    """Option 2b Stage-2 reranker: on-the-fly ZCA transform of top candidates +
    multi-scale Soft-kNN(CSLS) over <=128 positive centroids + margin-shielded local denial carving."""
    n = geom.n
    if len(pos_rows) == 0 or n == 0:
        return stage1_score

    s_pick = stage1_score.copy()
    s_pick[pos_rows] = -np.inf
    avail = int(np.isfinite(s_pick).sum())
    if avail < 4:
        return stage1_score
    k_eff = min(stage1_k, avail)
    cand = np.argpartition(-s_pick, k_eff - 1)[:k_eff]

    # On-the-fly ZCA transform (saves 304 MB RAM vs storing full Z_fp16!)
    Zp = geom.transform_zca(mat[pos_rows])
    if len(pos_rows) > max_pos_protos:
        rng = np.random.default_rng(tagmath.seed_for("s2:" + tag))
        P_sup = spherical_kmeans(Zp, max_pos_protos, rng, iters=10)
    else:
        P_sup = Zp

    Z_cand = geom.transform_zca(mat[cand])
    sims = Z_cand @ P_sup.T  # (K, M)
    mx = sims.max(axis=1, keepdims=True)
    log_m = float(np.log(P_sup.shape[0]))
    s_tight = mx[:, 0] + 0.06 * (np.log(np.exp((sims - mx) / 0.06).sum(axis=1)) - log_m)
    s_broad = mx[:, 0] + 0.14 * (np.log(np.exp((sims - mx) / 0.14).sum(axis=1)) - log_m)
    knn_raw = (0.55 * s_tight + 0.45 * s_broad).astype(np.float32)
    max_p = mx[:, 0].astype(np.float32)

    knn_csls = knn_raw - 0.50 * geom.hub_raw[cand]
    s1_c = stage1_score[cand]
    comb = (1.0 - w_knn) * zscore(s1_c) + w_knn * zscore(knn_csls)

    if len(deny_rows) > 0:
        Z_den = geom.transform_zca(mat[deny_rows[:256]])
        d_max = (Z_cand @ Z_den.T).max(axis=1).astype(np.float32)
        bg_mu = float(np.median(d_max))
        bg_sd = float(np.std(d_max)) + 1e-8
        thresh = bg_mu + 1.5 * bg_sd
        excess = np.maximum(0.0, d_max - thresh) / max(bg_sd, 0.05)
        shield = 1.0 / (1.0 + np.exp(-np.clip(16.0 * (d_max - max_p + 0.015), -30.0, 30.0)))
        comb = comb - carve_strength * excess * shield

    # Cliff-free embedding into Stage-1's [min_c, p99.5_c] range
    out = stage1_score.copy()
    lo = float(s1_c.min())
    hi = float(np.percentile(s1_c, 99.5))
    c_min = float(comb.min())
    c_max = float(comb.max())
    if c_max > c_min + 1e-8 and hi > lo:
        mapped = lo + (comb - c_min) / (c_max - c_min) * (hi - lo)
    else:
        mapped = s1_c
    out[cand] = mapped.astype(np.float32)
    return out


# ------------------------------------------------------------------ Option 3: EVoC Neighbor Graph Cache


class KnnGraphCache:
    """Loads EVoC's exported neighbor graph (ml-knn-graph.npz) and builds
    row-stochastic P_row (for score smoothing) and symmetric S_sym (for signed PPR)."""

    def __init__(self, graph_path: Path | None, model_id: str):
        self.graph_path = graph_path
        self.model_id = model_id
        self._lock = threading.Lock()
        self._stamp: Any = None
        self._P_row: Any = None
        self._S_sym: Any = None
        self._graph_files: int = 0

    def status(self) -> dict[str, Any]:
        exists = self.graph_path is not None and self.graph_path.exists()
        with self._lock:
            return {
                "graphFileExists": exists,
                "graphLoaded": self._P_row is not None,
                "graphFiles": self._graph_files,
            }

    def current_stamp(self) -> Any:
        with self._lock:
            return self._stamp if self._P_row is not None else None

    def clear(self) -> None:
        with self._lock:
            self._stamp = None
            self._P_row = None
            self._S_sym = None
            self._graph_files = 0

    def get(self, index: dict[str, int], n: int, mat_stamp: Any) -> tuple[Any, Any] | None:
        if self.graph_path is None or not self.graph_path.exists() or n == 0:
            return None
        try:
            mtime = self.graph_path.stat().st_mtime_ns
        except OSError:
            return None
        stamp = (mtime, mat_stamp)
        with self._lock:
            if stamp == self._stamp and self._P_row is not None:
                return self._P_row, self._S_sym

        with self._lock:
            if stamp == self._stamp and self._P_row is not None:
                return self._P_row, self._S_sym
            built = self._load_and_build(index, n)
            if built is None:
                self._P_row = None
                self._S_sym = None
                self._graph_files = 0
                self._stamp = stamp
                return None
            self._P_row, self._S_sym, self._graph_files = built
            self._stamp = stamp
            return self._P_row, self._S_sym

    def _load_and_build(self, index: dict[str, int], n: int) -> tuple[Any, Any, int] | None:
        try:
            import scipy.sparse as sp
        except ImportError:
            return None
        try:
            z = np.load(self.graph_path, allow_pickle=False)
            if str(z["model"].item()) != self.model_id:
                return None
            file_ids = z["file_ids"].tolist()
            inds = z["indices"].astype(np.int32, copy=False)
            sims = np.maximum(z["sims"].astype(np.float32, copy=False), 0.0)
        except Exception:
            return None

        m, k = inds.shape
        if m == 0 or k == 0 or len(file_ids) != m:
            return None

        # Map saved graph row indices -> current KnnCache row indices (-1 if file deleted)
        remap = np.full(m, -1, dtype=np.int32)
        matched = 0
        for old_i, fid in enumerate(file_ids):
            cur_i = index.get(str(fid))
            if cur_i is not None:
                remap[old_i] = cur_i
                matched += 1
        if matched < 4:
            return None

        src = np.repeat(remap, k)
        dst = remap[inds.reshape(-1)]
        val = (sims.reshape(-1) ** 3).astype(np.float32)
        valid = (src >= 0) & (dst >= 0) & (src != dst) & (val > 1e-6)
        if not np.any(valid):
            return None

        A = sp.csr_matrix((val[valid], (src[valid], dst[valid])), shape=(n, n), dtype=np.float32)
        A_sym = (A + A.T) * 0.5
        A_sym.setdiag(0.0)
        A_sym.eliminate_zeros()

        deg = np.asarray(A_sym.sum(axis=1)).ravel().astype(np.float32)
        inv_deg = np.where(deg > 1e-12, 1.0 / deg, 0.0).astype(np.float32)
        P_row = sp.diags(inv_deg) @ A_sym

        inv_sqrt_deg = np.where(deg > 1e-12, 1.0 / np.sqrt(deg), 0.0).astype(np.float32)
        S_sym = sp.diags(inv_sqrt_deg) @ A_sym @ sp.diags(inv_sqrt_deg)
        return P_row, S_sym, matched


def apply_graph_diffusion(
    base_score: np.ndarray,
    P_row: Any,
    S_sym: Any,
    pos_rows: np.ndarray,
    deny_rows: np.ndarray,
    *,
    alpha_smooth: float = 0.22,
    w_ppr_pos: float = 0.18,
    w_ppr_deny: float = 0.30,
) -> np.ndarray:
    """Option 3: 1-step row-stochastic score smoothing + signed Personalized PageRank."""
    n = len(base_score)
    s_base = zscore(base_score)
    s_sm = zscore((1.0 - alpha_smooth) * s_base + alpha_smooth * (P_row @ s_base))

    out = s_sm
    if len(pos_rows) > 0:
        seed_p = np.zeros(n, dtype=np.float32)
        seed_p[pos_rows] = 1.0 / float(len(pos_rows))
        f_p = seed_p.copy()
        for _ in range(6):
            f_p = 0.25 * seed_p + 0.75 * (S_sym @ f_p)
        ppr_p = zscore(np.log1p(5000.0 * np.maximum(f_p, 0.0)))
        out = out + w_ppr_pos * ppr_p

    if len(deny_rows) > 0:
        seed_d = np.zeros(n, dtype=np.float32)
        seed_d[deny_rows] = 1.0 / float(len(deny_rows))
        f_d = seed_d.copy()
        for _ in range(5):
            f_d = 0.30 * seed_d + 0.70 * (S_sym @ f_d)
        ppr_d = zscore(np.log1p(5000.0 * np.maximum(f_d, 0.0)))
        out = out - w_ppr_deny * ppr_d

    return out.astype(np.float32)


# ------------------------------------------------------------------ Unified Engine Facade


class SuggestionEngine:
    """Orchestrates GeometryCache, PerTagM5Cache, TagScoreCache, SharedMTLManager,
    Local Polish (2b), and Neighbor Graph Diffusion (3) inside the CLIP sidecar."""

    def __init__(self, model_id: str, device: str, shared_model_path: Path | None, knn_graph_path: Path | None):
        self.model_id = model_id
        self.geom_cache = GeometryCache()
        self.m5_cache = PerTagM5Cache()
        self.score_cache = TagScoreCache()
        self.order_cache = TagScoreCache(max_entries=8)
        self.mtl = SharedMTLManager(shared_model_path, model_id, device)
        self.graph_cache = KnnGraphCache(knn_graph_path, model_id)
        # Bound concurrent heavy per-tag M5/Stage-2 fits so bursts of distinct
        # score-cache misses don't oversubscribe CPU threads and starve Node/SQLite.
        self._compute_sem = threading.Semaphore(1 if device == "cpu" else 2)
        self._text_lock = threading.Lock()
        self._text_cache: dict[str, np.ndarray] = {}

    def prewarm(self, get_snapshot: Callable[[], tuple[np.ndarray, dict, Any, Any]]) -> None:
        """Pre-warm GeometryCache and persisted Shared MTL fp16 logits in the background
        right after boot so the first tag click never eats cold-start matrix builds."""
        try:
            mat, _index, mat_stamp, _mem = get_snapshot()
            if mat is None or len(mat) == 0:
                return
            geom = self.geom_cache.get(mat, mat_stamp)
            self.mtl.prewarm_logits(mat, geom, mat_stamp)
        except Exception:
            pass

    def _encode_tag_texts(self, tag: str, encode_text_fn: Callable[[list[str]], np.ndarray]) -> tuple[np.ndarray | None, np.ndarray | None]:
        pretty = tag.replace("/", " ")
        leaf = tag.split("/")[-1]
        missing = []
        with self._lock_text():
            if pretty not in self._text_cache:
                missing.append(pretty)
            if leaf not in self._text_cache and leaf != pretty:
                missing.append(leaf)
        if missing:
            try:
                vecs = encode_text_fn(missing)
                with self._lock_text():
                    for k, v in zip(missing, vecs):
                        self._text_cache[k] = v.astype(np.float32)
            except Exception:
                pass
        with self._lock_text():
            return self._text_cache.get(pretty), self._text_cache.get(leaf)

    def _lock_text(self):
        return self._text_lock

    def status(self, index: dict[str, int] | None = None, n: int = 0, mat_stamp: Any = None) -> dict[str, Any]:
        # Eagerly probe graph file if matrix is ready and graph hasn't been loaded yet
        if index is not None and n > 0 and self.graph_cache.graph_path and self.graph_cache.graph_path.exists():
            self.graph_cache.get(index, n, mat_stamp)
        return {**self.mtl.status(), **self.graph_cache.status()}

    def suggest_images(
        self,
        *,
        tag: str,
        mode: str,
        mat: np.ndarray,
        ids: list[str],
        index: dict[str, int],
        mat_stamp: Any,
        mem: Any,
        mem_stamp: Any,
        get_snapshot: Callable[[], tuple[np.ndarray, dict, Any, Any]],
        encode_text_fn: Callable[[list[str]], np.ndarray],
        k: int = 60,
        skip: int = 0,
        scope: str | None = None,
        exclude_tag: str | None = None,
        exclude_tags: list[str] | None = None,
        exclude_ids: list[str] | None = None,
        deny_ids: list[str] | None = None,
        include_ids: list[str] | None = None,
    ) -> list[dict[str, Any]]:
        if k <= 0 or mat is None or len(ids) == 0:
            return []

        # Resolve in-RAM scope mask up front so empty scopes (e.g. no bare parent or
        # no sibling images) short-circuit immediately without fitting M5 or scoring.
        scope_inc_rows: np.ndarray | None = None
        eff_exclude_tag = exclude_tag
        if scope is not None and include_ids is None:
            scope_inc_rows, scope_excl_tag, empty = resolve_scope_rows(tag, scope, mem)
            if empty:
                return []
            if eff_exclude_tag is None and scope_excl_tag is not None:
                eff_exclude_tag = scope_excl_tag

        # Kick off debounced background Shared MTL warmup if stale (non-blocking;
        # immediate if no model exists yet, 20s quiet-window debounce if already trained).
        # Pass the already-loaded snapshot to avoid scanning FileTag a second time.
        self.mtl.ensure_warm_async(
            get_snapshot,
            self.geom_cache,
            debounce_s=20.0,
            current=(mat, mat_stamp, mem),
        )

        geom = self.geom_cache.get(mat, mat_stamp)
        pos_rows = mem.of(tag)
        deny_raw = np.array(sorted({index[f] for f in (deny_ids or []) if f in index}), dtype=np.int64)
        deny_rows = np.setdiff1d(np.setdiff1d(deny_raw, pos_rows), mem.hidden_rows)
        excl_neg_rows = hard_exclusive_peer_rows(tag, mem)

        graphs = self.graph_cache.get(index, geom.n, mat_stamp) if mode == "graph" else None
        score_key = (
            tag,
            mode,
            geom.stamp,
            _rows_hash(pos_rows),
            _rows_hash(deny_rows),
            _rows_hash(excl_neg_rows),
            _rows_hash(mem.hidden_rows),
            self.mtl.trained_stamp_for(tag),
            self.graph_cache.current_stamp() if graphs is not None else None,
        )

        def _compute_base_scores() -> np.ndarray:
            with self._compute_sem:
                # Stage 1: Mode-B M5 + Shared MTL (when trained for this tag)
                m5_model = self.m5_cache.get_or_fit(
                    tag, mat, geom, pos_rows, deny_rows, mem.hidden_rows, mem_stamp, excl_neg_rows=excl_neg_rows,
                )
                t_full, t_leaf = self._encode_tag_texts(tag, encode_text_fn)
                s_m5 = score_m5_all(mat, geom, m5_model, t_full, t_leaf)

                s_mtl = self.mtl.score_tag_all(tag, mat, geom, mat_stamp)
                if s_mtl is not None:
                    s_stage1 = (0.50 * zscore(s_mtl) + 0.50 * zscore(s_m5)).astype(np.float32)
                else:
                    s_stage1 = s_m5

                # Stage 2: Option 2b ('local') OR Option 3 ('graph')
                if mode == "graph":
                    if graphs is not None:
                        P_row, S_sym = graphs
                        return apply_graph_diffusion(s_stage1, P_row, S_sym, pos_rows, deny_rows)
                    # Graceful fallback to Option 2a if EVoC neighbor graph isn't built yet
                    return s_stage1
                # Option 2b ('local'): Stage-2 Soft-kNN + margin-shielded local denial carving
                return apply_local_polish(tag, mat, geom, s_stage1, pos_rows, deny_rows)

        base_scores = self.score_cache.get_or_compute(score_key, _compute_base_scores)

        # Subset fast path (pre-filtered search or narrow scope): mask & sort only `cand_rows`
        # instead of copying and argpartitioning the full catalog vector.
        subset_rows: np.ndarray | None = None
        if include_ids is not None:
            inc_list = [index[fid] for fid in include_ids if fid in index]
            if not inc_list:
                return []
            subset_rows = np.array(inc_list, dtype=np.int64)
        elif scope_inc_rows is not None:
            if len(scope_inc_rows) == 0:
                return []
            subset_rows = scope_inc_rows

        excl_id_rows = (
            np.array(sorted({index[fid] for fid in exclude_ids if fid in index}), dtype=np.int64)
            if exclude_ids
            else np.zeros(0, dtype=np.int64)
        )

        if subset_rows is not None:
            cand_mask = np.zeros(geom.n, dtype=bool)
            cand_mask[subset_rows] = True
            if len(mem.hidden_rows):
                cand_mask[mem.hidden_rows] = False
            if eff_exclude_tag:
                excl_tag_rows = mem.of(eff_exclude_tag)
                if len(excl_tag_rows):
                    cand_mask[excl_tag_rows] = False
            if exclude_tags:
                for ex_tag in exclude_tags:
                    excl_tag_rows = mem.of(ex_tag)
                    if len(excl_tag_rows):
                        cand_mask[excl_tag_rows] = False
            if len(excl_id_rows):
                cand_mask[excl_id_rows] = False
            if len(deny_rows):
                cand_mask[deny_rows] = False

            cand_rows = np.flatnonzero(cand_mask)
            if len(cand_rows) <= skip:
                return []
            sub_scores = base_scores[cand_rows]
            finite_mask = np.isfinite(sub_scores)
            if not bool(finite_mask.all()):
                cand_rows = cand_rows[finite_mask]
                sub_scores = sub_scores[finite_mask]
            avail = len(cand_rows)
            if avail <= skip:
                return []
            over = min(k + skip, avail)
            idx = np.argpartition(-sub_scores, over - 1)[:over]
            idx = idx[np.argsort(-sub_scores[idx])]
            return [
                {"fileId": ids[int(cand_rows[i])], "score": float(sub_scores[i])}
                for i in idx[skip : k + skip]
            ]

        # Unrestricted catalog path: cache full descending order for deep pagination / streaming
        # so multi-batch calls slice in O(k) instead of re-sorting growing (k + skip) prefixes.
        def _masked_scores() -> np.ndarray:
            s = base_scores.copy()
            if len(mem.hidden_rows):
                s[mem.hidden_rows] = -np.inf
            if eff_exclude_tag:
                excl_tag_rows = mem.of(eff_exclude_tag)
                if len(excl_tag_rows):
                    s[excl_tag_rows] = -np.inf
            if exclude_tags:
                for ex_tag in exclude_tags:
                    excl_tag_rows = mem.of(ex_tag)
                    if len(excl_tag_rows):
                        s[excl_tag_rows] = -np.inf
            if len(excl_id_rows):
                s[excl_id_rows] = -np.inf
            if len(deny_rows):
                s[deny_rows] = -np.inf
            return s

        excl_tags_sorted = tuple(sorted(exclude_tags)) if exclude_tags else ()
        order_key = (
            score_key,
            eff_exclude_tag,
            _rows_hash(mem.of(eff_exclude_tag)) if eff_exclude_tag else b"",
            excl_tags_sorted,
            tuple(_rows_hash(mem.of(t)) for t in excl_tags_sorted),
            _rows_hash(excl_id_rows),
        )
        with self.order_cache._lock:
            cached_order = self.order_cache._cache.get(order_key)
            if cached_order is not None:
                self.order_cache._cache.move_to_end(order_key)

        if cached_order is None and k + skip > 4096:
            def _compute_order() -> np.ndarray:
                s = _masked_scores()
                valid = np.flatnonzero(np.isfinite(s))
                if len(valid) == 0:
                    return np.zeros(0, dtype=np.int32)
                return valid[np.argsort(-s[valid])].astype(np.int32)

            cached_order = self.order_cache.get_or_compute(order_key, _compute_order)

        if cached_order is not None:
            if len(cached_order) <= skip:
                return []
            page = cached_order[skip : k + skip]
            return [{"fileId": ids[int(i)], "score": float(base_scores[int(i)])} for i in page]

        scores = _masked_scores()
        avail = int(np.isfinite(scores).sum())
        if avail <= skip:
            return []
        over = min(k + skip, avail)
        idx = np.argpartition(-scores, over - 1)[:over]
        idx = idx[np.argsort(-scores[idx])]
        out = []
        for i in idx[skip : k + skip]:
            s = float(scores[i])
            if not np.isfinite(s):
                break
            out.append({"fileId": ids[i], "score": s})
        return out

    def suggest_tags(
        self,
        *,
        vector: np.ndarray | None = None,
        vectors: np.ndarray | None = None,
        mat: np.ndarray,
        mat_stamp: Any,
        mem: Any,
        get_snapshot: Callable[[], tuple[np.ndarray, dict, Any, Any]],
        exclude_names: set[str],
        limit: int = 5,
        per_group: int | None = None,
    ) -> dict[str, Any]:
        """Score active tags for one file vector or a batch of selected file vectors
        (averaging predicted tag probabilities across the selection) using Shared MTL.
        Returns {ready: bool, tags?: [...], groups?: [...]}."""
        if mat is None or len(mat) == 0:
            return {"ready": False}
        self.mtl.ensure_warm_async(
            get_snapshot,
            self.geom_cache,
            debounce_s=20.0,
            current=(mat, mat_stamp, mem),
        )
        geom = self.geom_cache.get(mat, mat_stamp)

        if vectors is not None:
            V = np.asarray(vectors, dtype=np.float32)
            if V.ndim != 2 or V.shape[0] == 0 or V.shape[1] != geom.d:
                return {"ready": False}
            V = unit_rows(V)
        elif vector is not None:
            v = unit_vec(np.asarray(vector, dtype=np.float32))
            if v.ndim != 1 or v.shape[0] != geom.d:
                return {"ready": False}
            V = v[None, :]
        else:
            return {"ready": False}

        probs = self.mtl.score_tags_for_vectors(V, geom)
        if not probs:
            return {"ready": False}

        # Only surface tags that currently have at least one visible file
        active = set(mem.rows.keys())
        scored = [
            {"tag": name, "score": score}
            for name, score in probs.items()
            if name in active and name not in exclude_names
        ]

        if per_group is None:
            scored.sort(key=lambda x: -x["score"])
            return {"ready": True, "tags": scored[: max(0, limit)]}

        # Group by top-level root (matching scoreTagsByRoot in src/server/services/ml.ts)
        hierarchical_roots = {name.split("/", 1)[0] for name in active if "/" in name}
        buckets: dict[str | None, list[dict[str, Any]]] = {}
        for item in scored:
            name = item["tag"]
            if "/" in name:
                root: str | None = name.split("/", 1)[0]
            elif name in hierarchical_roots:
                root = name
            else:
                root = None
            buckets.setdefault(root, []).append(item)

        groups = []
        for root, items in buckets.items():
            items.sort(key=lambda x: -x["score"])
            top = items[: max(0, per_group)]
            if top:
                groups.append({"root": root, "tags": top})
        groups.sort(key=lambda g: (g["root"] is None, g["root"] or ""))
        return {"ready": True, "groups": groups}
