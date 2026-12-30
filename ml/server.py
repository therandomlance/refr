"""refr CLIP sidecar: embeddings + in-RAM kNN. See SPEC.md §13.1."""
import argparse
import base64
import ctypes
from pathlib import Path
import sqlite3
import sys
import threading

import numpy as np
import open_clip
import torch
import uvicorn
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel

import embed_engine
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
parser.add_argument("--tag-rules", default=None)
parser.add_argument("--no-exclusivity-training", action="store_true", default=False)
args = parser.parse_args()
DB_URI = f"{Path(args.db).resolve().as_uri()}?mode=ro"
SHARED_MODEL_PATH = Path(args.shared_model) if args.shared_model else Path(args.db).resolve().parent / "ml-shared-model.pt"
KNN_GRAPH_PATH = Path(args.knn_graph) if args.knn_graph else Path(args.db).resolve().parent / "ml-knn-graph.npz"
TAG_RULES_PATH = Path(args.tag_rules) if args.tag_rules else Path(args.db).resolve().parent / "tag-rules.json"


def ro_conn():
    return sqlite3.connect(DB_URI, uri=True, timeout=30.0)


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
embedder: embed_engine.VisualEmbedder | None = None
model_lock = threading.Lock()
state = {"status": "booting"}


def _prewarm_after_boot():
    knn_cache.refresh_if_needed()
    engine.prewarm(_shared_snapshot)


def load_model():
    global model, preprocess, tokenizer, embedder
    state["status"] = "loading"
    m, _, pp = open_clip.create_model_and_transforms(args.model, pretrained=args.pretrained)
    model = m.to(device).eval()
    preprocess = pp
    tokenizer = open_clip.get_tokenizer(args.model)
    embedder = embed_engine.VisualEmbedder(model, preprocess, device, model_lock)
    state["status"] = "ready"
    # Pre-warm the in-RAM embedding matrix, ZCA/MTL geometry, and persisted MTL logits
    # right after the model loads so the first tag click never eats cold-start builds.
    threading.Thread(target=_prewarm_after_boot, daemon=True).start()


# ------------------------------------------------------------------ kNN cache

