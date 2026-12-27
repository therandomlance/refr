"""refr CLIP sidecar: embeddings + in-RAM kNN. See SPEC.md §13.1."""
import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
import ctypes
import os
from pathlib import Path
import sqlite3
import sys
import threading

import numpy as np
import open_clip
import torch
import uvicorn
from fastapi import FastAPI, HTTPException
from PIL import Image
from pydantic import BaseModel

import tagmath
import suggest_engine

parser = argparse.ArgumentParser()
parser.add_argument("--db", required=True)
parser.add_argument("--thumbs", required=True)
parser.add_argument("--port", type=int, default=3777)
parser.add_argument("--model", default="ViT-B-16-SigLIP2")
parser.add_argument("--pretrained", default="webli")
parser.add_argument("--shared-model", default=None)
parser.add_argument("--knn-graph", default=None)
args = parser.parse_args()
DB_URI = f"{Path(args.db).resolve().as_uri()}?mode=ro"
SHARED_MODEL_PATH = Path(args.shared_model) if args.shared_model else Path(args.db).resolve().parent / "ml-shared-model.pt"
KNN_GRAPH_PATH = Path(args.knn_graph) if args.knn_graph else Path(args.db).resolve().parent / "ml-knn-graph.npz"


def ro_conn():
    return sqlite3.connect(DB_URI, uri=True)


def die_with_parent():
    """Linux: ask the kernel to SIGKILL us when our parent process dies, for
    ANY reason (including SIGKILL of the parent, which no handler can catch).
    Belt-and-suspenders on top of Node's clean-exit child.kill(). No-op off-Linux."""
    if not sys.platform.startswith("linux"):
        return
    PR_SET_PDEATHSIG = 1
    libc = ctypes.CDLL("libc.so.6", use_errno=True)
    libc.prctl(PR_SET_PDEATHSIG, 9)  # SIGKILL


die_with_parent()

app = FastAPI()
device = "cuda" if torch.cuda.is_available() else "cpu"
MODEL_ID = f"{args.model}__{args.pretrained}"

model = None
preprocess = None
tokenizer = None
model_lock = threading.Lock()
decode_pool = ThreadPoolExecutor(max_workers=min(8, os.cpu_count() or 4))
state = {"status": "booting"}


def load_model():
    global model, preprocess, tokenizer
    state["status"] = "loading"
    m, _, pp = open_clip.create_model_and_transforms(args.model, pretrained=args.pretrained)
    model = m.to(device).eval()
    preprocess = pp
    tokenizer = open_clip.get_tokenizer(args.model)
    state["status"] = "ready"
    # Pre-warm the in-RAM embedding matrix right after the model loads so the first
    # similar / semantic search doesn't block waiting to load all embeddings from SQLite.
    threading.Thread(target=knn_cache.refresh_if_needed, daemon=True).start()


# ------------------------------------------------------------------ kNN cache

