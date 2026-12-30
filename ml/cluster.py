"""CLIP embedding visual clustering runner (EVoC).

Spawned by src/server/services/clusters.ts. Reads embeddings from refr.db,
runs EVoC, prunes redundant layers into a clean <=3-level human tree, and either:
  - --write-db:        atomically replaces VisualCluster + VisualClusterMember + Meta in refr.db
  - --out-json <path>: writes an ephemeral JSON grouping for in-place regrouping of a subset
"""
from __future__ import annotations

import argparse
import ctypes
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import time
from typing import Any
import warnings

# Keep stdout/stderr progress logs readable by suppressing benign Numba deprecation chatter.
warnings.filterwarnings("ignore", category=FutureWarning)
warnings.filterwarnings("ignore", message=".*NumbaPendingDeprecationWarning.*")

# Reuse Numba JIT artifacts across runs (and across reboots when ml/.venv is writable).
if "NUMBA_CACHE_DIR" not in os.environ:
    venv_cache = Path(__file__).resolve().parent / ".venv" / ".numba-cache"
    if venv_cache.parent.is_dir() and os.access(venv_cache.parent, os.W_OK):
        os.environ["NUMBA_CACHE_DIR"] = str(venv_cache)
    else:
        uid = os.getuid() if hasattr(os, "getuid") else 0
        os.environ["NUMBA_CACHE_DIR"] = os.path.join(tempfile.gettempdir(), f"refr-numba-cache-{uid}")

import numpy as np


STRICTNESS_NOISE: dict[str, float] = {
    "broad": 0.2,
    "balanced": 0.35,
    "tight": 0.55,
}


def die_with_parent() -> None:
    """Linux: ask the kernel to SIGKILL us if the parent Node process dies."""
    if not sys.platform.startswith("linux"):
        return
    try:
        PR_SET_PDEATHSIG = 1
        libc = ctypes.CDLL("libc.so.6", use_errno=True)
        libc.prctl(PR_SET_PDEATHSIG, 9)  # SIGKILL
    except Exception:
        pass


def emit(event: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(event) + "\n")
    sys.stdout.flush()


def progress(stage: str, percent: int, message: str) -> None:
    emit({"type": "progress", "stage": stage, "percent": percent, "message": message})


