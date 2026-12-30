"""Offline evaluation harness for refr's tag suggestion & classifier pipeline.

Reads a refr.db snapshot strictly read-only — no thumbnails or mutations needed.
Benchmarks candidate tag-scoring algorithms on three axes:
  1. Random holdout (overall P@20, P@60, R@60, R@200, AP, plus Hard-R@200 on
     the hardest 50% of held-out positives — the post-low-hanging-fruit tail).
  2. Broad-tag narrowing / mode collapse:
       2a. Child-subtree holdout (hide an entire child tag, see if the parent recovers it)
       2b. Visual-cluster holdout (4-means on positives, hide 1 cluster — works on flat broad tags)
  3. Simulated denial feedback (deny the top-10 false positives from round 1, retrain,
     measure whether the surrounding false-positive neighborhood actually drops).

Usage (from repo root, using the existing sidecar venv):
  ml/.venv/bin/python ml/eval_tags.py --db /path/to/prod-refr.db
  ml/.venv/bin/python ml/eval_tags.py --db /path/to/prod-refr.db --sidecar http://127.0.0.1:3777
  ml/.venv/bin/python ml/eval_tags.py --db /path/to/prod-refr.db --no-text
  ml/.venv/bin/python ml/eval_tags.py --db /path/to/prod-refr.db --tag artwork/furry --inspect
"""
from __future__ import annotations

import argparse
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import sys
import time
import urllib.request

import numpy as np
import torch

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import tagmath  # noqa: E402


# --------------------------------------------------------------------------- data loading


@dataclass
class Dataset:
    model_id: str
    mat: np.ndarray                 # (N, D) float32, L2-normalized, visible files only
    ids: list[str]                  # row -> fileId
    index: dict[str, int]           # fileId -> row
    folders: list[str]              # row -> parent directory of first path (or "")
    tag_rows: dict[str, np.ndarray] # tag (incl. descendants) -> sorted int64 rows
    direct_rows: dict[str, np.ndarray]
    children: dict[str, list[str]]  # tag -> immediate child tags with >= 1 row
    denials: dict[str, np.ndarray]  # tag -> denied int64 rows
    tagged_mask: np.ndarray         # (N,) bool: file has at least one tag
    text_embs: dict[str, np.ndarray] | None


def ancestors(name: str) -> list[str]:
    parts = name.split("/")
    return ["/".join(parts[: i + 1]) for i in range(len(parts))]


def parent_of(name: str) -> str | None:
    i = name.rfind("/")
    return None if i <= 0 else name[:i]


def root_of(name: str) -> str:
    return name.split("/", 1)[0]


def prettify(tag: str) -> str:
    return tag.replace("/", " ")


def ro_connect(db_path: Path) -> sqlite3.Connection:
    return sqlite3.connect(f"{db_path.resolve().as_uri()}?mode=ro", uri=True)


def table_exists(conn: sqlite3.Connection, name: str) -> bool:
    row = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", (name,)
    ).fetchone()
    return row is not None


def load_dataset(db_path: Path, model_id: str | None) -> Dataset:
    t0 = time.perf_counter()
    conn = ro_connect(db_path)
    try:
        if model_id is None:
            row = conn.execute(
                "SELECT model, COUNT(*) c FROM FileEmbedding GROUP BY model ORDER BY c DESC LIMIT 1"
            ).fetchone()
            if not row:
                raise SystemExit("No rows in FileEmbedding.")
            model_id = str(row[0])

        has_meta = table_exists(conn, "FileMeta")
        if has_meta:
            emb_sql = """
                SELECT fe.fileId, fe.vector, fe.fmt
                FROM FileEmbedding fe
                LEFT JOIN FileMeta fm ON fm.fileId = fe.fileId
                WHERE fe.model = ? AND fm.duplicateOf IS NULL
                ORDER BY fe.fileId
            """
        else:
            emb_sql = """
                SELECT fileId, vector, fmt FROM FileEmbedding WHERE model = ? ORDER BY fileId
            """
        rows = conn.execute(emb_sql, (model_id,)).fetchall()
        if not rows:
            raise SystemExit(f"No embeddings found for model={model_id!r}.")

        ids = [r[0] for r in rows]
        dim = len(rows[0][1]) // (2 if rows[0][2] == 1 else 4)
        mat = np.empty((len(rows), dim), dtype=np.float32)
        for i, (_, blob, fmt) in enumerate(rows):
            mat[i] = np.frombuffer(blob, dtype="<f2" if fmt == 1 else "<f4")
        # ensure unit norm (defensive)
        norms = np.linalg.norm(mat, axis=1, keepdims=True)
        mat /= np.maximum(norms, 1e-12)
        index = {fid: i for i, fid in enumerate(ids)}

        # First path folder per file (for pack/folder concentration metrics)
        folders = [""] * len(ids)
        for fid, p in conn.execute("SELECT fileId, MIN(path) FROM FilePath GROUP BY fileId"):
            r = index.get(fid)
            if r is not None and p:
                folders[r] = os.path.dirname(p)

        # Tag membership (hierarchical + direct)
        acc: dict[str, list[int]] = {}
        direct_acc: dict[str, list[int]] = {}
        tagged_mask = np.zeros(len(ids), dtype=bool)
        for name, fid in conn.execute(
            "SELECT t.name, ft.fileId FROM FileTag ft JOIN Tag t ON t.id = ft.tagId"
        ):
            r = index.get(fid)
            if r is None:
                continue
            tagged_mask[r] = True
            direct_acc.setdefault(name, []).append(r)
            for a in ancestors(name):
                acc.setdefault(a, []).append(r)

        tag_rows = {k: np.unique(np.asarray(v, dtype=np.int64)) for k, v in acc.items()}
        direct_rows = {k: np.unique(np.asarray(v, dtype=np.int64)) for k, v in direct_acc.items()}

        children: dict[str, list[str]] = {}
        for k in tag_rows:
            p = parent_of(k)
            if p is not None:
                children.setdefault(p, []).append(k)
        for v in children.values():
            v.sort()

        denials: dict[str, np.ndarray] = {}
        if table_exists(conn, "SuggestionDenial"):
            d_acc: dict[str, list[int]] = {}
            for tag_name, fid in conn.execute("SELECT tagName, fileId FROM SuggestionDenial"):
                r = index.get(fid)
                if r is not None:
                    d_acc.setdefault(tag_name, []).append(r)
            denials = {k: np.unique(np.asarray(v, dtype=np.int64)) for k, v in d_acc.items()}
    finally:
        conn.close()

    dt = time.perf_counter() - t0
    print(
        f"[load] {len(ids):,} files ({dim}d, model={model_id}), "
        f"{int(tagged_mask.sum()):,} tagged ({100.0 * tagged_mask.mean():.1f}%), "
        f"{len(tag_rows):,} tag nodes, {sum(len(v) for v in denials.values()):,} denials "
        f"in {dt:.1f}s",
        file=sys.stderr,
    )
    return Dataset(
        model_id=model_id,
        mat=mat,
        ids=ids,
        index=index,
        folders=folders,
        tag_rows=tag_rows,
        direct_rows=direct_rows,
        children=children,
        denials=denials,
        tagged_mask=tagged_mask,
        text_embs=None,
    )