class KnnCache:
    def __init__(self):
        self.lock = threading.Lock()
        self.refresh_lock = threading.Lock()
        self._buf = None        # over-allocated backing buffer (cap, D) float32
        self.matrix = None      # view _buf[:N], (N, D) float32, L2-normalized rows
        self.ids = []           # fileId per row
        self.index = {}         # fileId -> row
        self.stamp = None       # (count, max updatedAt)

    def _query_stamp(self, conn):
        count, mx = conn.execute(
            "SELECT COUNT(*), COALESCE(MAX(updatedAt), 0) FROM FileEmbedding WHERE model = ?",
            (MODEL_ID,),
        ).fetchone()
        return (count, mx)

    def _try_incremental_append(self, conn, stamp):
        """Append newly embedded rows without reloading the full matrix from SQLite.
        Returns True if the cache was updated in place; False to fall back to a full reload."""
        count, mx = stamp
        if (
            self.stamp is None
            or self.matrix is None
            or len(self.ids) == 0
            or self.matrix.ndim != 2
            or self.matrix.shape[1] == 0
            or count <= self.stamp[0]
            or mx < self.stamp[1]
        ):
            return False

        n = len(self.ids)
        dim = self.matrix.shape[1]
        delta = conn.execute(
            "SELECT fileId, vector FROM FileEmbedding WHERE model = ? AND updatedAt >= ? ORDER BY fileId",
            (MODEL_ID, self.stamp[1]),
        ).fetchall()
        add_ids = []
        add_vecs = []
        for fid, blob in delta:
            v = np.frombuffer(blob, dtype="<f4")
            if v.shape[0] != dim:
                return False
            existing = self.index.get(fid)
            if existing is None:
                add_ids.append(fid)
                add_vecs.append(v)
            elif not np.array_equal(self._buf[existing], v):
                # Existing vector changed in place — do a clean full reload instead of mutating live views.
                return False

        if not add_ids or n + len(add_ids) != count:
            return False

        new_n = n + len(add_ids)
        buf = self._buf
        if buf is None or new_n > buf.shape[0]:
            cap = max(new_n, int(n * 1.25) + 4096)
            buf = np.empty((cap, dim), dtype=np.float32)
            buf[:n] = self.matrix
        # Writes go strictly to [n:new_n], untouched by any concurrent reader holding _buf[:n].
        for j, v in enumerate(add_vecs):
            buf[n + j] = v
        new_ids = self.ids + add_ids
        new_index = self.index.copy()
        for j, fid in enumerate(add_ids):
            new_index[fid] = n + j
        with self.lock:
            self._buf = buf
            self.matrix = buf[:new_n]
            self.ids = new_ids
            self.index = new_index
            self.stamp = stamp
        return True

    def refresh_if_needed(self):
        conn = ro_conn()
        try:
            stamp = self._query_stamp(conn)
            with self.lock:
                if stamp == self.stamp and self.matrix is not None:
                    return
        finally:
            conn.close()

        # Serialize matrix refreshes so concurrent requests don't load
        # multiple copies of the (N, D) matrix into RAM simultaneously.
        with self.refresh_lock:
            conn = ro_conn()
            try:
                stamp = self._query_stamp(conn)
                with self.lock:
                    if stamp == self.stamp and self.matrix is not None:
                        return
                if self._try_incremental_append(conn, stamp):
                    return
                rows = conn.execute(
                    "SELECT fileId, vector FROM FileEmbedding WHERE model = ?",
                    (MODEL_ID,),
                ).fetchall()
                ids = [r[0] for r in rows]
                if rows:
                    dim = len(rows[0][1]) // 4
                    buf = np.empty((len(rows) + 1024, dim), dtype=np.float32)
                    for i, r in enumerate(rows):
                        buf[i] = np.frombuffer(r[1], dtype="<f4")
                    mat = buf[: len(rows)]
                else:
                    buf = None
                    mat = np.zeros((0, 0), dtype=np.float32)
                with self.lock:
                    self._buf = buf
                    self.matrix = mat
                    self.ids = ids
                    self.index = {fid: i for i, fid in enumerate(ids)}
                    self.stamp = stamp
            finally:
                conn.close()


knn_cache = KnnCache()


def tag_file_ids(tag):
    """fileIds tagged with `tag` or any descendant (§9 matching)."""
    conn = ro_conn()
    try:
        esc = tag.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        pat = esc.rstrip("/") + "/%"
        rows = conn.execute(
            """SELECT DISTINCT ft.fileId FROM FileTag ft JOIN Tag t ON t.id = ft.tagId
               WHERE t.name = ? OR t.name LIKE ? ESCAPE '\\'""",
            (tag, pat),
        ).fetchall()
        return [r[0] for r in rows]
    finally:
        conn.close()


def ancestors(name):
    parts = name.split("/")
    return ["/".join(parts[: i + 1]) for i in range(len(parts))]


def parent_of(name):
    i = name.rfind("/")
    return None if i <= 0 else name[:i]