def atomic_write_json(path: str | Path, data: Any) -> None:
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_name(target.name + ".tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, separators=(",", ":"))
    os.replace(tmp, target)


def resolve_evoc_params(n: int, strictness: str = "balanced", overrides: dict[str, Any] | None = None) -> dict[str, Any]:
    """Derive sensible EVoC parameters automatically from dataset size and strictness."""
    overrides = overrides or {}
    noise_level = float(overrides.get("noiseLevel", STRICTNESS_NOISE.get(strictness, 0.35)))
    if "baseMinClusterSize" in overrides and overrides["baseMinClusterSize"] is not None:
        base_mcs = int(overrides["baseMinClusterSize"])
    elif n < 60:
        base_mcs = max(2, min(4, n // 6))
    elif n < 250:
        base_mcs = max(3, min(6, round(n * 0.03)))
    else:
        base_mcs = 8
    base_mcs = max(2, min(base_mcs, max(2, n // 2)))

    n_neighbors = int(overrides.get("nNeighbors", 15))
    n_neighbors = max(2, min(n_neighbors, n - 1))

    default_min_samples = max(2, min(5, base_mcs // 2 if base_mcs >= 4 else 2))
    min_samples = int(overrides.get("minSamples", default_min_samples))
    min_samples = max(1, min(min_samples, n - 1))

    max_layers = max(1, min(int(overrides.get("maxLayers", 10)), 15))
    min_sim = float(overrides.get("minSimilarityThreshold", 0.2))

    return {
        "noiseLevel": noise_level,
        "baseMinClusterSize": base_mcs,
        "nNeighbors": n_neighbors,
        "minSamples": min_samples,
        "maxLayers": max_layers,
        "minSimilarityThreshold": min_sim,
    }


def run_evoc(
    X: np.ndarray,
    params: dict[str, Any],
    on_progress=progress,
    knn_out: dict[str, Any] | None = None,
) -> tuple[list[np.ndarray], dict[tuple[int, int], list[tuple[int, int]]] | None]:
    """Run EVoC and return label arrays ordered Coarse -> Fine plus remapped cluster_tree."""
    import evoc

    n = X.shape[0]
    on_progress("clustering", 25, f"Grouping {n:,} images…")
    clusterer = evoc.EVoC(
        noise_level=float(params["noiseLevel"]),
        base_min_cluster_size=int(params["baseMinClusterSize"]),
        n_neighbors=int(params["nNeighbors"]),
        min_samples=int(params["minSamples"]),
        max_layers=int(params["maxLayers"]),
        min_similarity_threshold=float(params["minSimilarityThreshold"]),
        random_state=42,
    )
    clusterer.fit(X)
    if knn_out is not None:
        nn_inds = getattr(clusterer, "nn_inds_", None)
        if nn_inds is not None:
            knn_out["nn_inds"] = np.asarray(nn_inds, dtype=np.int32)

    raw_layers = list(getattr(clusterer, "cluster_layers_", []) or [])
    if not raw_layers:
        raw_layers = [np.asarray(clusterer.labels_, dtype=np.int32)]

    # EVoC orders layers Finest (0) -> Coarsest (L-1). Reverse to Coarse (0) -> Fine (L-1).
    total = len(raw_layers)
    layers = [np.asarray(raw_layers[evoc_idx], dtype=np.int32) for evoc_idx in range(total - 1, -1, -1)]

    raw_tree = getattr(clusterer, "cluster_tree_", None)
    remapped_tree: dict[tuple[int, int], list[tuple[int, int]]] | None = None
    if isinstance(raw_tree, dict) and raw_tree:
        remapped_tree = {}
        for (p_evoc_l, p_cid), children in raw_tree.items():
            p_l = total - 1 - int(p_evoc_l)
            if not (0 <= p_l < total):
                continue
            mapped_children: list[tuple[int, int]] = []
            for c_evoc_l, c_cid in children:
                c_l = total - 1 - int(c_evoc_l)
                if 0 <= c_l < total:
                    mapped_children.append((c_l, int(c_cid)))
            if mapped_children:
                remapped_tree[(p_l, int(p_cid))] = mapped_children

    return layers, remapped_tree


def prune_layers(
    layers: list[np.ndarray],
    max_levels: int = 3,
) -> list[int]:
    """Pick up to `max_levels` genuinely distinct granularity layers (returns kept indices)."""
    if not layers:
        return []
    # Count real clusters per layer; drop empty layers unless all are empty.
    counts = [int(np.sum(np.unique(lbl) >= 0)) for lbl in layers]
    non_empty = [i for i, c in enumerate(counts) if c > 0]
    if not non_empty:
        return [0]
    if len(non_empty) == 1:
        return non_empty

    # Drop a degenerate coarsest layer that collapses almost everything into 1 giant cluster
    # when a finer layer already splits it cleanly.
    if counts[non_empty[0]] == 1 and len(non_empty) > 1 and counts[non_empty[1]] >= 2:
        non_empty = non_empty[1:]

    # Walk coarse -> fine and drop adjacent layers that barely change cluster count.
    kept: list[int] = [non_empty[0]]
    for idx in non_empty[1:]:
        prev_c = counts[kept[-1]]
        cur_c = counts[idx]
        if cur_c >= max(prev_c + 2, int(round(prev_c * 1.35))):
            kept.append(idx)
        else:
            # Prefer the layer with better coverage (fewer noise points) on near-ties
            prev_cov = int(np.sum(layers[kept[-1]] >= 0))
            cur_cov = int(np.sum(layers[idx] >= 0))
            if cur_cov > prev_cov:
                kept[-1] = idx

    # Cap to max_levels evenly spaced (always keeping coarsest + finest).
    if len(kept) > max_levels:
        if max_levels == 1:
            kept = [kept[-1]]
        elif max_levels == 2:
            kept = [kept[0], kept[-1]]
        else:
            mid = kept[len(kept) // 2]
            kept = [kept[0], mid, kept[-1]]

    return kept


def _is_tag_related(a: str, b: str) -> bool:
    """True when one hierarchical tag is an ancestor/descendant of the other."""
    return a == b or a.startswith(b + "/") or b.startswith(a + "/")


def compute_top_tags(
    member_indices: list[int],
    file_tags: list[list[str]],
    limit: int = 5,
    parent_tags: set[str] | None = None,
) -> tuple[str, list[dict[str, Any]]]:
    """Compute top frequent tags and an auto-label (empty string when untagged).

    When `parent_tags` is provided (tags already ubiquitous on the parent group),
    prefer distinct qualifying tags for the label so child groups differentiate
    themselves from their parent (falling back to normal top tags if none differ).
    """
    size = len(member_indices)
    if size == 0:
        return "", []
    counts: dict[str, int] = {}
    for idx in member_indices:
        for tag in file_tags[idx]:
            counts[tag] = counts.get(tag, 0) + 1
    if not counts:
        return "", []

    ranked = sorted(counts.items(), key=lambda kv: (-kv[1], -kv[0].count("/"), kv[0]))

    chosen: list[tuple[str, int]] = []
    for tag, cnt in ranked:
        prefix = tag + "/"
        redundant = any(
            other.startswith(prefix) and other_cnt >= 0.65 * cnt
            for other, other_cnt in counts.items()
        )
        if redundant:
            continue
        chosen.append((tag, cnt))
        if len(chosen) >= limit:
            break

    top_tags = [
        {"tag": tag, "count": cnt, "share": round(cnt / size, 4)}
        for tag, cnt in chosen
    ]

    min_count = 2 if size >= 3 else 1
    qualifying = [
        item for item in top_tags
        if item["count"] >= min_count and item["share"] >= 0.25
    ]

    def pick_parts(candidates: list[dict[str, Any]]) -> list[str]:
        parts: list[str] = []
        for item in candidates:
            if any(_is_tag_related(item["tag"], prev) for prev in parts):
                continue
            parts.append(item["tag"])
            if len(parts) >= 2:
                break
        return parts

    label_parts: list[str] = []
    if parent_tags:
        distinct = [
            item for item in qualifying
            if not any(_is_tag_related(item["tag"], pt) for pt in parent_tags)
        ]
        label_parts = pick_parts(distinct)
    if not label_parts:
        label_parts = pick_parts(qualifying)

    return " · ".join(label_parts), top_tags


def centroid_and_order(X: np.ndarray, indices: np.ndarray) -> tuple[np.ndarray, list[int]]:
    """Return normalized centroid and row indices ordered closest-to-centroid first."""
    if len(indices) == 0:
        return np.zeros((X.shape[1],), dtype=np.float32), []
    if len(indices) == 1:
        v = X[indices[0]].astype(np.float32, copy=True)
        return v, [int(indices[0])]
    sub = X[indices]
    centroid = sub.mean(axis=0).astype(np.float32)
    norm = float(np.linalg.norm(centroid))
    if norm > 1e-12:
        centroid /= norm
        sims = sub @ centroid
        order = np.argsort(-sims, kind="stable")
        return centroid, [int(indices[i]) for i in order]
    return centroid, [int(i) for i in indices]


def build_clean_tree(
    X: np.ndarray,
    file_ids: list[str],
    file_tags: list[list[str]],
    layers: list[np.ndarray],
    explicit_tree: dict[tuple[int, int], list[tuple[int, int]]] | None = None,
    max_levels: int = 3,
    preview_count: int = 4,
) -> tuple[list[dict[str, Any]], dict[int, list[int]], list[int], int]:
    """Prune layers and build a clean tree of globally-ID'd visual groups.

    Returns:
      - nodes: list of {id, level, parentId, size, label, topTags, previewIds}
      - members_by_id: dict[cluster_id, list[file_row_index]] (centroid-ordered)
      - unclustered_indices: file row indices not in any cluster
      - level_count: number of distinct levels in the output tree
    """
    kept_orig = prune_layers(layers, max_levels=max_levels)
    orig_to_new = {orig: new_i for new_i, orig in enumerate(kept_orig)}
    kept_layers = [layers[i] for i in kept_orig]
    n_levels = len(kept_layers)

    # Remap explicit tree edges that land on adjacent kept levels.
    adj_tree: dict[tuple[int, int], list[tuple[int, int]]] = {}
    if explicit_tree:
        for (p_orig, p_cid), kids in explicit_tree.items():
            if p_orig not in orig_to_new:
                continue
            p_l = orig_to_new[p_orig]
            for c_orig, c_cid in kids:
                if c_orig in orig_to_new and orig_to_new[c_orig] == p_l + 1:
                    adj_tree.setdefault((p_l, p_cid), []).append((p_l + 1, c_cid))

    # Pass 1: build per-layer raw clusters with centroids & centroid-ordered members.
    raw_by_level: list[dict[int, dict[str, Any]]] = []
    for l_idx, labels in enumerate(kept_layers):
        unique_ids = sorted(int(c) for c in np.unique(labels) if c >= 0)
        level_map: dict[int, dict[str, Any]] = {}
        for cid in unique_ids:
            idxs = np.flatnonzero(labels == cid)
            centroid, ordered = centroid_and_order(X, idxs)
            level_map[cid] = {
                "origLevel": l_idx,
                "origId": cid,
                "members": ordered,
                "centroid": centroid,
                "parentOrigId": None,
            }
        raw_by_level.append(level_map)

    # Pass 2: link level l+1 clusters -> level l parents (tree -> overlap >= 20% -> centroid sim >= 0.55).
    for l_idx in range(n_levels - 1):
        parent_labels = kept_layers[l_idx]
        parents = raw_by_level[l_idx]
        children = raw_by_level[l_idx + 1]
        if not parents:
            continue

        for (p_l, p_cid), kids in adj_tree.items():
            if p_l != l_idx or p_cid not in parents:
                continue
            for _, c_cid in kids:
                if c_cid in children and children[c_cid]["parentOrigId"] is None:
                    children[c_cid]["parentOrigId"] = p_cid

        parent_ids = list(parents.keys())
        parent_mat = np.vstack([parents[pid]["centroid"] for pid in parent_ids]) if parent_ids else None

        for c_cid, c_info in children.items():
            if c_info["parentOrigId"] is not None:
                continue
            m = c_info["members"]
            if not m:
                continue
            p_vals = parent_labels[m]
            p_vals = p_vals[p_vals >= 0]
            if len(p_vals) > 0:
                u, cnts = np.unique(p_vals, return_counts=True)
                best_i = int(np.argmax(cnts))
                best_p = int(u[best_i])
                if cnts[best_i] >= 0.2 * len(m) and best_p in parents:
                    c_info["parentOrigId"] = best_p
                    continue
            if parent_mat is not None:
                sims = parent_mat @ c_info["centroid"]
                best_j = int(np.argmax(sims))
                if float(sims[best_j]) >= 0.55:
                    c_info["parentOrigId"] = parent_ids[best_j]

    # Pass 3: prune redundant single-child clones (a child that covers >=85% of its parent and is the only child)
    # and promote unattached clusters cleanly to root (level 0, parent=None) so there is no "Standalone" section.
    # Build final globally-ID'd nodes top-down.
    next_id = 1
    nodes: list[dict[str, Any]] = []
    members_by_id: dict[int, list[int]] = {}
    orig_to_global: dict[tuple[int, int], int] = {}
    children_count_by_parent: dict[tuple[int, int], list[int]] = {}

    for l_idx in range(n_levels - 1):
        for c_cid, c_info in raw_by_level[l_idx + 1].items():
            p_cid = c_info["parentOrigId"]
            if p_cid is not None:
                children_count_by_parent.setdefault((l_idx, p_cid), []).append(c_cid)

    # Track skipped redundant children so any grandchildren re-attach to the grandparent.
    collapsed_redirect: dict[tuple[int, int], int] = {}

    node_by_id: dict[int, dict[str, Any]] = {}
    for l_idx in range(n_levels):
        # Sort clusters largest-first for stable, clean ordering.
        ordered_items = sorted(
            raw_by_level[l_idx].values(),
            key=lambda item: (-len(item["members"]), item["origId"]),
        )
        for item in ordered_items:
            p_orig = item["parentOrigId"]
            parent_global: int | None = None
            effective_level = 0

            if l_idx > 0 and p_orig is not None:
                parent_key = (l_idx - 1, p_orig)
                if parent_key in orig_to_global:
                    parent_global = orig_to_global[parent_key]
                    parent_node = node_by_id.get(parent_global)
                    effective_level = (parent_node["level"] if parent_node is not None else 0) + 1
                elif parent_key in collapsed_redirect:
                    parent_global = collapsed_redirect[parent_key]
                    parent_node = node_by_id.get(parent_global)
                    effective_level = (parent_node["level"] if parent_node is not None else 0) + 1

                # Skip redundant single-child clone if it's nearly identical to its parent.
                siblings = children_count_by_parent.get(parent_key, [])
                if parent_global is not None and len(siblings) == 1:
                    parent_members = members_by_id[parent_global]
                    parent_size = len(parent_members)
                    if parent_size > 0:
                        overlap = len(set(item["members"]).intersection(parent_members))
                        if overlap >= 0.85 * parent_size and len(item["members"]) >= 0.85 * parent_size:
                            collapsed_redirect[(l_idx, item["origId"])] = parent_global
                            continue

            gid = next_id
            next_id += 1
            orig_to_global[(l_idx, item["origId"])] = gid
            ordered_members: list[int] = item["members"]
            parent_dominant: set[str] | None = None
            if parent_global is not None:
                parent_node = node_by_id.get(parent_global)
                if parent_node is not None:
                    parent_dominant = {
                        t["tag"] for t in parent_node["topTags"] if t["share"] >= 0.5
                    }
                    if parent_node["label"]:
                        for part in parent_node["label"].split(" · "):
                            if part.strip():
                                parent_dominant.add(part.strip())
            label, top_tags = compute_top_tags(
                ordered_members,
                file_tags,
                parent_tags=parent_dominant,
            )
            members_by_id[gid] = ordered_members
            node_dict = {
                "id": gid,
                "level": effective_level,
                "parentId": parent_global,
                "size": len(ordered_members),
                "label": label,
                "topTags": top_tags,
                "previewIds": [file_ids[i] for i in ordered_members[:preview_count]],
            }
            node_by_id[gid] = node_dict
            nodes.append(node_dict)

    # Files that belong to at least one cluster vs. completely unclustered files.
    covered = np.zeros(len(file_ids), dtype=bool)
    for idxs in members_by_id.values():
        if idxs:
            covered[idxs] = True
    unclustered_indices = [int(i) for i in np.flatnonzero(~covered)]
    actual_level_count = (max((n["level"] for n in nodes), default=-1) + 1) if nodes else 0

    return nodes, members_by_id, unclustered_indices, actual_level_count


SQL_CHUNK = 900


def load_embeddings_and_tags(
    db_path: str,
    model_id: str,
    allowed_ids: set[str] | None = None,
    include_duplicates: bool = False,
) -> tuple[list[str], np.ndarray, list[list[str]]]:
    """Load embedded files and their tags from refr.db (excluding hidden duplicates by default)."""
    uri = f"{Path(db_path).resolve().as_uri()}?mode=ro"
    conn = sqlite3.connect(uri, uri=True, timeout=30.0)
    conn.execute("PRAGMA busy_timeout = 30000")
    try:
        file_ids: list[str] = []
        int_ids: list[int] = []
        vec_chunks: list[np.ndarray] = []
        dim: int | None = None
        dup_clause = (
            ""
            if include_duplicates
            else """AND NOT EXISTS (
                       SELECT 1 FROM FileMeta m
                       WHERE m.fileId = fe.fileId AND m.duplicateOf IS NOT NULL
                     )"""
        )

        def consume_cursor(cur: sqlite3.Cursor) -> None:
            nonlocal dim
            while True:
                batch = cur.fetchmany(4096)
                if not batch:
                    break
                if dim is None:
                    first_fmt = batch[0][3]
                    dim = len(batch[0][2]) // (2 if first_fmt == 1 else 4)
                arr = np.empty((len(batch), dim), dtype=np.float32)
                for i, (iid, fhash, blob, fmt) in enumerate(batch):
                    v = np.frombuffer(blob, dtype="<f2" if fmt == 1 else "<f4")
                    if v.shape[0] != dim:
                        raise ValueError(f"inconsistent embedding dimension for {fhash}: expected {dim}, got {v.shape[0]}")
                    arr[i] = v
                    int_ids.append(int(iid))
                    file_ids.append(fhash)
                vec_chunks.append(arr)

        if allowed_ids is not None:
            sorted_allowed = sorted(allowed_ids)
            for start in range(0, len(sorted_allowed), SQL_CHUNK):
                chunk = sorted_allowed[start : start + SQL_CHUNK]
                placeholders = ",".join("?" for _ in chunk)
                cur = conn.execute(
                    f"""SELECT fe.fileId, f.hash, fe.vector, fe.fmt
                        FROM File f
                        JOIN FileEmbedding fe ON fe.fileId = f.id
                        WHERE fe.model = ?
                          AND f.hash IN ({placeholders})
                          {dup_clause}
                        ORDER BY fe.fileId""",
                    (model_id, *chunk),
                )
                consume_cursor(cur)
        else:
            cur = conn.execute(
                f"""SELECT fe.fileId, f.hash, fe.vector, fe.fmt
                    FROM FileEmbedding fe
                    JOIN File f ON f.id = fe.fileId
                    WHERE fe.model = ?
                      {dup_clause}
                    ORDER BY fe.fileId""",
                (model_id,),
            )
            consume_cursor(cur)

        if not file_ids:
            return [], np.zeros((0, 0), dtype=np.float32), []

        X = vec_chunks[0] if len(vec_chunks) == 1 else np.concatenate(vec_chunks, axis=0)
        vec_chunks.clear()

        norms = np.linalg.norm(X, axis=1, keepdims=True)
        norms[norms < 1e-12] = 1.0
        X /= norms

        int_to_idx = {iid: i for i, iid in enumerate(int_ids)}
        file_tags: list[list[str]] = [[] for _ in file_ids]
        if allowed_ids is not None:
            for start in range(0, len(int_ids), SQL_CHUNK):
                chunk = int_ids[start : start + SQL_CHUNK]
                placeholders = ",".join("?" for _ in chunk)
                for fid, tag_name in conn.execute(
                    f"""SELECT ft.fileId, t.name
                        FROM FileTag ft
                        JOIN Tag t ON t.id = ft.tagId
                        WHERE ft.fileId IN ({placeholders})""",
                    chunk,
                ):
                    idx = int_to_idx.get(int(fid))
                    if idx is not None:
                        file_tags[idx].append(tag_name)
        else:
            for fid, tag_name in conn.execute(
                "SELECT ft.fileId, t.name FROM FileTag ft JOIN Tag t ON t.id = ft.tagId"
            ):
                idx = int_to_idx.get(int(fid))
                if idx is not None:
                    file_tags[idx].append(tag_name)

        return file_ids, X, file_tags
    finally:
        conn.close()


def load_existing_clusters(db_path: str) -> list[tuple[int, int, set[str]]]:
    """Load existing (id, level, member_file_hashes) from refr.db for stable ID matching."""
    uri = f"{Path(db_path).resolve().as_uri()}?mode=ro"
    conn = sqlite3.connect(uri, uri=True, timeout=30.0)
    conn.execute("PRAGMA busy_timeout = 30000")
    try:
        level_by_id: dict[int, int] = {}
        for cid, level in conn.execute("SELECT id, level FROM VisualCluster"):
            level_by_id[int(cid)] = int(level)
        if not level_by_id:
            return []
        members: dict[int, set[str]] = {cid: set() for cid in level_by_id}
        for cid, fhash in conn.execute(
            "SELECT vcm.clusterId, f.hash FROM VisualClusterMember vcm JOIN File f ON f.id = vcm.fileId"
        ):
            s = members.get(int(cid))
            if s is not None:
                s.add(fhash)
        return [(cid, level_by_id[cid], members[cid]) for cid in sorted(level_by_id)]
    except sqlite3.Error:
        return []
    finally:
        conn.close()


def assign_stable_ids(
    nodes: list[dict[str, Any]],
    members_by_id: dict[int, list[int]],
    file_ids: list[str],
    existing: list[tuple[int, int, set[str]]],
    min_jaccard: float = 0.35,
) -> tuple[list[dict[str, Any]], dict[int, list[int]]]:
    """Preserve cluster IDs across rebuilds by matching new clusters to existing ones via Jaccard overlap."""
    if not existing or not nodes:
        return nodes, members_by_id

    # Inverted index from fileId -> existing cluster indices for fast overlap calculation.
    old_by_file: dict[str, list[int]] = {}
    old_sizes: list[int] = []
    for old_idx, (_, _, old_members) in enumerate(existing):
        old_sizes.append(len(old_members))
        for fid in old_members:
            old_by_file.setdefault(fid, []).append(old_idx)

    candidates: list[tuple[int, float, int, int]] = []
    for node in nodes:
        new_id = node["id"]
        new_level = node["level"]
        idxs = members_by_id.get(new_id, [])
        new_size = len(idxs)
        if new_size == 0:
            continue
        inter_counts: dict[int, int] = {}
        for row_idx in idxs:
            for old_idx in old_by_file.get(file_ids[row_idx], ()):
                inter_counts[old_idx] = inter_counts.get(old_idx, 0) + 1
        for old_idx, inter in inter_counts.items():
            union = new_size + old_sizes[old_idx] - inter
            if union <= 0:
                continue
            jaccard = inter / union
            if jaccard >= min_jaccard:
                old_id, old_level, _ = existing[old_idx]
                same_level = 1 if old_level == new_level else 0
                candidates.append((same_level, jaccard, -old_id, new_id))

    candidates.sort(reverse=True)
    remap: dict[int, int] = {}
    used_old: set[int] = set()
    for _, _, neg_old_id, new_id in candidates:
        old_id = -neg_old_id
        if new_id in remap or old_id in used_old:
            continue
        remap[new_id] = old_id
        used_old.add(old_id)

    next_fresh = max((cid for cid, _, _ in existing), default=0) + 1
    for node in nodes:
        if node["id"] not in remap:
            remap[node["id"]] = next_fresh
            next_fresh += 1

    new_nodes: list[dict[str, Any]] = []
    new_members: dict[int, list[int]] = {}
    for node in nodes:
        mapped_id = remap[node["id"]]
        mapped_parent = remap[node["parentId"]] if node["parentId"] is not None else None
        new_nodes.append({**node, "id": mapped_id, "parentId": mapped_parent})
        new_members[mapped_id] = members_by_id[node["id"]]

    return new_nodes, new_members


def write_canonical_to_db(
    db_path: str,
    nodes: list[dict[str, Any]],
    members_by_id: dict[int, list[int]],
    file_ids: list[str],
    meta_info: dict[str, Any],
) -> None:
    """Atomically replace VisualCluster, VisualClusterMember, and visualClusters:meta in SQLite."""
    conn = sqlite3.connect(db_path, timeout=30.0)
    try:
        conn.execute("PRAGMA journal_mode = WAL")
        conn.execute("PRAGMA synchronous = NORMAL")
        conn.execute("PRAGMA foreign_keys = ON")
        conn.execute("PRAGMA busy_timeout = 30000")
        with conn:
            # Guard against files deleted by a concurrent scan/purge while EVoC was running.
            hash_to_int = {row[1]: int(row[0]) for row in conn.execute("SELECT id, hash FROM File")}
            live_members: dict[int, list[str]] = {}
            live_nodes: list[dict[str, Any]] = []
            dropped_ids: set[int] = set()
            for n in nodes:
                cid = n["id"]
                kept = [file_ids[row_idx] for row_idx in members_by_id.get(cid, []) if file_ids[row_idx] in hash_to_int]
                if not kept:
                    dropped_ids.add(cid)
                    continue
                live_members[cid] = kept
                live_nodes.append({
                    **n,
                    "size": len(kept),
                    "previewIds": kept[: max(1, len(n.get("previewIds", [])) or 4)],
                })
            if dropped_ids:
                for n in live_nodes:
                    if n["parentId"] in dropped_ids:
                        n["parentId"] = None

            final_meta = dict(meta_info)
            if len(hash_to_int) < len(file_ids) or dropped_ids:
                covered = {fid for fids in live_members.values() for fid in fids}
                live_total = sum(1 for fid in file_ids if fid in hash_to_int)
                final_meta["totalFiles"] = live_total
                final_meta["clusteredFiles"] = len(covered)
                final_meta["unclusteredCount"] = max(0, live_total - len(covered))
                final_meta["unclusteredPreviewIds"] = [
                    fid for fid in final_meta.get("unclusteredPreviewIds", []) if fid in hash_to_int
                ]
                final_meta["groupCount"] = len(live_nodes)
                final_meta["rootCount"] = sum(1 for n in live_nodes if n["parentId"] is None)

            # Preserve any user-assigned custom names for surviving stable cluster IDs.
            custom_row = conn.execute(
                "SELECT value FROM Meta WHERE key = 'visualClusters:customLabels'"
            ).fetchone()
            custom_labels: dict[str, str] = {}
            if custom_row and custom_row[0]:
                try:
                    raw_custom = json.loads(custom_row[0])
                    if isinstance(raw_custom, dict):
                        for k, v in raw_custom.items():
                            if isinstance(k, str) and isinstance(v, str) and v.strip():
                                custom_labels[k] = v.strip()
                except Exception:
                    custom_labels = {}

            surviving_custom: dict[str, str] = {}
            for n in live_nodes:
                key = str(n["id"])
                if key in custom_labels:
                    n["label"] = custom_labels[key]
                    surviving_custom[key] = custom_labels[key]

            conn.execute("DELETE FROM VisualClusterMember")
            conn.execute("DELETE FROM VisualCluster")
            conn.executemany(
                """INSERT INTO VisualCluster (id, level, parentId, size, label, topTagsJson, previewJson)
                   VALUES (?, ?, ?, ?, ?, ?, ?)""",
                [
                    (
                        n["id"],
                        n["level"],
                        n["parentId"],
                        n["size"],
                        n["label"],
                        json.dumps(n["topTags"], separators=(",", ":")),
                        json.dumps(n["previewIds"], separators=(",", ":")),
                    )
                    for n in live_nodes
                ],
            )
            # Insert integer fileIds in chunks to keep memory steady even at 1M files.
            batch: list[tuple[int, int, int]] = []
            for cid, fids in live_members.items():
                for rank, fhash in enumerate(fids):
                    batch.append((cid, hash_to_int[fhash], rank))
                    if len(batch) >= 10_000:
                        conn.executemany(
                            "INSERT INTO VisualClusterMember (clusterId, fileId, rank) VALUES (?, ?, ?)",
                            batch,
                        )
                        batch.clear()
            if batch:
                conn.executemany(
                    "INSERT INTO VisualClusterMember (clusterId, fileId, rank) VALUES (?, ?, ?)",
                    batch,
                )
            conn.execute(
                """INSERT INTO Meta (key, value) VALUES (?, ?)
                   ON CONFLICT(key) DO UPDATE SET value = excluded.value""",
                ("visualClusters:meta", json.dumps(final_meta, separators=(",", ":"))),
            )
            if custom_labels:
                if surviving_custom:
                    conn.execute(
                        """INSERT INTO Meta (key, value) VALUES (?, ?)
                           ON CONFLICT(key) DO UPDATE SET value = excluded.value""",
                        ("visualClusters:customLabels", json.dumps(surviving_custom, separators=(",", ":"))),
                    )
                else:
                    conn.execute("DELETE FROM Meta WHERE key = 'visualClusters:customLabels'")
            # Propagated labels are recomputed from fresh centroids by Node right after rebuild finishes.
            conn.execute("DELETE FROM Meta WHERE key = 'visualClusters:propagatedLabels'")
    finally:
        conn.close()


def export_knn_graph(
    out_path: str | Path,
    model_id: str,
    file_ids: list[str],
    X: np.ndarray,
    nn_inds: np.ndarray,
) -> None:
    """Save EVoC's neighbor indices with exact centered cosine similarities (atomic .npz).
    Self-edges are masked to similarity 0 so downstream graph diffusion ignores them."""
    n = X.shape[0]
    if n == 0 or nn_inds.ndim != 2 or nn_inds.shape[0] != n:
        return
    # Compute centered unit vectors for cosine similarity weights (avoids SigLIP2 cone bias)
    Xc = X - X.mean(axis=0, keepdims=True)
    norms = np.linalg.norm(Xc, axis=1, keepdims=True)
    Xc = Xc / np.maximum(norms, 1e-12)

    k = nn_inds.shape[1]
    inds = np.clip(nn_inds.astype(np.int32, copy=False), 0, n - 1)
    sims = np.empty((n, k), dtype=np.float16)
    row_ids = np.arange(n, dtype=np.int32)
    chunk = 16384
    for start in range(0, n, chunk):
        end = min(n, start + chunk)
        xc_b = Xc[start:end]  # (B, D)
        for col in range(k):
            nbr = inds[start:end, col]
            s = np.einsum("ij,ij->i", xc_b, Xc[nbr])
            s = np.where(nbr == row_ids[start:end], 0.0, np.clip(s, 0.0, 1.0))
            sims[start:end, col] = s.astype(np.float16)

    target = Path(out_path)
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_name(target.name + ".tmp.npz")
    np.savez(
        tmp,
        model=np.array(model_id),
        file_ids=np.array(file_ids, dtype="U"),
        indices=inds,
        sims=sims,
    )
    os.replace(tmp, target)


def main() -> int:
    die_with_parent()
    parser = argparse.ArgumentParser(description="Build visual groups from CLIP embeddings with EVoC.")
    parser.add_argument("--db", required=True)
    parser.add_argument("--model", required=True)
    parser.add_argument("--strictness", default="balanced", choices=["broad", "balanced", "tight"])
    parser.add_argument("--params", default="{}")
    parser.add_argument("--file-ids", default=None)
    parser.add_argument("--include-duplicates", action="store_true")
    parser.add_argument("--max-levels", type=int, default=3)
    parser.add_argument("--write-db", action="store_true")
    parser.add_argument("--out-json", default=None)
    parser.add_argument("--out-knn", default=None)
    args = parser.parse_args()

    if not args.write_db and not args.out_json:
        emit({"type": "error", "message": "Specify either --write-db or --out-json."})
        return 1

    t0 = time.monotonic()
    # Stamp before reading embeddings so files embedded while clustering runs
    # have updatedAt > builtAt and are detected as stale on the next check.
    built_at = int(round(time.time() * 1000))
    overrides = json.loads(args.params) if args.params else {}

    allowed_ids: set[str] | None = None
    if args.file_ids:
        with open(args.file_ids, "r", encoding="utf-8") as f:
            allowed_ids = set(json.load(f))

    progress("loading", 5, "Loading embeddings…")
    file_ids, X, file_tags = load_embeddings_and_tags(
        args.db,
        args.model,
        allowed_ids,
        include_duplicates=args.include_duplicates,
    )
    n = len(file_ids)
    if n < 4:
        emit({"type": "error", "message": f"Need at least 4 embedded images to group (found {n})."})
        return 1

    progress("loading", 15, f"Loaded {n:,} embeddings.")
    params = resolve_evoc_params(n, strictness=args.strictness, overrides=overrides)
    knn_out: dict[str, Any] | None = {} if args.out_knn else None
    layers, tree = run_evoc(X, params, on_progress=progress, knn_out=knn_out)

    if args.out_knn and knn_out and "nn_inds" in knn_out:
        progress("saving", 80, "Saving neighbor graph…")
        export_knn_graph(args.out_knn, args.model, file_ids, X, knn_out["nn_inds"])

    progress("summarizing", 82, "Building visual group tree…")
    nodes, members_by_id, unclustered_indices, level_count = build_clean_tree(
        X,
        file_ids,
        file_tags,
        layers,
        explicit_tree=tree,
        max_levels=max(1, args.max_levels),
    )

    duration_ms = int(round((time.monotonic() - t0) * 1000))
    root_count = sum(1 for node in nodes if node["parentId"] is None)
    clustered_files = n - len(unclustered_indices)

    meta_info = {
        "model": args.model,
        "strictness": args.strictness,
        "builtAt": built_at,
        "durationMs": duration_ms,
        "totalFiles": n,
        "clusteredFiles": clustered_files,
        "unclusteredCount": len(unclustered_indices),
        "unclusteredPreviewIds": [file_ids[i] for i in unclustered_indices[:4]],
        "groupCount": len(nodes),
        "rootCount": root_count,
        "levelCount": level_count,
    }

    if args.write_db:
        progress("saving", 90, f"Matching and saving {len(nodes):,} visual groups…")
        existing = load_existing_clusters(args.db)
        if existing:
            nodes, members_by_id = assign_stable_ids(nodes, members_by_id, file_ids, existing)
        write_canonical_to_db(args.db, nodes, members_by_id, file_ids, meta_info)
    else:
        progress("saving", 92, "Finalizing groups…")
        # Ephemeral ad-hoc regrouping output: flat list of groups with ordered fileIds.
        # Pick the finest level that has >= 2 groups (or level 0).
        by_level: dict[int, list[dict[str, Any]]] = {}
        for node in nodes:
            by_level.setdefault(node["level"], []).append(node)
        chosen_level = 0
        for lv in sorted(by_level.keys(), reverse=True):
            if len(by_level[lv]) >= 2:
                chosen_level = lv
                break
        chosen_nodes = by_level.get(chosen_level, nodes)
        # Account for every file not in the chosen display level so nothing silently vanishes.
        chosen_covered = np.zeros(len(file_ids), dtype=bool)
        for node in chosen_nodes:
            idxs = members_by_id.get(node["id"], [])
            if idxs:
                chosen_covered[idxs] = True
        chosen_unclustered = [int(i) for i in np.flatnonzero(~chosen_covered)]
        ephemeral_meta = {
            **meta_info,
            "clusteredFiles": n - len(chosen_unclustered),
            "unclusteredCount": len(chosen_unclustered),
            "unclusteredPreviewIds": [file_ids[i] for i in chosen_unclustered[:4]],
            "groupCount": len(chosen_nodes),
            "rootCount": len(chosen_nodes),
            "levelCount": 1 if chosen_nodes else 0,
        }
        ephemeral = {
            "meta": ephemeral_meta,
            "groups": [
                {
                    "id": node["id"],
                    "label": node["label"],
                    "size": node["size"],
                    "topTags": node["topTags"],
                    "previewIds": node["previewIds"],
                    "fileIds": [file_ids[i] for i in members_by_id[node["id"]]],
                }
                for node in chosen_nodes
            ],
            "unclusteredIds": [file_ids[i] for i in chosen_unclustered],
        }
        atomic_write_json(args.out_json, ephemeral)

    emit({
        "type": "done",
        "totalFiles": n,
        "groupCount": len(nodes),
        "rootCount": root_count,
        "levelCount": level_count,
        "durationMs": duration_ms,
    })
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        emit({"type": "error", "message": f"{type(exc).__name__}: {exc}"})
        raise SystemExit(1)