def load_text_embeddings(
    ds: Dataset,
    tags: list[str],
    cache_path: Path | None,
    sidecar_url: str | None,
    no_text: bool,
) -> dict[str, np.ndarray] | None:
    if no_text or not tags:
        return None

    cached: dict[str, np.ndarray] = {}
    if cache_path and cache_path.exists():
        try:
            z = np.load(cache_path, allow_pickle=False)
            if str(z["model_id"].item()) == ds.model_id:
                keys = z["tags"].tolist()
                vecs = z["vectors"]
                for k, v in zip(keys, vecs):
                    cached[str(k)] = v.astype(np.float32)
        except Exception as e:
            print(f"[text] ignoring unreadable cache {cache_path}: {e}", file=sys.stderr)

    missing = sorted(set(tags) - set(cached))
    if missing:
        texts = [prettify(t) for t in missing]
        if sidecar_url:
            print(f"[text] encoding {len(missing)} tags via sidecar {sidecar_url}…", file=sys.stderr)
            vecs = _encode_via_sidecar(sidecar_url, texts)
        else:
            print(f"[text] loading open_clip to encode {len(missing)} tags…", file=sys.stderr)
            vecs = _encode_via_open_clip(ds.model_id, texts)
        for t, v in zip(missing, vecs):
            cached[t] = v
        if cache_path:
            try:
                cache_path.parent.mkdir(parents=True, exist_ok=True)
                all_tags = sorted(cached)
                all_vecs = np.stack([cached[t] for t in all_tags]).astype(np.float32)
                np.savez(
                    cache_path,
                    model_id=np.array(ds.model_id),
                    tags=np.array(all_tags),
                    vectors=all_vecs,
                )
                print(f"[text] saved {len(all_tags)} text embeddings to {cache_path}", file=sys.stderr)
            except Exception as e:
                print(f"[text] could not write cache {cache_path}: {e}", file=sys.stderr)
    else:
        print(f"[text] loaded {len(tags)} cached text embeddings from {cache_path}", file=sys.stderr)

    return cached