class MembershipSnapshot:
    def __init__(self, rows, direct_rows, hidden_rows):
        self.rows = rows
        self.direct_rows = direct_rows
        self.hidden_rows = hidden_rows

    def of(self, name):
        return self.rows.get(name, np.zeros(0, dtype=np.int64))

    def sibling_names(self, name):
        """Immediate children of name's parent, other than name. Top-level tags have none."""
        parent = parent_of(name)
        if parent is None:
            return []
        prefix = parent + "/"
        return [k for k in self.rows if k.startswith(prefix) and "/" not in k[len(prefix):] and k != name]

    def disjoint_tagged(self, name, exclude_rows):
        """Visible files carrying any tag outside `name`'s ancestry and descendants."""
        return tagmath.disjoint_tagged_rows(self.direct_rows, name, exclude_rows)


class Membership:
    """Tag name (any tree node) → visible matrix rows tagged with it or a descendant.
    Excludes hidden duplicates (FileMeta.duplicateOf IS NOT NULL). Rebuilt when
    FileTag, Tag names, hidden duplicates, or the kNN matrix change."""

    def __init__(self):
        self.lock = threading.Lock()
        self.stamp = None
        self.rows = {}         # name -> np.int64 array (sorted, unique, incl. descendants)
        self.direct_rows = {}  # exact tag name -> np.int64 array (sorted, unique)
        self.hidden_rows = np.zeros(0, dtype=np.int64)

    def _hidden_duplicate_ids(self, conn):
        try:
            return tuple(
                r[0] for r in conn.execute("SELECT fileId FROM FileMeta WHERE duplicateOf IS NOT NULL ORDER BY fileId")
            )
        except sqlite3.OperationalError:
            return ()

    def snapshot(self, index, matrix_stamp):
        with self.lock:
            conn = ro_conn()
            try:
                ft = conn.execute("SELECT COUNT(*), COALESCE(MAX(rowid), 0) FROM FileTag").fetchone()
                # Include Tag table names and hidden duplicates so renames / dupe changes invalidate membership.
                tags = tuple(conn.execute("SELECT id, name FROM Tag ORDER BY id").fetchall())
                hidden_ids = self._hidden_duplicate_ids(conn)
                stamp = (ft, tags, hidden_ids, matrix_stamp)
                if stamp == self.stamp:
                    return MembershipSnapshot(self.rows, self.direct_rows, self.hidden_rows)
                hidden_set = set(hidden_ids)
                acc = {}
                direct_acc = {}
                for name, fid in conn.execute("SELECT t.name, ft.fileId FROM FileTag ft JOIN Tag t ON t.id = ft.tagId"):
                    if fid in hidden_set:
                        continue
                    r = index.get(fid)
                    if r is None:
                        continue
                    direct_acc.setdefault(name, []).append(r)
                    for a in ancestors(name):
                        acc.setdefault(a, []).append(r)
                self.rows = {k: np.unique(np.array(v, dtype=np.int64)) for k, v in acc.items()}
                self.direct_rows = {k: np.unique(np.array(v, dtype=np.int64)) for k, v in direct_acc.items()}
                self.hidden_rows = np.array(sorted({index[f] for f in hidden_ids if f in index}), dtype=np.int64)
                self.stamp = stamp
                return MembershipSnapshot(self.rows, self.direct_rows, self.hidden_rows)
            finally:
                conn.close()


membership = Membership()
engine = suggest_engine.SuggestionEngine(MODEL_ID, device, SHARED_MODEL_PATH, KNN_GRAPH_PATH)


def current_training_snapshot():
    """Return a mutually consistent (matrix, index, membership) tuple."""
    knn_cache.refresh_if_needed()
    with knn_cache.lock:
        mat = knn_cache.matrix
        index = knn_cache.index
        stamp = knn_cache.stamp
    mem = membership.snapshot(index, stamp)
    return mat, index, mem


def current_full_snapshot():
    """Return (matrix, ids, index, matrix_stamp, mem, mem_stamp)."""
    knn_cache.refresh_if_needed()
    with knn_cache.lock:
        mat = knn_cache.matrix
        ids = knn_cache.ids
        index = knn_cache.index
        stamp = knn_cache.stamp
    mem = membership.snapshot(index, stamp)
    return mat, ids, index, stamp, mem, membership.stamp