class KnnCache:
    def __init__(self):
        self.lock = threading.Lock()
        self.refresh_lock = threading.Lock()
        self._buf = None        # over-allocated backing buffer (cap, D) float32
        self.matrix = None      # view _buf[:N], (N, D) float32, L2-normalized rows
        self.ids = []           # fileId per row
        self.index = {}         # fileId -> row
        self.db_stamp = None    # (count, max updatedAt)
        self.base_gen = 0       # increments only on full reload, not incremental append
        self.stamp = None       # (count, max updatedAt, base_gen)

    def _query_stamp(self, conn):
        count, mx = conn.execute(
            "SELECT COUNT(*), COALESCE(MAX(updatedAt), 0) FROM FileEmbedding WHERE model = ?",
            (MODEL_ID,),
        ).fetchone()
        return (count, mx)

    def _try_incremental_append(self, conn, db_stamp):
        """Append newly embedded rows without reloading the full matrix from SQLite.
        Returns True if the cache was updated in place; False to fall back to a full reload."""
        count, mx = db_stamp
        if (
            self.db_stamp is None
            or self.matrix is None
            or len(self.ids) == 0
            or self.matrix.ndim != 2
            or self.matrix.shape[1] == 0
            or count <= self.db_stamp[0]
            or mx < self.db_stamp[1]
        ):
            return False

        n = len(self.ids)
        dim = self.matrix.shape[1]
        delta = conn.execute(
            "SELECT f.hash, fe.vector, fe.fmt FROM FileEmbedding fe JOIN File f ON f.id = fe.fileId WHERE fe.model = ? AND fe.updatedAt >= ? ORDER BY fe.fileId",
            (MODEL_ID, self.db_stamp[1]),
        ).fetchall()
        add_ids = []
        add_vecs = []
        for fid, blob, fmt in delta:
            v = np.frombuffer(blob, dtype="<f2" if fmt == 1 else "<f4").astype(np.float32, copy=False)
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
            self.db_stamp = db_stamp
            self.stamp = (count, mx, self.base_gen)
        return True

    def refresh_if_needed(self):
        conn = ro_conn()
        try:
            db_stamp = self._query_stamp(conn)
            with self.lock:
                if db_stamp == self.db_stamp and self.matrix is not None:
                    return
        finally:
            conn.close()

        # Serialize matrix refreshes so concurrent requests don't load
        # multiple copies of the (N, D) matrix into RAM simultaneously.
        with self.refresh_lock:
            conn = ro_conn()
            try:
                db_stamp = self._query_stamp(conn)
                with self.lock:
                    if db_stamp == self.db_stamp and self.matrix is not None:
                        return
                if self._try_incremental_append(conn, db_stamp):
                    return
                rows = conn.execute(
                    "SELECT f.hash, fe.vector, fe.fmt FROM FileEmbedding fe JOIN File f ON f.id = fe.fileId WHERE fe.model = ?",
                    (MODEL_ID,),
                ).fetchall()
                ids = [r[0] for r in rows]
                if rows:
                    first_fmt = rows[0][2]
                    dim = len(rows[0][1]) // (2 if first_fmt == 1 else 4)
                    buf = np.empty((len(rows) + 1024, dim), dtype=np.float32)
                    for i, (_, blob, fmt) in enumerate(rows):
                        buf[i] = np.frombuffer(blob, dtype="<f2" if fmt == 1 else "<f4")
                    mat = buf[: len(rows)]
                else:
                    buf = None
                    mat = np.zeros((0, 0), dtype=np.float32)
                with self.lock:
                    self._buf = buf
                    self.matrix = mat
                    self.ids = ids
                    self.index = {fid: i for i, fid in enumerate(ids)}
                    self.base_gen += 1
                    self.db_stamp = db_stamp
                    self.stamp = (db_stamp[0], db_stamp[1], self.base_gen)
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
            """SELECT DISTINCT f.hash FROM FileTag ft
               JOIN Tag t ON t.id = ft.tagId
               JOIN File f ON f.id = ft.fileId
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


tag_rules_reader = suggest_engine.TagRulesReader(TAG_RULES_PATH)


class MembershipSnapshot:
    def __init__(self, rows, direct_rows, hidden_rows, hard_exclusivities=()):
        self.rows = rows
        self.direct_rows = direct_rows
        self.hidden_rows = hidden_rows
        self.hard_exclusivities = hard_exclusivities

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

    def __init__(self, use_exclusivity_training=True):
        self.lock = threading.Lock()
        self.stamp = None
        self.rows = {}         # name -> np.int64 array (sorted, unique, incl. descendants)
        self.direct_rows = {}  # exact tag name -> np.int64 array (sorted, unique)
        self.hidden_rows = np.zeros(0, dtype=np.int64)
        self.use_exclusivity_training = bool(use_exclusivity_training)

    def set_exclusivity_training(self, enabled):
        with self.lock:
            self.use_exclusivity_training = bool(enabled)

    def _hidden_duplicate_ids(self, conn):
        try:
            return tuple(
                r[0] for r in conn.execute(
                    "SELECT f.hash FROM FileMeta m JOIN File f ON f.id = m.fileId WHERE m.duplicateOf IS NOT NULL ORDER BY m.fileId"
                )
            )
        except sqlite3.OperationalError:
            return ()

    def snapshot(self, index, matrix_stamp):
        with self.lock:
            hard_sets = tag_rules_reader.hard_exclusivities() if self.use_exclusivity_training else ()
            conn = ro_conn()
            try:
                ft = conn.execute("SELECT COUNT(*), COALESCE(MAX(rowid), 0) FROM FileTag").fetchone()
                # Include Tag table names, hidden duplicates, and hard exclusivity rules so edits invalidate membership.
                tags = tuple(conn.execute("SELECT id, name FROM Tag ORDER BY id").fetchall())
                hidden_ids = self._hidden_duplicate_ids(conn)
                stamp = (ft, tags, hidden_ids, matrix_stamp, hard_sets)
                if stamp == self.stamp:
                    return MembershipSnapshot(self.rows, self.direct_rows, self.hidden_rows, hard_sets)
                hidden_set = set(hidden_ids)
                acc = {}
                direct_acc = {}
                for name, fid in conn.execute(
                    "SELECT t.name, f.hash FROM FileTag ft JOIN Tag t ON t.id = ft.tagId JOIN File f ON f.id = ft.fileId"
                ):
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
                return MembershipSnapshot(self.rows, self.direct_rows, self.hidden_rows, hard_sets)
            finally:
                conn.close()


membership = Membership(use_exclusivity_training=not args.no_exclusivity_training)
engine = suggest_engine.SuggestionEngine(MODEL_ID, device, SHARED_MODEL_PATH, KNN_GRAPH_PATH)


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
    embedBatchSize: int | None = None


@app.get("/health")
def health():
    return Health(
        status=state["status"],
        device=device,
        model=f"{args.model}__{args.pretrained}",
        embedBatchSize=embedder.recommended_batch_size if embedder is not None else None,
    )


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
    includeIds: list[str] | None = None


def encode_text(texts):
    if model is None or tokenizer is None:
        raise HTTPException(status_code=503, detail="model not ready")
    if not texts:
        return np.zeros((0, 0), dtype=np.float32)
    with model_lock, torch.inference_mode():
        tokens = tokenizer(texts).to(device)
        feats = model.encode_text(tokens)
        feats = feats / feats.norm(dim=-1, keepdim=True)
    return feats.cpu().numpy().astype(np.float32)


@app.post("/embed/text")
def embed_text(req: TextReq):
    return {"vectors": encode_text(req.texts).tolist()}


@app.post("/embed/image")
def embed_image(req: ImageReq):
    if embedder is None:
        raise HTTPException(status_code=503, detail="model not ready")
    arr, keep = embedder.embed_paths(req.paths)
    if len(keep) == 0:
        if req.encoding == "f32b64":
            return {"vectorsB64": "", "dim": 0, "kept": []}
        return {"vectors": [], "kept": []}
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

    exclude_ids = set()
    if req.excludeIds:
        exclude_ids.update(req.excludeIds)
    if req.excludeTag:
        # union with the ids already excluded (manual denials) — don't clobber
        exclude_ids.update(tag_file_ids(req.excludeTag))

    # Selective pre-filter fast path: only dot-product and sort the candidate subset.
    if req.includeIds is not None:
        seen_rows = set()
        cand_rows = []
        for fid in req.includeIds:
            if fid in exclude_ids:
                continue
            r = index.get(fid)
            if r is not None and r not in seen_rows:
                seen_rows.add(r)
                cand_rows.append(r)
        avail = len(cand_rows)
        if avail <= skip:
            return []
        cand_arr = np.array(cand_rows, dtype=np.int64)
        sub_scores = mat[cand_arr] @ q
        over = min(k + skip, avail)
        idx = np.argpartition(-sub_scores, over - 1)[:over]
        idx = idx[np.argsort(-sub_scores[idx])]
        return [
            {"fileId": ids[int(cand_arr[i])], "score": float(sub_scores[i])}
            for i in idx[skip : k + skip]
            if np.isfinite(sub_scores[i])
        ]

    scores = mat @ q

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


# ------------------------------------------------------------------ suggestion engine ('local' & 'graph')


class SuggestImagesReq(BaseModel):
    tag: str
    mode: str = "local"
    k: int = 60
    skip: int = 0
    scope: str | None = None
    excludeTag: str | None = None
    excludeTags: list[str] | None = None
    excludeIds: list[str] | None = None
    denyIds: list[str] | None = None
    includeIds: list[str] | None = None
    exclusivityTraining: bool | None = None


class SuggestTagsReq(BaseModel):
    vector: list[float] | None = None
    vectors: list[list[float]] | None = None
    excludeNames: list[str] = []
    limit: int = 5
    perGroup: int | None = None
    exclusivityTraining: bool | None = None


@app.post("/suggest/images")
def suggest_images(req: SuggestImagesReq):
    if req.exclusivityTraining is not None:
        membership.set_exclusivity_training(req.exclusivityTraining)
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
        scope=req.scope,
        exclude_tag=req.excludeTag,
        exclude_tags=req.excludeTags,
        exclude_ids=req.excludeIds,
        deny_ids=req.denyIds,
        include_ids=req.includeIds,
    )


@app.post("/suggest/tags")
def suggest_tags(req: SuggestTagsReq):
    if req.exclusivityTraining is not None:
        membership.set_exclusivity_training(req.exclusivityTraining)
    mat, _ids, _index, mat_stamp, mem, _mem_stamp = current_full_snapshot()
    return engine.suggest_tags(
        vector=np.asarray(req.vector, dtype=np.float32) if req.vector is not None else None,
        vectors=np.asarray(req.vectors, dtype=np.float32) if req.vectors is not None else None,
        mat=mat,
        mat_stamp=mat_stamp,
        mem=mem,
        get_snapshot=_shared_snapshot,
        exclude_names=set(req.excludeNames),
        limit=req.limit,
        per_group=req.perGroup,
    )


class SharedWarmReq(BaseModel):
    debounceSeconds: float = 0.0
    exclusivityTraining: bool | None = None


@app.post("/shared/warm")
def shared_warm(req: SharedWarmReq | None = None):
    if req is not None and req.exclusivityTraining is not None:
        membership.set_exclusivity_training(req.exclusivityTraining)
    debounce_s = max(0.0, float(req.debounceSeconds)) if req is not None else 0.0
    started = engine.mtl.ensure_warm_async(_shared_snapshot, engine.geom_cache, debounce_s=debounce_s)
    return {"started": started, **engine.status()}


@app.get("/shared/status")
def shared_status(refresh: bool = True):
    if refresh:
        knn_cache.refresh_if_needed()
    with knn_cache.lock:
        index = knn_cache.index
        n = 0 if knn_cache.matrix is None else len(knn_cache.matrix)
        stamp = knn_cache.stamp
    return engine.status(index=index, n=n, mat_stamp=stamp)


if __name__ == "__main__":
    threading.Thread(target=load_model, daemon=True).start()
    uvicorn.run(app, host="127.0.0.1", port=args.port, log_level="warning")