def _encode_via_sidecar(url: str, texts: list[str], batch_size: int = 256) -> np.ndarray:
    out = []
    endpoint = url.rstrip("/") + "/embed/text"
    for i in range(0, len(texts), batch_size):
        chunk = texts[i : i + batch_size]
        req = urllib.request.Request(
            endpoint,
            data=json.dumps({"texts": chunk}).encode("utf-8"),
            headers={"content-type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=120) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
        out.append(np.asarray(payload["vectors"], dtype=np.float32))
    return np.vstack(out)


def _load_tokenizer(model_name: str):
    import open_clip

    try:
        return open_clip.get_tokenizer(model_name)
    except OSError:
        # Offline fallback: transformers.AutoTokenizer tries to fetch config.json when only
        # open_clip_config.json + tokenizer.json exist in the HF cache.
        from huggingface_hub import snapshot_download
        from transformers import PreTrainedTokenizerFast

        cfg = open_clip.get_model_config(model_name) or {}
        tcfg = cfg.get("text_cfg") or {}
        repo = tcfg.get("hf_tokenizer_name")
        if not repo:
            raise
        snap = snapshot_download(repo, local_files_only=True)
        tok = PreTrainedTokenizerFast.from_pretrained(snap, local_files_only=True)
        ctx_len = int(tcfg.get("context_length", 64))
        clean_mode = (tcfg.get("tokenizer_kwargs") or {}).get("clean", "canonicalize")
        clean_fn = open_clip.tokenizer.get_clean_fn(clean_mode)

        def encode_fn(texts: list[str]) -> torch.Tensor:
            cleaned = [clean_fn(t) for t in texts]
            return tok(
                cleaned,
                return_tensors="pt",
                max_length=ctx_len,
                padding="max_length",
                truncation=True,
            ).input_ids

        return encode_fn


def _encode_via_open_clip(model_id: str, texts: list[str], batch_size: int = 128) -> np.ndarray:
    import open_clip

    if "__" not in model_id:
        raise SystemExit(f"Cannot split model_id {model_id!r} into model__pretrained.")
    model_name, pretrained = model_id.split("__", 1)
    device = "cuda" if torch.cuda.is_available() else "cpu"
    model, _, _ = open_clip.create_model_and_transforms(model_name, pretrained=pretrained)
    model = model.to(device).eval()
    tokenizer = _load_tokenizer(model_name)
    out = []
    with torch.inference_mode():
        for i in range(0, len(texts), batch_size):
            toks = tokenizer(texts[i : i + batch_size]).to(device)
            feats = model.encode_text(toks)
            feats = feats / feats.norm(dim=-1, keepdim=True)
            out.append(feats.cpu().numpy().astype(np.float32))
    return np.vstack(out)


# --------------------------------------------------------------------------- math helpers


def unit(v: np.ndarray) -> np.ndarray:
    n = float(np.linalg.norm(v))
    return (v / n).astype(np.float32) if n > 1e-12 else np.zeros_like(v, dtype=np.float32)


def spherical_kmeans(x: np.ndarray, k: int, rng: np.random.Generator, iters: int = 12) -> tuple[np.ndarray, np.ndarray]:
    """Fast k-means++ on L2-normalized rows. Returns (centers (K, D), labels (M,))."""
    m, d = x.shape
    k = min(k, m)
    if k <= 1:
        return unit(x.mean(axis=0))[None, :], np.zeros(m, dtype=np.int64)

    # k-means++ seeding via cosine distance (1 - dot)
    centers = np.empty((k, d), dtype=np.float32)
    centers[0] = x[int(rng.integers(0, m))]
    min_dist = np.maximum(0.0, 1.0 - x @ centers[0])
    for c in range(1, k):
        s = float(min_dist.sum())
        if s <= 1e-12:
            centers[c] = x[int(rng.integers(0, m))]
        else:
            probs = min_dist / s
            centers[c] = x[int(rng.choice(m, p=probs))]
        dist = np.maximum(0.0, 1.0 - x @ centers[c])
        min_dist = np.minimum(min_dist, dist)

    labels = np.zeros(m, dtype=np.int64)
    for _ in range(iters):
        sims = x @ centers.T
        new_labels = np.argmax(sims, axis=1)
        if np.array_equal(new_labels, labels):
            break
        labels = new_labels
        for c in range(k):
            mask = labels == c
            if np.any(mask):
                centers[c] = unit(x[mask].mean(axis=0))
            else:
                centers[c] = x[int(rng.integers(0, m))]
    return centers, labels


def train_logreg(
    x: np.ndarray,
    y: np.ndarray,
    sw: np.ndarray,
    l2: float,
    w0: np.ndarray,
    max_iter: int = 150,
) -> tuple[np.ndarray, float]:
    """Weighted logistic regression via L-BFGS, anchored to w0 (matches ml/server.py)."""
    X = torch.from_numpy(x)
    Y = torch.from_numpy(y)
    SW = torch.from_numpy(sw)
    W0 = torch.from_numpy(w0)
    w = W0.clone().requires_grad_(True)
    b = torch.zeros(1, requires_grad=True)
    opt = torch.optim.LBFGS([w, b], lr=1, max_iter=max_iter, line_search_fn="strong_wolfe")

    def closure():
        opt.zero_grad()
        logits = X @ w + b
        loss = (SW * torch.nn.functional.binary_cross_entropy_with_logits(logits, Y, reduction="none")).sum()
        loss = loss + 0.5 * l2 * ((w - W0) ** 2).sum()
        loss.backward()
        return loss

    with torch.enable_grad():
        opt.step(closure)
    return w.detach().numpy().astype(np.float32), float(b.detach()[0])


def zscore(scores: np.ndarray, valid_mask: np.ndarray) -> np.ndarray:
    vals = scores[valid_mask]
    mu = float(vals.mean())
    sd = float(vals.std()) + 1e-8
    return ((scores - mu) / sd).astype(np.float32)


# --------------------------------------------------------------------------- scoring methods


@dataclass
class TaskContext:
    ds: Dataset
    tag: str
    train_pos: np.ndarray          # known positives available to the method
    deny_rows: np.ndarray          # known denials available to the method
    blocked_pos: np.ndarray        # ALL positives to exclude from negatives? No: only train_pos is known!
    sibling_rows: np.ndarray       # sibling tag rows (excluding train_pos)
    domain_neg_rows: np.ndarray    # other tagged files (excluding train_pos, siblings, denials)
    text_emb: np.ndarray | None
    rng: np.random.Generator
    w_text: float = 0.5


def build_context(
    ds: Dataset,
    tag: str,
    train_pos: np.ndarray,
    deny_rows: np.ndarray | None = None,
    seed_salt: str = "",
    w_text: float = 0.5,
) -> TaskContext:
    rng = np.random.default_rng(tagmath.seed_for(tag + seed_salt))
    den = np.setdiff1d(
        ds.denials.get(tag, np.zeros(0, dtype=np.int64)) if deny_rows is None else deny_rows,
        train_pos,
    )
    parent = parent_of(tag)
    sib_list = [ds.tag_rows[k] for k in (ds.children.get(parent, []) if parent else []) if k != tag]
    sib_all = np.unique(np.concatenate(sib_list)) if sib_list else np.zeros(0, dtype=np.int64)
    sib = np.setdiff1d(np.setdiff1d(sib_all, train_pos), den)

    # Other tagged files in the same root first, else any tagged file outside train_pos/sib/den.
    # Crucially, held-out test_pos are NOT excluded here (the model doesn't know them!),
    # except that held-out positives carrying only `tag` ARE in tagged_mask — so to avoid
    # pretending a held-out positive has "another tag", only include files carrying a tag
    # NOT under `tag` and NOT an ancestor of `tag`!
    root = root_of(tag)
    same_root = ds.tag_rows.get(root, np.zeros(0, dtype=np.int64))
    # Safe disjoint-branch tagged pool: union of top-level roots != root, plus siblings
    # and cousins under the same root whose subtree is disjoint from `tag`.
    disjoint_same_root: list[np.ndarray] = []
    if root != tag:
        for anc in ancestors(tag)[:-1]:
            for ch in ds.children.get(anc, []):
                if ch != tag and not tag.startswith(ch + "/"):
                    disjoint_same_root.append(ds.tag_rows[ch])
    disjoint_other_roots = [
        rows for k, rows in ds.tag_rows.items()
        if "/" not in k and k != root
    ]
    cand_same = np.unique(np.concatenate(disjoint_same_root)) if disjoint_same_root else np.zeros(0, dtype=np.int64)
    cand_other = np.unique(np.concatenate(disjoint_other_roots)) if disjoint_other_roots else np.zeros(0, dtype=np.int64)
    # Prefer same-root disjoint tags (same domain, e.g. other fanart), top up with other roots
    cand_same = np.setdiff1d(np.setdiff1d(cand_same, train_pos), np.union1d(sib, den))
    cand_other = np.setdiff1d(np.setdiff1d(cand_other, train_pos), np.union1d(np.union1d(sib, den), cand_same))
    # Keep track of same_root for reference, pass concatenated ordered pool (same-root first)
    _ = same_root
    domain_neg = np.concatenate([cand_same, cand_other]) if (len(cand_same) or len(cand_other)) else np.zeros(0, dtype=np.int64)

    text_emb = ds.text_embs.get(tag) if ds.text_embs is not None else None
    return TaskContext(
        ds=ds,
        tag=tag,
        train_pos=train_pos,
        deny_rows=den,
        blocked_pos=train_pos,
        sibling_rows=sib,
        domain_neg_rows=domain_neg,
        text_emb=text_emb,
        rng=rng,
        w_text=w_text,
    )


def _tag_vector(ctx: TaskContext, adaptive_text: bool = False) -> tuple[np.ndarray, float]:
    pos = ctx.train_pos
    if len(pos) > 2000:
        pos = ctx.rng.choice(pos, 2000, replace=False)
    centroid = unit(ctx.ds.mat[pos].mean(axis=0))
    if ctx.text_emb is None:
        return centroid, 0.0
    if not adaptive_text:
        w = ctx.w_text
    else:
        # SigLIP2 text-image cosines for matching tags are typically ~0.12-0.25;
        # weak/obscure/NSFW tags sit near 0.0-0.06. Scale text weight by alignment.
        align = max(0.0, float(centroid @ ctx.text_emb))
        w = float(np.clip(ctx.w_text * (align / 0.18), 0.05, 0.55))
    return unit(w * ctx.text_emb + (1.0 - w) * centroid), w


def _stratified_pos_weights(ctx: TaskContext, pos: np.ndarray) -> np.ndarray:
    """Balance positive weight across immediate child subtrees so one huge child
    doesn't drown out minority children."""
    kids = ctx.ds.children.get(ctx.tag, [])
    if len(kids) < 2:
        return np.ones(len(pos), dtype=np.float32)
    pos_set_idx = {int(r): i for i, r in enumerate(pos)}
    bucket = np.full(len(pos), -1, dtype=np.int64)
    for b, ch in enumerate(kids):
        for r in ctx.ds.tag_rows[ch]:
            idx = pos_set_idx.get(int(r))
            if idx is not None and bucket[idx] == -1:
                bucket[idx] = b
    # Bare-parent rows (not in any child) form their own bucket
    w = np.ones(len(pos), dtype=np.float32)
    counts: dict[int, int] = {}
    for b in bucket:
        counts[int(b)] = counts.get(int(b), 0) + 1
    # Square-root inverse frequency: flattens extreme 100:1 skew without over-amplifying 1-file tags
    for i, b in enumerate(bucket):
        w[i] = 1.0 / np.sqrt(counts[int(b)])
    return w


def score_text_only(ctx: TaskContext) -> np.ndarray:
    if ctx.text_emb is None:
        return np.zeros(len(ctx.ds.mat), dtype=np.float32)
    return (ctx.ds.mat @ ctx.text_emb).astype(np.float32)


def score_centroid(ctx: TaskContext) -> np.ndarray:
    v, _ = _tag_vector(ctx, adaptive_text=False)
    return (ctx.ds.mat @ v).astype(np.float32)


def score_anchored_v2(ctx: TaskContext) -> np.ndarray:
    """Exact mirror of production CLASSIFIER (anchored-v2) in ml.ts + server.py."""
    prior, _ = _tag_vector(ctx, adaptive_text=False)
    if len(ctx.train_pos) < 10:
        return (ctx.ds.mat @ prior).astype(np.float32)

    n = len(ctx.ds.mat)
    pos = ctx.rng.choice(ctx.train_pos, 2000, replace=False) if len(ctx.train_pos) > 2000 else ctx.train_pos
    deny = ctx.deny_rows
    sib = ctx.rng.choice(ctx.sibling_rows, 1000, replace=False) if len(ctx.sibling_rows) > 1000 else ctx.sibling_rows

    blocked = np.zeros(n, dtype=bool)
    blocked[ctx.train_pos] = True
    blocked[deny] = True
    blocked[sib] = True
    pool = np.flatnonzero(~blocked)
    rand = ctx.rng.choice(pool, 3000, replace=False) if len(pool) > 3000 else pool
    if len(deny) + len(sib) + len(rand) == 0:
        return (ctx.ds.mat @ prior).astype(np.float32)

    rows = np.concatenate([pos, deny, sib, rand])
    y = np.concatenate([np.ones(len(pos)), np.zeros(len(deny) + len(sib) + len(rand))]).astype(np.float32)
    neg_w = np.concatenate([
        np.full(len(deny), 3.0),
        np.full(len(sib), 1.5),
        np.ones(len(rand)),
    ])
    sw = np.concatenate([
        np.full(len(pos), 0.5 / len(pos)),
        0.5 * neg_w / neg_w.sum(),
    ]).astype(np.float32)
    w0 = (20.0 * prior).astype(np.float32)
    w, _ = train_logreg(ctx.ds.mat[rows], y, sw, l2=3e-2, w0=w0)
    return (ctx.ds.mat @ unit(w)).astype(np.float32)


def score_pu_logreg(ctx: TaskContext) -> np.ndarray:
    """Improved linear classifier:
    - Adaptive text weight in the prior
    - Child-stratified positive weights (reduces large-child dominance)
    - Dedicated weight budget for manual denials (no longer drowned by 3000 randoms)
    - Hard y=0 negatives from siblings + other tagged branches (same domain first)
    - Soft PU targets (y=0.08, smaller weight) for untagged background so unseen
      sub-modes in the untagged backlog aren't actively pushed away.
    """
    prior, _ = _tag_vector(ctx, adaptive_text=True)
    if len(ctx.train_pos) < 10:
        return (ctx.ds.mat @ prior).astype(np.float32)

    n = len(ctx.ds.mat)
    pos = ctx.rng.choice(ctx.train_pos, 2000, replace=False) if len(ctx.train_pos) > 2000 else ctx.train_pos
    pos_w = _stratified_pos_weights(ctx, pos)
    pos_w = 0.5 * pos_w / pos_w.sum()

    deny = ctx.deny_rows
    sib = ctx.rng.choice(ctx.sibling_rows, 1000, replace=False) if len(ctx.sibling_rows) > 1000 else ctx.sibling_rows
    # Domain negatives: prefer same-root disjoint tags (which sit first in domain_neg_rows)
    if len(ctx.domain_neg_rows) > 1500:
        # Take up to 1000 from front (same-root) + 500 random from the rest
        head = ctx.domain_neg_rows[:1000]
        tail = ctx.domain_neg_rows[1000:]
        dom = np.concatenate([head, ctx.rng.choice(tail, min(500, len(tail)), replace=False)])
    else:
        dom = ctx.domain_neg_rows

    blocked = np.zeros(n, dtype=bool)
    blocked[ctx.train_pos] = True
    blocked[deny] = True
    blocked[sib] = True
    blocked[dom] = True
    pool = np.flatnonzero(~blocked)
    rand = ctx.rng.choice(pool, 1500, replace=False) if len(pool) > 1500 else pool

    # Dedicated negative-side weight budgets summing to 0.5
    parts_rows = [pos]
    parts_y = [np.ones(len(pos), dtype=np.float32)]
    parts_sw = [pos_w.astype(np.float32)]

    neg_total = 0.5
    deny_budget = min(0.20, 0.025 * len(deny)) if len(deny) else 0.0
    rem = neg_total - deny_budget

    # Split remaining negative budget across siblings, disjoint tagged, and soft-PU random
    w_sib = 0.45 if len(sib) else 0.0
    w_dom = 0.35 if len(dom) else 0.0
    w_rnd = 0.20 if len(rand) else 0.0
    ws = w_sib + w_dom + w_rnd
    if ws <= 0 and deny_budget <= 0:
        return (ctx.ds.mat @ prior).astype(np.float32)

    if len(deny):
        parts_rows.append(deny)
        parts_y.append(np.zeros(len(deny), dtype=np.float32))
        parts_sw.append(np.full(len(deny), deny_budget / len(deny), dtype=np.float32))
    if len(sib):
        parts_rows.append(sib)
        parts_y.append(np.zeros(len(sib), dtype=np.float32))
        parts_sw.append(np.full(len(sib), (rem * w_sib / ws) / len(sib), dtype=np.float32))
    if len(dom):
        parts_rows.append(dom)
        parts_y.append(np.zeros(len(dom), dtype=np.float32))
        parts_sw.append(np.full(len(dom), (rem * w_dom / ws) / len(dom), dtype=np.float32))
    if len(rand):
        parts_rows.append(rand)
        # Soft label: acknowledges untagged background contains unlabeled positives
        parts_y.append(np.full(len(rand), 0.08, dtype=np.float32))
        parts_sw.append(np.full(len(rand), (rem * w_rnd / ws) / len(rand), dtype=np.float32))

    rows = np.concatenate(parts_rows)
    y = np.concatenate(parts_y)
    sw = np.concatenate(parts_sw)
    # Slightly weaker prior pull when denials exist so rejections can move the boundary
    l2 = 1.5e-2 if len(deny) else 2.5e-2
    w0 = (16.0 * prior).astype(np.float32)
    w, _ = train_logreg(ctx.ds.mat[rows], y, sw, l2=l2, w0=w0)
    return (ctx.ds.mat @ unit(w)).astype(np.float32)


def score_multi_proto(ctx: TaskContext) -> np.ndarray:
    """Multi-prototype spherical k-means + log-sum-exp pooling + adaptive text + denial repulsion.
    Preserves minority visual sub-modes instead of averaging them into one centroid."""
    pos = ctx.train_pos
    if len(pos) > 3000:
        pos = ctx.rng.choice(pos, 3000, replace=False)
    x_pos = ctx.ds.mat[pos]
    k = int(np.clip(np.sqrt(len(pos) / 3.0), 2, 10)) if len(pos) >= 12 else 1
    centers, _ = spherical_kmeans(x_pos, k, ctx.rng)

    # Smooth max over prototypes: tau * log(mean(exp(sim / tau)))
    tau = 0.07
    sims = ctx.ds.mat @ centers.T  # (N, K)
    mx = sims.max(axis=1, keepdims=True)
    lse = (mx[:, 0] + tau * np.log(np.exp((sims - mx) / tau).mean(axis=1))).astype(np.float32)

    # Adaptive text blend
    if ctx.text_emb is not None:
        centroid = unit(x_pos.mean(axis=0))
        align = max(0.0, float(centroid @ ctx.text_emb))
        w_t = float(np.clip(ctx.w_text * (align / 0.18), 0.05, 0.45))
        text_sim = (ctx.ds.mat @ ctx.text_emb).astype(np.float32)
        score = (1.0 - w_t) * lse + w_t * text_sim
    else:
        score = lse

    # Repel from explicit denials (and lightly from sibling prototypes)
    if len(ctx.deny_rows):
        d_mat = ctx.ds.mat[ctx.deny_rows[:200]]
        d_sim = (ctx.ds.mat @ d_mat.T).max(axis=1)
        score = score - 0.35 * np.maximum(0.0, d_sim - 0.45)
    if len(ctx.sibling_rows) >= 5:
        s_rows = ctx.rng.choice(ctx.sibling_rows, min(1500, len(ctx.sibling_rows)), replace=False)
        sk = int(np.clip(np.sqrt(len(s_rows) / 10.0), 2, 8))
        s_centers, _ = spherical_kmeans(ctx.ds.mat[s_rows], sk, ctx.rng)
        s_sim = (ctx.ds.mat @ s_centers.T).max(axis=1)
        score = score - 0.25 * np.maximum(0.0, s_sim - 0.40)

    return score.astype(np.float32)


def score_local_knn(ctx: TaskContext, topk: int = 5) -> np.ndarray:
    """Chunked top-k cosine similarity to training positives + adaptive text - denial repulsion."""
    pos = ctx.train_pos
    if len(pos) > 1000:
        pos = ctx.rng.choice(pos, 1000, replace=False)
    x_pos = ctx.ds.mat[pos]
    k = min(topk, len(pos))

    n = len(ctx.ds.mat)
    knn_score = np.empty(n, dtype=np.float32)
    chunk = 8192
    for start in range(0, n, chunk):
        end = min(n, start + chunk)
        sims = ctx.ds.mat[start:end] @ x_pos.T  # (chunk, P)
        if k == len(pos):
            knn_score[start:end] = sims.mean(axis=1)
        else:
            part = np.partition(sims, -k, axis=1)[:, -k:]
            knn_score[start:end] = part.mean(axis=1)

    if ctx.text_emb is not None:
        centroid = unit(x_pos.mean(axis=0))
        align = max(0.0, float(centroid @ ctx.text_emb))
        w_t = float(np.clip(ctx.w_text * (align / 0.18), 0.05, 0.40))
        score = (1.0 - w_t) * knn_score + w_t * (ctx.ds.mat @ ctx.text_emb)
    else:
        score = knn_score

    if len(ctx.deny_rows):
        d_mat = ctx.ds.mat[ctx.deny_rows[:200]]
        d_sim = (ctx.ds.mat @ d_mat.T).max(axis=1)
        score = score - 0.35 * np.maximum(0.0, d_sim - 0.45)

    return score.astype(np.float32)


def score_hybrid(ctx: TaskContext) -> np.ndarray:
    """Z-score blend of pu_logreg (global discriminative boundary) + multi_proto (multi-modal recall)."""
    s1 = score_pu_logreg(ctx)
    s2 = score_multi_proto(ctx)
    valid = np.ones(len(ctx.ds.mat), dtype=bool)
    valid[ctx.train_pos] = False
    return (0.5 * zscore(s1, valid) + 0.5 * zscore(s2, valid)).astype(np.float32)


METHODS = {
    "text_only": score_text_only,
    "centroid": score_centroid,
    "anchored_v2": score_anchored_v2,
    "pu_logreg": score_pu_logreg,
    "multi_proto": score_multi_proto,
    "local_knn": score_local_knn,
    "hybrid": score_hybrid,
}


# --------------------------------------------------------------------------- metrics


@dataclass
class EvalResult:
    p20: float
    p60: float
    r60: float
    r200: float
    ap: float
    hard_r200: float
    max_folder60: int


def evaluate_scores(
    scores: np.ndarray,
    train_pos: np.ndarray,
    test_pos: np.ndarray,
    hard_test_pos: np.ndarray,
    folders: list[str],
) -> EvalResult:
    s = scores.copy()
    s[train_pos] = -np.inf

    m = len(test_pos)
    if m == 0:
        return EvalResult(0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0)

    top_k = min(200, len(s))
    top200 = np.argpartition(-s, top_k - 1)[:top_k]
    top200 = top200[np.argsort(-s[top200])]

    test_set = set(int(i) for i in test_pos)
    hard_set = set(int(i) for i in hard_test_pos)

    hits20 = sum(1 for i in top200[:20] if int(i) in test_set)
    hits60 = sum(1 for i in top200[:60] if int(i) in test_set)
    hits200 = sum(1 for i in top200 if int(i) in test_set)
    hard_hits200 = sum(1 for i in top200 if int(i) in hard_set)

    # Exact Average Precision: only need scores >= min(test_scores)
    test_scores = s[test_pos]
    min_ts = float(test_scores.min())
    above_idx = np.flatnonzero(s >= min_ts)
    order = above_idx[np.argsort(-s[above_idx], kind="mergesort")]
    is_pos = np.isin(order, test_pos)
    pos_ranks = np.flatnonzero(is_pos) + 1  # 1-based
    ap = float((np.arange(1, len(pos_ranks) + 1) / pos_ranks).sum() / m)

    # Folder concentration in top 60 (measures pack-flooding)
    f_counts: dict[str, int] = {}
    for i in top200[:60]:
        f = folders[int(i)]
        if f:
            f_counts[f] = f_counts.get(f, 0) + 1
    max_f = max(f_counts.values(), default=0)

    return EvalResult(
        p20=hits20 / 20.0,
        p60=hits60 / 60.0,
        r60=hits60 / m,
        r200=hits200 / m,
        ap=ap,
        hard_r200=hard_hits200 / max(1, len(hard_test_pos)),
        max_folder60=max_f,
    )


def hard_half(mat: np.ndarray, train_pos: np.ndarray, test_pos: np.ndarray) -> np.ndarray:
    """The 50% of held-out positives furthest from the training centroid (post-low-hanging-fruit tail)."""
    c = unit(mat[train_pos].mean(axis=0))
    sims = mat[test_pos] @ c
    order = np.argsort(sims)
    return test_pos[order[: max(1, len(test_pos) // 2)]]


# --------------------------------------------------------------------------- benchmarks


def select_eval_tags(ds: Dataset, min_pos: int, max_tags: int, only_tags: list[str] | None) -> list[str]:
    if only_tags:
        missing = [t for t in only_tags if t not in ds.tag_rows]
        if missing:
            raise SystemExit(f"Tag(s) not found in DB: {', '.join(missing)}")
        return only_tags

    elig = [t for t, rows in ds.tag_rows.items() if len(rows) >= min_pos]
    elig.sort(key=lambda t: (-len(ds.tag_rows[t]), t))
    if max_tags <= 0 or len(elig) <= max_tags:
        return elig

    # Stratified sample across small (min..49), medium (50..199), large (200+)
    small = [t for t in elig if len(ds.tag_rows[t]) < 50]
    med = [t for t in elig if 50 <= len(ds.tag_rows[t]) < 200]
    large = [t for t in elig if len(ds.tag_rows[t]) >= 200]
    rng = np.random.default_rng(42)
    picked: list[str] = []
    buckets = [b for b in (large, med, small) if b]
    per = max(1, max_tags // len(buckets))
    for b in buckets:
        idx = rng.choice(len(b), min(len(b), per), replace=False)
        picked.extend(b[i] for i in sorted(idx))
    # Fill remainder if any bucket was smaller than `per`
    rem = [t for t in elig if t not in set(picked)]
    if len(picked) < max_tags and rem:
        idx = rng.choice(len(rem), min(len(rem), max_tags - len(picked)), replace=False)
        picked.extend(rem[i] for i in sorted(idx))
    return picked


def run_random_holdout(
    ds: Dataset, tags: list[str], method_names: list[str], holdout_frac: float, w_text: float
) -> dict[str, dict[str, EvalResult]]:
    """Returns results[tag][method] = EvalResult."""
    results: dict[str, dict[str, EvalResult]] = {}
    for ti, tag in enumerate(tags, 1):
        rows = ds.tag_rows[tag]
        rng = np.random.default_rng(tagmath.seed_for("split:" + tag))
        n_test = max(2, int(round(len(rows) * holdout_frac)))
        perm = rng.permutation(rows)
        test_pos = np.sort(perm[:n_test])
        train_pos = np.sort(perm[n_test:])
        if len(train_pos) < 5:
            continue
        hard = hard_half(ds.mat, train_pos, test_pos)
        results[tag] = {}
        for m in method_names:
            ctx = build_context(ds, tag, train_pos, w_text=w_text)
            scores = METHODS[m](ctx)
            results[tag][m] = evaluate_scores(scores, train_pos, test_pos, hard, ds.folders)
        if ti % 10 == 0 or ti == len(tags):
            print(f"[bench1 random] {ti}/{len(tags)} tags", file=sys.stderr)
    return results


def run_child_holdout(
    ds: Dataset, tags: list[str], method_names: list[str], min_child: int, w_text: float
) -> dict[str, dict[str, EvalResult]]:
    """Hide an entire child subtree of a parent tag; see if the parent recovers it."""
    tasks: list[tuple[str, str, np.ndarray, np.ndarray]] = []
    for parent in tags:
        kids = [c for c in ds.children.get(parent, []) if len(ds.tag_rows[c]) >= min_child]
        if len(kids) < 2:
            continue
        parent_all = ds.tag_rows[parent]
        for child in kids:
            test_pos = ds.tag_rows[child]
            train_pos = np.setdiff1d(parent_all, test_pos)
            if len(train_pos) < 10:
                continue
            tasks.append((parent, child, train_pos, test_pos))

    results: dict[str, dict[str, EvalResult]] = {}
    for i, (parent, child, train_pos, test_pos) in enumerate(tasks, 1):
        key = f"{parent}  [held-out child: {child.split('/')[-1]} ({len(test_pos)})]"
        hard = hard_half(ds.mat, train_pos, test_pos)
        results[key] = {}
        for m in method_names:
            ctx = build_context(ds, parent, train_pos, seed_salt="|ch:" + child, w_text=w_text)
            scores = METHODS[m](ctx)
            results[key][m] = evaluate_scores(scores, train_pos, test_pos, hard, ds.folders)
        if i % 10 == 0 or i == len(tasks):
            print(f"[bench2a child-holdout] {i}/{len(tasks)} splits", file=sys.stderr)
    return results


def run_cluster_holdout(
    ds: Dataset, tags: list[str], method_names: list[str], min_pos_cluster: int, w_text: float
) -> dict[str, dict[str, EvalResult]]:
    """Split a tag's positives into 4 visual clusters via spherical k-means, hold out
    2 clusters (one at a time) to test mode-collapse even on flat broad tags."""
    tasks: list[tuple[str, int, np.ndarray, np.ndarray]] = []
    for tag in tags:
        rows = ds.tag_rows[tag]
        if len(rows) < min_pos_cluster:
            continue
        rng = np.random.default_rng(tagmath.seed_for("cluster:" + tag))
        _, labels = spherical_kmeans(ds.mat[rows], k=4, rng=rng)
        # Pick up to 2 clusters with >= 8 items
        valid_clusters = [c for c in range(4) if int((labels == c).sum()) >= 8]
        for c in valid_clusters[:2]:
            test_pos = rows[labels == c]
            train_pos = rows[labels != c]
            if len(train_pos) < 10:
                continue
            tasks.append((tag, c, train_pos, test_pos))

    results: dict[str, dict[str, EvalResult]] = {}
    for i, (tag, c, train_pos, test_pos) in enumerate(tasks, 1):
        key = f"{tag}  [cluster {c} ({len(test_pos)})]"
        hard = hard_half(ds.mat, train_pos, test_pos)
        results[key] = {}
        for m in method_names:
            ctx = build_context(ds, tag, train_pos, seed_salt=f"|cl:{c}", w_text=w_text)
            scores = METHODS[m](ctx)
            results[key][m] = evaluate_scores(scores, train_pos, test_pos, hard, ds.folders)
        if i % 10 == 0 or i == len(tasks):
            print(f"[bench2b cluster-holdout] {i}/{len(tasks)} splits", file=sys.stderr)
    return results


def run_denial_test(
    ds: Dataset, tags: list[str], method_names: list[str], w_text: float
) -> dict[str, dict[str, float]]:
    """Simulate clicking X on the top-10 false positives from round 1, retrain,
    and measure:
      - fp_nbr_drop: average rank drop (positive = moved DOWN, better) of the
        50 nearest neighbors of those 10 denied false positives.
      - recall_delta: change in held-out R@200 (near 0 or positive = safe).
    """
    elig = [t for t in tags if len(ds.tag_rows[t]) >= 25][:20]
    if not elig:
        return {}
    agg: dict[str, list[tuple[float, float]]] = {m: [] for m in method_names}

    for tag in elig:
        rows = ds.tag_rows[tag]
        rng = np.random.default_rng(tagmath.seed_for("deny:" + tag))
        n_test = max(5, int(round(len(rows) * 0.2)))
        perm = rng.permutation(rows)
        test_pos = np.sort(perm[:n_test])
        train_pos = np.sort(perm[n_test:])
        all_pos_set = set(int(i) for i in rows)

        for m in method_names:
            ctx1 = build_context(ds, tag, train_pos, deny_rows=np.zeros(0, dtype=np.int64), w_text=w_text)
            s1 = METHODS[m](ctx1)
            r1 = evaluate_scores(s1, train_pos, test_pos, test_pos, ds.folders)

            # Top-10 false positives in round 1 (not in rows at all)
            s1_masked = s1.copy()
            s1_masked[train_pos] = -np.inf
            top = np.argpartition(-s1_masked, min(200, len(s1) - 1))[:200]
            top = top[np.argsort(-s1_masked[top])]
            fps = [int(i) for i in top if int(i) not in all_pos_set][:10]
            if len(fps) < 5:
                continue
            deny_arr = np.asarray(fps, dtype=np.int64)

            # Find the 50 closest non-positive neighbors of those 10 FPs (the noisy FP cluster)
            fp_sims = (ds.mat @ ds.mat[deny_arr].T).max(axis=1)
            fp_sims[rows] = -np.inf
            fp_sims[deny_arr] = -np.inf
            k_nbr = min(50, len(fp_sims) - len(rows) - len(deny_arr))
            if k_nbr < 5:
                continue
            fp_nbrs = np.argpartition(-fp_sims, k_nbr - 1)[:k_nbr]

            # Round 2 with denials
            ctx2 = build_context(ds, tag, train_pos, deny_rows=deny_arr, w_text=w_text)
            s2 = METHODS[m](ctx2)
            r2 = evaluate_scores(s2, train_pos, test_pos, test_pos, ds.folders)

            # Measure percentile drop of fp_nbrs (fraction of catalog they fell past)
            s1_m = s1.copy()
            s2_m = s2.copy()
            s1_m[train_pos] = -np.inf
            s2_m[train_pos] = -np.inf
            # Fraction of catalog scoring higher than each fp_nbr (higher = further down = better)
            # Approximate fast via sampled 5000 background items
            bg = rng.choice(len(s1), min(5000, len(s1)), replace=False)
            rank1 = (s1_m[bg][None, :] > s1_m[fp_nbrs][:, None]).mean(axis=1).mean()
            rank2 = (s2_m[bg][None, :] > s2_m[fp_nbrs][:, None]).mean(axis=1).mean()
            agg[m].append((float(rank2 - rank1), float(r2.r200 - r1.r200)))

    out: dict[str, dict[str, float]] = {}
    for m, pairs in agg.items():
        if not pairs:
            continue
        out[m] = {
            "fp_cluster_drop_pct": 100.0 * float(np.mean([p[0] for p in pairs])),
            "recall200_delta": float(np.mean([p[1] for p in pairs])),
            "n_tags": float(len(pairs)),
        }
    return out


# --------------------------------------------------------------------------- reporting


def print_table(title: str, results: dict[str, dict[str, EvalResult]], method_names: list[str]) -> None:
    if not results:
        print(f"\n=== {title}: (no eligible tags/splits) ===")
        return
    print(f"\n=== {title} (n={len(results)}) ===")
    hdr = f"{'method':<14} {'P@20':>7} {'P@60':>7} {'R@60':>7} {'R@200':>7} {'HardR200':>9} {'AP':>7} {'MaxF@60':>8}"
    print(hdr)
    print("-" * len(hdr))
    for m in method_names:
        vals = [r[m] for r in results.values() if m in r]
        if not vals:
            continue
        print(
            f"{m:<14} "
            f"{np.mean([v.p20 for v in vals]):>7.3f} "
            f"{np.mean([v.p60 for v in vals]):>7.3f} "
            f"{np.mean([v.r60 for v in vals]):>7.3f} "
            f"{np.mean([v.r200 for v in vals]):>7.3f} "
            f"{np.mean([v.hard_r200 for v in vals]):>9.3f} "
            f"{np.mean([v.ap for v in vals]):>7.3f} "
            f"{np.mean([v.max_folder60 for v in vals]):>8.1f}"
        )


def print_text_alignment_report(ds: Dataset, tags: list[str]) -> None:
    if ds.text_embs is None:
        return
    scored = []
    for t in tags:
        te = ds.text_embs.get(t)
        if te is None or len(ds.tag_rows[t]) < 5:
            continue
        c = unit(ds.mat[ds.tag_rows[t]].mean(axis=0))
        scored.append((float(c @ te), len(ds.tag_rows[t]), t))
    if not scored:
        return
    scored.sort()
    print("\n=== Text-to-centroid cosine alignment (low = SigLIP doesn't know tag name) ===")
    print("Lowest 10:")
    for cos, cnt, t in scored[:10]:
        print(f"  {cos:+.3f}  ({cnt:5d} files)  {t}")
    if len(scored) > 10:
        print("Highest 10:")
        for cos, cnt, t in scored[-10:][::-1]:
            print(f"  {cos:+.3f}  ({cnt:5d} files)  {t}")


def inspect_tag(ds: Dataset, tag: str, method_names: list[str], w_text: float) -> None:
    rows = ds.tag_rows[tag]
    print(f"\n=== Inspect: {tag} ({len(rows)} positives, {len(ds.denials.get(tag, []))} denials) ===")
    if ds.text_embs and tag in ds.text_embs:
        c = unit(ds.mat[rows].mean(axis=0))
        print(f"  text-centroid cosine: {float(c @ ds.text_embs[tag]):+.3f}")
    kids = ds.children.get(tag, [])
    if kids:
        kid_str = ", ".join(f"{k.split('/')[-1]}={len(ds.tag_rows[k])}" for k in kids[:12])
        print(f"  children ({len(kids)}): {kid_str}")

    for m in method_names:
        ctx = build_context(ds, tag, rows, w_text=w_text)
        s = METHODS[m](ctx)
        s[rows] = -np.inf
        top60 = np.argpartition(-s, min(60, len(s) - 1))[:60]
        top60 = top60[np.argsort(-s[top60])]
        # Count folders in top 60
        f_counts: dict[str, int] = {}
        for i in top60:
            f = ds.folders[int(i)] or "(no path)"
            f_counts[f] = f_counts.get(f, 0) + 1
        top_folders = sorted(f_counts.items(), key=lambda kv: -kv[1])[:3]
        f_summary = ", ".join(f"{os.path.basename(f) or f}:{c}" for f, c in top_folders)
        print(f"  {m:<14} unique_folders@60={len(f_counts):>2}  top_folders=[{f_summary}]")


# --------------------------------------------------------------------------- CLI


def main() -> None:
    p = argparse.ArgumentParser(description="Offline tag-suggestion evaluator for refr.db")
    p.add_argument("--db", required=True, type=Path, help="Path to refr.db (opened read-only)")
    p.add_argument("--model", default=None, help="FileEmbedding.model to evaluate (default: most common)")
    p.add_argument("--sidecar", default=None, help="Running sidecar URL for /embed/text (e.g. http://127.0.0.1:3777)")
    p.add_argument("--no-text", action="store_true", help="Skip text embeddings (image-only, fastest)")
    p.add_argument("--text-cache", type=Path, default=None, help="Path to .npz cache for tag text embeddings")
    p.add_argument(
        "--methods",
        default="centroid,anchored_v2,pu_logreg,multi_proto,local_knn,hybrid",
        help=f"Comma-separated methods from: {','.join(METHODS)}",
    )
    p.add_argument("--min-pos", type=int, default=20, help="Min positives for a tag in random holdout (default: 20)")
    p.add_argument("--min-child", type=int, default=10, help="Min positives for a held-out child tag (default: 10)")
    p.add_argument("--min-cluster", type=int, default=40, help="Min positives for visual-cluster holdout (default: 40)")
    p.add_argument("--max-tags", type=int, default=60, help="Max tags to evaluate (0 = all; default: 60 stratified)")
    p.add_argument("--holdout", type=float, default=0.2, help="Random holdout fraction (default: 0.2)")
    p.add_argument("--w-text", type=float, default=0.5, help="Baseline text weight (default: 0.5)")
    p.add_argument("--tag", action="append", default=None, help="Evaluate only specific tag(s) (repeatable)")
    p.add_argument("--inspect", action="store_true", help="Also print top-60 folder breakdown for selected --tag(s)")
    p.add_argument("--skip-denial", action="store_true", help="Skip simulated denial-feedback test")
    p.add_argument("--json", type=Path, default=None, help="Optional path to dump raw per-tag metrics JSON")
    args = p.parse_args()

    method_names = [m.strip() for m in args.methods.split(",") if m.strip()]
    unknown = [m for m in method_names if m not in METHODS]
    if unknown:
        raise SystemExit(f"Unknown method(s): {', '.join(unknown)}. Valid: {', '.join(METHODS)}")

    ds = load_dataset(args.db, args.model)
    tags = select_eval_tags(ds, args.min_pos, args.max_tags, args.tag)
    if not tags:
        raise SystemExit(f"No tags found with >= {args.min_pos} embedded files. Try lowering --min-pos.")
    print(f"[eval] selected {len(tags)} tags (methods: {', '.join(method_names)})", file=sys.stderr)

    cache_path = args.text_cache
    if cache_path is None and not args.no_text:
        h = hashlib.sha1(f"{args.db.resolve()}|{ds.model_id}".encode()).hexdigest()[:10]
        cache_path = Path(f"/tmp/refr-eval-text-{h}.npz")

    ds.text_embs = load_text_embeddings(ds, tags, cache_path, args.sidecar, args.no_text)
    print_text_alignment_report(ds, tags)

    # Benchmark 1: Random holdout (overall + by tag size)
    b1 = run_random_holdout(ds, tags, method_names, args.holdout, args.w_text)
    print_table("Benchmark 1: Random Holdout — Overall", b1, method_names)
    for label, lo, hi in [
        ("Small tags (<50)", 0, 50),
        ("Medium tags (50–199)", 50, 200),
        ("Broad / Large tags (200+)", 200, 10**9),
    ]:
        sub = {t: r for t, r in b1.items() if lo <= len(ds.tag_rows[t]) < hi}
        if sub:
            print_table(f"Benchmark 1: {label}", sub, method_names)

    # Benchmark 2a & 2b: Broad-tag mode-collapse / narrowing
    b2a = run_child_holdout(ds, tags, method_names, args.min_child, args.w_text)
    print_table("Benchmark 2a: Unseen Child-Subtree Holdout (broad-tag narrowing)", b2a, method_names)

    b2b = run_cluster_holdout(ds, tags, method_names, args.min_cluster, args.w_text)
    print_table("Benchmark 2b: Unseen Visual-Cluster Holdout (flat broad-tag narrowing)", b2b, method_names)

    # Benchmark 3: Denial responsiveness
    b3 = {}
    if not args.skip_denial:
        b3 = run_denial_test(ds, tags, method_names, args.w_text)
        if b3:
            print("\n=== Benchmark 3: Simulated ✕ Denial Responsiveness (deny top-10 FPs) ===")
            print(f"{'method':<14} {'FP-nbr drop %':>14} {'R@200 delta':>13} {'tags':>6}")
            print("-" * 50)
            for m in method_names:
                if m in b3:
                    d = b3[m]
                    print(f"{m:<14} {d['fp_cluster_drop_pct']:>+13.2f}% {d['recall200_delta']:>+13.4f} {int(d['n_tags']):>6}")

    if args.inspect and args.tag:
        for t in args.tag:
            inspect_tag(ds, t, method_names, args.w_text)

    if args.json:
        def pack(d: dict[str, dict[str, EvalResult]]):
            return {k: {m: v.__dict__ for m, v in mv.items()} for k, mv in d.items()}

        payload = {
            "model": ds.model_id,
            "files": len(ds.ids),
            "tagged_files": int(ds.tagged_mask.sum()),
            "methods": method_names,
            "random_holdout": pack(b1),
            "child_holdout": pack(b2a),
            "cluster_holdout": pack(b2b),
            "denial_test": b3,
        }
        args.json.write_text(json.dumps(payload, indent=2))
        print(f"\n[json] wrote {args.json}", file=sys.stderr)


if __name__ == "__main__":
    main()