def _shared_snapshot():
    mat, _ids, index, stamp, mem, _mstamp = current_full_snapshot()
    return mat, index, stamp, mem


class Health(BaseModel):
    status: str
    device: str
    model: str


@app.get("/health")
def health():
    return Health(status=state["status"], device=device, model=f"{args.model}__{args.pretrained}")


class TextReq(BaseModel):
    texts: list[str]


class ImageReq(BaseModel):
    paths: list[str]
    encoding: str | None = None


class KnnReq(BaseModel):
    vector: list[float]
    k: int = 200
    skip: int = 0
    excludeTag: str | None = None
    excludeIds: list[str] | None = None


def encode_text(texts):
    if model is None or tokenizer is None:
        raise HTTPException(status_code=503, detail="model not ready")
    if not texts:
        return np.zeros((0, 0), dtype=np.float32)
    with model_lock, torch.no_grad():
        tokens = tokenizer(texts).to(device)
        feats = model.encode_text(tokens)
        feats = feats / feats.norm(dim=-1, keepdim=True)
    return feats.cpu().numpy().astype(np.float32)


@app.post("/embed/text")
def embed_text(req: TextReq):
    return {"vectors": encode_text(req.texts).tolist()}


def _load_and_preprocess(p: str):
    try:
        with Image.open(p) as im:
            return preprocess(im.convert("RGB"))
    except Exception:
        return None


@app.post("/embed/image")
def embed_image(req: ImageReq):
    if model is None or preprocess is None:
        raise HTTPException(status_code=503, detail="model not ready")
    if len(req.paths) > 1:
        loaded = list(decode_pool.map(_load_and_preprocess, req.paths))
    else:
        loaded = [_load_and_preprocess(p) for p in req.paths]
    imgs = []
    keep = []
    for i, tensor in enumerate(loaded):
        if tensor is not None:
            imgs.append(tensor)
            keep.append(i)
    if not imgs:
        if req.encoding == "f32b64":
            return {"vectorsB64": "", "dim": 0, "kept": []}
        return {"vectors": [], "kept": []}
    with model_lock, torch.no_grad():
        batch = torch.stack(imgs).to(device, non_blocking=(device == "cuda"))
        if device == "cuda":
            with torch.amp.autocast("cuda", dtype=torch.float16):
                feats = model.encode_image(batch)
        else:
            feats = model.encode_image(batch)
        feats = feats.float()
        feats = feats / feats.norm(dim=-1, keepdim=True)
    arr = np.ascontiguousarray(feats.cpu().numpy(), dtype="<f4")
    if req.encoding == "f32b64":
        return {
            "vectorsB64": base64.b64encode(arr.tobytes()).decode("ascii"),
            "dim": int(arr.shape[1]),
            "kept": keep,
        }
    return {"vectors": arr.tolist(), "kept": keep}


@app.post("/knn")
def knn(req: KnnReq):
    k = max(0, req.k)
    skip = max(0, req.skip)
    if k == 0:
        return []
    knn_cache.refresh_if_needed()
    with knn_cache.lock:
        mat = knn_cache.matrix
        ids = knn_cache.ids
        index = knn_cache.index
    if mat is None or len(ids) == 0:
        return []
    q = np.asarray(req.vector, dtype=np.float32)
    if q.ndim != 1 or mat.shape[1] != q.shape[0]:
        return []
    q = q / (np.linalg.norm(q) + 1e-12)
    scores = mat @ q

    exclude_ids = set()
    if req.excludeIds:
        exclude_ids.update(req.excludeIds)
    if req.excludeTag:
        # union with the ids already excluded (manual denials) — don't clobber
        exclude_ids.update(tag_file_ids(req.excludeTag))

    # Mask excluded rows directly in `scores` (already a fresh per-request vector)
    # so argpartition only selects `k + skip` candidates instead of `k + skip + len(exclude_ids)`.
    excluded_count = 0
    if exclude_ids:
        excl_rows = [index[fid] for fid in exclude_ids if fid in index]
        if excl_rows:
            scores[excl_rows] = -np.inf
            excluded_count = len(excl_rows)

    available = len(ids) - excluded_count
    over = min(k + skip, len(ids))
    if over <= 0 or available <= skip:
        return []
    idx = np.argpartition(-scores, over - 1)[:over]
    idx = idx[np.argsort(-scores[idx])]
    out = []
    for i in idx[skip : k + skip]:
        s = float(scores[i])
        if not np.isfinite(s):
            break
        out.append({"fileId": ids[i], "score": s})
    return out


