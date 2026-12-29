# CLIP: Semantic Search, Suggestions, and Visual Grouping

refr includes an optional, fully local machine-learning system powered by [open_clip](https://github.com/mlfoundations/open_clip) (defaulting to **SigLIP 2**). It runs on your own machine—CPU or CUDA GPU—with no cloud services or external APIs.

CLIP is **off by default**. Everything else in refr (tags, booru search, color search, duplicates, queue, sessions, boards, palettes) works without it.

---

## Table of Contents

- [Setup & Models](#setup--models)
- [What CLIP Does & How to Use It](#what-clip-does--how-to-use-it)
  - [Semantic Text Search](#semantic-text-search)
  - [Find Similar (Visual)](#find-similar-visual)
  - [Tag Suggestions for Images](#tag-suggestions-for-images)
  - [Image Suggestions for Tags](#image-suggestions-for-tags)
  - [Moodboard Suggestions](#moodboard-suggestions)
  - [Visual Grouping](#visual-grouping)
- [Settings & Maintenance](#settings--maintenance)
- [How It Works (High-Level Overview)](#how-it-works-high-level-overview)

---

## Setup & Models

### Requirements

- **Python ≥ 3.10** with `venv` and `pip` available on `PATH`
- **Disk space:** several GB for PyTorch, `open_clip`, `evoc`, and model weights (installed into `ml/.venv/`)
- **Hardware:** works on CPU-only servers; automatically uses a **CUDA GPU** when available

### Enabling CLIP

1. Open **Settings → CLIP** (*Semantic Search, Suggestions, and Grouping (CLIP)*).
2. Check **Enable semantic features (downloads several GB on first run)**.
   *(Or set `ml.enabled: true` in `data/config.yaml`.)*

On first enable, refr creates `ml/.venv/`, installs dependencies from `ml/requirements.txt`, downloads the configured model weights, starts the local ML sidecar, and embeds your library thumbnails in the background. You can monitor setup logs and embedding progress in **Settings → CLIP** or **Settings → Libraries & scan → Background activity**.

### Choosing a Model

In **Settings → CLIP → CLIP model**, you can choose from four curated `open_clip` presets:

| Preset | Vector dim | Best for | Notes |
| --- | --- | --- | --- |
| **SigLIP2 B/16 · 224px** *(Default)* | 768d | Fast balanced CPU usage | ~5h / 200k imgs on 4 CPU cores, ~2.4 GB RAM |
| **SigLIP2 B/16 · 384px** | 768d | Sharper detail on small/reference tags | Same RAM & DB size as default; ~21h / 200k imgs on 4 CPU cores |
| **SigLIP2 SO400M · 224px** | 1152d | Strongest text search | +3.4 GB RAM, +49% DB size, ~42h+ / 200k imgs on 4 CPU cores |
| **PE-Core L/14 · 336px** | 1024d | Maximum accuracy ceiling | +1.4 GB RAM, +33% DB size; GPU strongly recommended |

Switching models restarts the sidecar, downloads weights if not cached, and progressively re-embeds your library in the background. You can also specify any compatible `open_clip` `model` and `pretrained` pair directly in `data/config.yaml`.

---

## What CLIP Does & How to Use It

### Semantic Text Search

Search your library with plain-language descriptions instead of (or alongside) tags—useful for finding lighting, mood, poses, compositions, or subjects you haven't tagged yet.

**How to use it:**
- Go to **Search**, type a phrase (for example, `"a stormy sea at dusk"` or `dramatic rim lighting portrait`), and either press **`Shift+Enter`** or select the semantic search entry in the autocomplete dropdown.
- **Combine freely with structured filters:** add tag chips (`subject/figure`, `-medium/digital`), folder paths (`path:art`), colors (`color:...`), favorites (`fav`), or metadata filters (`orient:portrait`, `w>2000`) to narrow the semantic ranking.
- Each search can include **one** vector chip (semantic text, *Find similar*, or `suggest:<tag>`). Results are ranked by similarity. If the ML sidecar is temporarily unavailable, refr gracefully falls back to tag-only results rather than failing the search.

---

### Find Similar (Visual)

Find visually related images across your entire library using any image as a seed.

**How to use it:**
- Right-click any tile in a grid (or open the menu in the fullscreen viewer) and choose **Find similar (Visual)**.
- refr opens **Search** with a similarity chip for that image, ordered from closest visual match outward.
- You can add extra tag, folder, or metadata chips to filter the results (e.g., find visually similar images that are `untagged` or from a specific `path:`).

> **Note:** *Find similar (Color)* in the same menu uses perceptual OKLab color matching and does not require CLIP.

---

### Tag Suggestions for Images

As you tag your library, refr learns what each tag looks like and suggests relevant tags for untagged or partially tagged images.

**How to use it:**
- **Fullscreen Viewer:** open the tag panel to see suggested tags grouped by top-level namespace (e.g., `subject`, `medium`, `lighting`), making it easy to pick tags across categories without clutter. Click a suggestion to apply it immediately.
- **Bulk tagging (`T`):** select multiple images in any grid and press `T` (or right-click → *Add tag*). The tag dialog aggregates predictions across the selection (sampling up to 64 images) and suggests tags that fit the batch as a whole.
- Suggestions automatically respect your **tag rules** (aliases, implications, and mutual-exclusivity sets) and omit tags the image already carries.

---

### Image Suggestions for Tags

Work in reverse: pick a tag and let refr surface untagged images from your library that likely belong in it.

**How to use it:**
1. Go to **Browse → Tags** and select any tag.
2. Expand the **Image suggestions** strip above the grid.
3. Review candidates:
   - Click **`✓`** (or hover/focus a tile and press **`A`**) to apply the tag.
   - Click **`✕`** (or hover/focus and press **`D`**) to dismiss it. Dismissals are saved as **denials** and immediately inform future suggestions for that tag.
4. Use the **Scope** dropdown (available on nested tags) to focus where suggestions come from:
   - **Global** — search the entire library
   - **Parent tag only** — only images already carrying the parent tag (great for sorting into subtags)
   - **Sibling tags only** — images carrying sibling tags under the same parent
   - **Exclude parent tag** / **Exclude root tag** — look outside the tag's existing branch
5. Toggle **Ignore exclusivity** if you intentionally want to see candidates that currently carry a mutually exclusive tag.
6. You can also pull image suggestions into the full **Search** grid using a `suggest:<tag>` chip and combine it with any other filter (such as `path:` or `untagged`).

#### Suggestion Modes

Configured in **Settings → CLIP → Suggestions**:

- **Balanced (local similarity)** *(Default)* — best all-rounder for small tags, newly imported folders, and new styles. Works immediately on newly embedded images without rebuilding any graph.
- **Deep discovery (neighbor graph)** — adds graph diffusion over the visual-groups neighbor graph for stronger deep-tail recall on large tags and broader `✕` denial suppression. Requires building visual groups at least once (falls back to *Balanced* until built).

---

### Moodboard Suggestions

When assembling a reference board in **Boards**, the collapsible right-hand **Suggested** pane recommends visually related images that match the combined vibe of the images already placed on the board.

**How to use it:**
- Add one or more images to a board; the **Suggested** pane updates automatically.
- Click **`✓`** (or hover/focus + **`A`**) to add a suggested image directly to the board.
- Click **`✕`** (or hover/focus + **`D`**) to hide it from that board's suggestions (you can clear hidden suggestions from the board's sidebar menu).

---

### Visual Grouping

Visual Grouping automatically organizes your embedded library into a multi-level hierarchy (up to 3 levels deep) of visually cohesive clusters, plus an **Unclustered** bucket for outliers. It's especially useful for exploring unsorted libraries and batch-tagging large themes at once.

**How to use it:**
1. **Build groups:** open **Browse → Visual** and click **Build visual groups** (or trigger it from **Settings → CLIP → Maintenance**).
2. **Explore the hierarchy:** browse top-level collage cards, expand subgroups in the sidebar tree, or expand **Similar groups** inside any group to jump to visually related clusters.
3. **Jump from any image:** right-click any image → **Show visual group**, or click the group badge in the fullscreen viewer.
4. **Filter & sort:** toggle **Untagged only** in a group's toolbar to focus on unorganized images, or sort by **Similarity** to put the most representative images first.
5. **Batch actions:** open a group's `⋯` menu (or right-click a group card) to:
   - **Tag all / Tag untagged** (with suggested tags precomputed for the group, plus undo support)
   - **Create board** directly from the group
   - **Add to queue** for study
   - **Open in Search** as a cluster filter chip to combine with any other search filters
6. **Naming & label propagation:**
   - Groups automatically receive a tentative label when a tag dominates the cluster.
   - Click **Rename** to assign your own name, or **Confirm name** to lock an automatic/propagated label.
   - Confirmed manual names automatically **propagate** (shown with a `*` prefix) to visually similar unnamed groups—confirming or clearing a propagated label keeps you in control.
7. **Tuning & automatic updates:**
   - In **Settings → CLIP → Visual Grouping**, set **Strictness** to **Broad** (more images per group), **Balanced**, or **Tight** (cleaner groups, more unclustered).
   - Enable **Refresh visual groups after nightly scan** to keep clusters up to date automatically.

---

## Settings & Maintenance

All CLIP settings live in **Settings → CLIP**, split into four sections:

| Section | What's inside |
| --- | --- |
| **CLIP model** | Master enable toggle, live sidecar status (state, CPU/CUDA device, active model, embedded count, startup logs), and embedding model preset selector |
| **Suggestions** | Shared suggestion model status (trained tags count), neighbor graph status, and suggestion mode (*Balanced* vs. *Deep discovery*) |
| **Visual Grouping** | Group count / freshness status, grouping strictness (*Broad* / *Balanced* / *Tight*), and nightly scan auto-refresh toggle |
| **Maintenance** | **Re-embed all** (drops all embeddings, cached suggestion models, neighbor graph, and visual groups, then re-embeds from scratch) and **Build / Rebuild visual groups** (with live progress and cancel) |

Equivalent `data/config.yaml` options:

```yaml
ml:
  enabled: true
  port: 3777
  model: ViT-B-16-SigLIP2
  pretrained: webli
  tagModel: local           # "local" (Balanced) or "graph" (Deep discovery)
  autoCluster: true         # refresh visual groups after nightly scan
  clusterStrictness: balanced # "broad" | "balanced" | "tight"
```

---

## How It Works (High-Level Overview)

```mermaid
flowchart LR
  UI["Next.js App (Node)"]
  DB[("SQLite (refr.db)")]
  THUMBS["WebP Thumbnails"]
  SIDECAR["Python FastAPI Sidecar (ml/server.py)"]
  CLUSTER["EVoC Clustering Runner (ml/cluster.py)"]
  ARTIFACTS["data/ml-shared-model.pt & data/ml-knn-graph.npz"]

  UI -- "writes embeddings & reads results" --> DB
  UI -- "HTTP on localhost (embed, knn, suggest)" --> SIDECAR
  UI -- "spawns on build/rebuild" --> CLUSTER
  THUMBS --> SIDECAR
  DB -- "read-only SQLite" --> SIDECAR
  DB -- "reads embeddings, writes VisualCluster" --> CLUSTER
  CLUSTER -- "exports kNN graph" --> ARTIFACTS
  ARTIFACTS <--> SIDECAR
```

### 1. Sidecar Architecture & Embeddings

- **Process isolation:** Next.js spawns and supervises a local Python FastAPI process (`ml/server.py`, default port `3777`) inside `ml/.venv/`. On Linux, the sidecar uses `PR_SET_PDEATHSIG` so it never outlives the Node server as an orphan.
- **Thumbnail-based embedding:** Background jobs embed each file's generated WebP thumbnail via `open_clip` (`ml/embed_engine.py`), which keeps disk I/O fast and means videos automatically get embedded from their thumbnails too.
- **CPU & GPU performance:** On CUDA GPUs, batches run with fast preprocessing and pinned-memory async transfers. On CPU-only servers, `embed_engine.py` inspects physical cores and Linux cgroup quotas to run in-process multi-worker data parallelism sharing one copy of the model in RAM, and uses `torch.compile` / native hardware BF16 (strictly gated on AVX512-BF16 / AMX-BF16) when available.
- **Storage & in-RAM index:** Each image's L2-normalized embedding is stored as a compact float32 blob in SQLite (`FileEmbedding`). The sidecar loads all vectors for the active model into a contiguous in-RAM float32 matrix (`KnnCache`) and incrementally appends newly embedded images without reloading the full table.

### 2. Semantic Search & Similarity

- **Text search** encodes the query string with the CLIP text encoder into the same normalized vector space as your images.
- **Find similar** looks up the seed image's stored vector; **board suggestions** average and re-normalize the vectors of the images on the board.
- **kNN + SQLite filtering:** Because all vectors are L2-normalized, cosine similarity is a single fast matrix multiply in RAM. `src/server/services/semantic.ts` paginates kNN batches from the sidecar and intersects each batch against SQLite for any active tag, folder, metadata, or color filters—so semantic ranking composes cleanly with every search filter.

### 3. Tag & Image Suggestion Engine (`ml/suggest_engine.py`)

Rather than relying on simple tag centroids alone, refr combines four complementary layers designed to stay responsive even on CPU-only servers with 100k+ images:

1. **Algebraic ZCA Geometry:** Computes a lightweight whitening transform over the embedding space (using ~9 MB of RAM rather than duplicating the full embedding matrix) so common visual directions don't drown out subtle tag distinctions.
2. **Shared Multi-Task Neural Network (`SharedMTLNet`):** A compact residual MLP trained in a background thread across all tags at once and persisted to `data/ml-shared-model.pt`. It caches fp16 predictions so **image → tag** suggestions run in under a millisecond and **tag → image** suggestions have strong base scores across the whole catalog.
3. **Fast Per-Tag Refinement (`PerTagM5Cache`):** For each tag you browse, a 2-stage positive-unlabeled (PU) logistic regression classifier mines mid-rank hard negatives, enforces an asymmetric margin around images you dismissed (`✕`) or that carry a hard mutually exclusive tag, and retrains in ~100 ms whenever you edit tags or denials—working down to a single tagged example.
4. **Local Polish vs. Neighbor Graph Diffusion:**
   - In **Balanced (`local`)** mode, the top candidates are refined with on-the-fly ZCA local similarity against multi-scale spherical k-means centroids of the tag's positive examples, plus margin-shielded local carving around dismissed images.
   - In **Deep discovery (`graph`)** mode, the engine additionally loads the kNN neighbor graph exported during visual grouping (`data/ml-knn-graph.npz`) and applies graph smoothing and signed Personalized PageRank to propagate positive examples and `✕` denials through visual neighborhoods.

### 4. Visual Grouping (`ml/cluster.py`)

- **EVoC clustering:** When you build visual groups, refr spawns `ml/cluster.py` to run [EVoC](https://github.com/TutteInstitute/evoc) (Embedding Vector Clustering) directly on your normalized CLIP embeddings, automatically adapting neighborhood and minimum-cluster parameters to library size and your chosen **Strictness** (`noise_level`).
- **Hierarchy pruning:** Redundant clustering layers are pruned into a clean tree (at most 3 levels deep), and members are ranked by proximity to their group centroid. Results are committed atomically to SQLite (`VisualCluster` and `VisualClusterMember`).
- **Auto-labeling & propagation:** Each group's dominant tags generate automatic labels; manual names are stored separately and propagated to visually similar clusters via centroid cosine similarity.
- **Neighbor graph export:** Every full visual-group build also saves EVoC's nearest-neighbor graph to `data/ml-knn-graph.npz`, which the sidecar hot-loads to power *Deep discovery* tag suggestions without computing a second kNN graph.