# ------------------------------------------------------------------ per-tag classifier


class TrainReq(BaseModel):
    tag: str
    denyIds: list[str] = []
    minPositives: int = 10
    maxPositives: int = 2000
    taggedNegatives: int = 3000      # files carrying other disjoint tags (no untagged backlog)
    minTaggedNegatives: int = 50     # fall back to untagged pool only below this count
    fallbackNegatives: int = 500
    denyWeightPer: float = 0.025     # dedicated negative-loss share per manual denial
    denyWeightCap: float = 0.20      # cap on total manual-denial negative-loss share
    l2: float = 1.5e-2
    prior: list[float] | None = None  # the tag vector to anchor to
    priorScale: float = 20.0
    siblingNegatives: int = 1000     # hard negatives: files under sibling tags (0 = off)
    siblingShare: float = 0.45       # share of non-denial negative loss given to siblings


def train_logreg(x, y, sw, l2, w0):
    """Weighted logistic regression via L-BFGS (CPU; N is a few thousand), pulled
    toward w0 by 0.5·l2·|w − w0|² and started there."""
    X = torch.from_numpy(x)
    Y = torch.from_numpy(y)
    SW = torch.from_numpy(sw)
    W0 = torch.from_numpy(w0)
    w = W0.clone().requires_grad_(True)
    b = torch.zeros(1, requires_grad=True)
    opt = torch.optim.LBFGS([w, b], lr=1, max_iter=200, line_search_fn="strong_wolfe")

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


@app.post("/train")
def train(req: TrainReq):
    """Anchored per-tag classifier (see CLASSIFIER in src/server/services/ml.ts).
    Positives = visible files tagged with the tag or a descendant (sampled to maxPositives);
    negatives = manual denials (dedicated weight budget) + files under sibling tags +
    files carrying other disjoint tags (avoiding untagged files, which may be unlabeled
    positives; falls back to untagged only in tiny libraries). Classes are balanced to
    equal total weight. Sampling is seeded by the tag name so retraining unchanged data
    is stable. weights=None: too few positives."""
    mat, index, mem = current_training_snapshot()
    n = 0 if mat is None else len(mat)
    pos_all = mem.of(req.tag)
    if len(pos_all) < req.minPositives or n == 0:
        return {"weights": None, "bias": None, "positives": int(len(pos_all)), "negatives": 0}
    rng = np.random.default_rng(tagmath.seed_for(req.tag))
    pos = tagmath.sample_rows(pos_all, req.maxPositives, rng)
    deny_raw = np.array(sorted({index[f] for f in req.denyIds if f in index}), dtype=np.int64)
    deny = np.setdiff1d(np.setdiff1d(deny_raw, pos_all), mem.hidden_rows)

    sib = np.zeros(0, dtype=np.int64)
    if req.siblingNegatives > 0:
        names = mem.sibling_names(req.tag)
        if names:
            rows = np.unique(np.concatenate([mem.of(k) for k in names]))
            sib = tagmath.sibling_negatives(np.setdiff1d(rows, deny), pos_all, req.siblingNegatives, rng)

    exclude = np.unique(np.concatenate([pos_all, deny, sib]))
    tagged_pool = mem.disjoint_tagged(req.tag, exclude)
    tagged = tagmath.sample_rows(tagged_pool, req.taggedNegatives, rng)

    # Only draw from untagged files if this library has almost no other tagged files yet.
    fallback = np.zeros(0, dtype=np.int64)
    if len(deny) + len(sib) + len(tagged) < req.minTaggedNegatives and req.fallbackNegatives > 0:
        blocked = np.zeros(n, dtype=bool)
        blocked[pos_all] = True
        blocked[deny] = True
        blocked[sib] = True
        blocked[tagged] = True
        blocked[mem.hidden_rows] = True
        pool = np.flatnonzero(~blocked)
        need = max(0, req.fallbackNegatives - (len(sib) + len(tagged)))
        fallback = tagmath.sample_rows(pool, need, rng)

    n_neg = len(deny) + len(sib) + len(tagged) + len(fallback)
    if n_neg == 0:
        return {"weights": None, "bias": None, "positives": int(len(pos_all)), "negatives": 0}

    rows = np.concatenate([pos, deny, sib, tagged, fallback])
    y = np.concatenate([np.ones(len(pos)), np.zeros(n_neg)]).astype(np.float32)
    sw = tagmath.training_sample_weights(
        len(pos),
        len(deny),
        len(sib),
        len(tagged),
        len(fallback),
        deny_weight_per=req.denyWeightPer,
        deny_weight_cap=req.denyWeightCap,
        sibling_share=req.siblingShare,
    )
    w0 = (
        req.priorScale * np.asarray(req.prior, dtype=np.float32)
        if req.prior is not None
        else np.zeros(mat.shape[1], dtype=np.float32)
    )
    w, b = train_logreg(mat[rows], y, sw, req.l2, w0)
    return {
        "weights": w.tolist(),
        "bias": b,
        "positives": int(len(pos_all)),
        "negatives": int(n_neg),
    }


# ------------------------------------------------------------------ Option 2b ('local') & Option 3 ('graph')


class SuggestImagesReq(BaseModel):
    tag: str
    mode: str = "local"
    k: int = 60
    skip: int = 0
    excludeTag: str | None = None
    excludeIds: list[str] | None = None
    denyIds: list[str] | None = None
    includeIds: list[str] | None = None


class SuggestTagsReq(BaseModel):
    vector: list[float]
    excludeNames: list[str] = []
    limit: int = 5
    perGroup: int | None = None


@app.post("/suggest/images")
def suggest_images(req: SuggestImagesReq):
    mat, ids, index, mat_stamp, mem, mem_stamp = current_full_snapshot()
    return engine.suggest_images(
        tag=req.tag,
        mode=req.mode,
        mat=mat,
        ids=ids,
        index=index,
        mat_stamp=mat_stamp,
        mem=mem,
        mem_stamp=mem_stamp,
        get_snapshot=_shared_snapshot,
        encode_text_fn=encode_text,
        k=max(0, req.k),
        skip=max(0, req.skip),
        exclude_tag=req.excludeTag,
        exclude_ids=req.excludeIds,
        deny_ids=req.denyIds,
        include_ids=req.includeIds,
    )


@app.post("/suggest/tags")
def suggest_tags(req: SuggestTagsReq):
    mat, _ids, _index, mat_stamp, mem, _mem_stamp = current_full_snapshot()
    return engine.suggest_tags(
        vector=np.asarray(req.vector, dtype=np.float32),
        mat=mat,
        mat_stamp=mat_stamp,
        mem=mem,
        get_snapshot=_shared_snapshot,
        exclude_names=set(req.excludeNames),
        limit=req.limit,
        per_group=req.perGroup,
    )


@app.post("/shared/warm")
def shared_warm():
    started = engine.mtl.ensure_warm_async(_shared_snapshot, engine.geom_cache)
    return {"started": started, **engine.status()}


@app.get("/shared/status")
def shared_status():
    knn_cache.refresh_if_needed()
    with knn_cache.lock:
        index = knn_cache.index
        n = 0 if knn_cache.matrix is None else len(knn_cache.matrix)
        stamp = knn_cache.stamp
    return engine.status(index=index, n=n, mat_stamp=stamp)


if __name__ == "__main__":
    threading.Thread(target=load_model, daemon=True).start()
    uvicorn.run(app, host="127.0.0.1", port=args.port, log_level="warning")
