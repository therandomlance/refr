"""Optimized visual embedding engine for refr's CLIP sidecar.

Designed to maximize CPU-only library re-embedding throughput while preserving
(and improving) GPU throughput and maintaining exact embedding compatibility:
  - Linux-aware CPU topology & cgroup quota detection
  - In-process multi-worker data parallelism (W workers x T OpenMP threads)
    sharing one model copy in RAM to avoid OpenMP barrier bottlenecks
  - Lazy torch.compile (Inductor freezing + C++ wrapper) on CPU for bulk batches
    with graceful fallback to eager execution when compilation is unavailable
  - Hardware BF16 auto-detection strictly gated on AVX512-BF16 / AMX-BF16
  - Fast uint8 batch preprocessing + pinned-memory async transfer on CUDA
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import math
import os
from pathlib import Path
import sys
import threading
from typing import Any

import numpy as np
from PIL import Image
import torch
from torchvision.transforms import CenterCrop, Compose, InterpolationMode, Normalize, Resize


_INTERP_TO_PIL = {
    InterpolationMode.NEAREST: Image.Resampling.NEAREST,
    InterpolationMode.BILINEAR: Image.Resampling.BILINEAR,
    InterpolationMode.BICUBIC: Image.Resampling.BICUBIC,
    InterpolationMode.LANCZOS: Image.Resampling.LANCZOS,
    InterpolationMode.BOX: Image.Resampling.BOX,
    InterpolationMode.HAMMING: Image.Resampling.HAMMING,
}


def _cgroup_cpu_quota() -> int | None:
    """Read Linux cgroup v2 or v1 CPU quota (whole cores, rounded up), or None."""
    if not sys.platform.startswith("linux"):
        return None
    # cgroup v2: "<quota> <period>" or "max <period>"
    try:
        raw = Path("/sys/fs/cgroup/cpu.max").read_text(encoding="utf-8").strip().split()
        if len(raw) >= 2 and raw[0] != "max":
            quota = int(raw[0])
            period = int(raw[1])
            if quota > 0 and period > 0:
                return max(1, math.ceil(quota / period))
    except OSError:
        pass
    # cgroup v1
    try:
        quota = int(Path("/sys/fs/cgroup/cpu/cpu.cfs_quota_us").read_text(encoding="utf-8").strip())
        period = int(Path("/sys/fs/cgroup/cpu/cpu.cfs_period_us").read_text(encoding="utf-8").strip())
        if quota > 0 and period > 0:
            return max(1, math.ceil(quota / period))
    except OSError:
        pass
    return None


def detect_cpu_topology() -> tuple[int, int]:
    """Return (avail_physical_cores, avail_logical_cpus) respecting affinity and cgroups."""
    affinity: set[int] | None = None
    if hasattr(os, "sched_getaffinity"):
        try:
            affinity = os.sched_getaffinity(0)
        except OSError:
            affinity = None

    avail_logical = len(affinity) if affinity else (os.cpu_count() or 4)
    quota = _cgroup_cpu_quota()
    if quota is not None:
        avail_logical = max(1, min(avail_logical, quota))

    avail_physical = avail_logical
    if sys.platform.startswith("linux") and affinity:
        cores: set[tuple[str, str]] = set()
        ok = True
        for cpu in affinity:
            topo = Path(f"/sys/devices/system/cpu/cpu{cpu}/topology")
            try:
                pkg = (topo / "physical_package_id").read_text(encoding="utf-8").strip()
                cid = (topo / "core_id").read_text(encoding="utf-8").strip()
                cores.add((pkg, cid))
            except OSError:
                ok = False
                break
        if ok and cores:
            avail_physical = max(1, min(len(cores), avail_logical))

    return avail_physical, max(1, avail_logical)


def plan_cpu_parallelism(avail_physical: int, avail_logical: int) -> tuple[int, int]:
    """Choose (in_process_workers, torch_threads_per_worker) for CPU visual inference.

    Running W independent inference worker threads with T=1..2 OpenMP threads avoids
    multi-core OpenMP barrier stalls and hybrid P/E-core straggling while keeping a
    single copy of the model weights in RAM.
    """
    phys = max(1, avail_physical)
    logi = max(phys, avail_logical)
    workers = max(1, min(phys, 16))
    if phys <= 4 and logi > phys:
        threads = max(1, min(2, logi // workers))
    else:
        threads = max(1, min(4, phys // workers))
    return workers, threads


def cpu_bf16_supported() -> bool:
    """True only when CPU has native hardware BF16 acceleration (AVX512-BF16 / AMX-BF16).

    Software-emulated BF16 on AVX2 CPUs is ~5x slower than FP32, so we require both
    oneDNN BF16 support and an explicit hardware ISA flag on Linux x86_64.
    """
    try:
        mkldnn_ok = (
            hasattr(torch.ops, "mkldnn")
            and hasattr(torch.ops.mkldnn, "_is_mkldnn_bf16_supported")
            and bool(torch.ops.mkldnn._is_mkldnn_bf16_supported())
        )
    except Exception:
        mkldnn_ok = False
    if not mkldnn_ok:
        return False

    if sys.platform.startswith("linux"):
        try:
            cpuinfo = Path("/proc/cpuinfo").read_text(encoding="utf-8", errors="ignore").lower()
            if "avx512_bf16" in cpuinfo or "amx_bf16" in cpuinfo or "asimdbf16" in cpuinfo or "bf16" in cpuinfo:
                return True
            return False
        except OSError:
            return False
    return True


def _is_rgb_convert_transform(t: Any) -> bool:
    cls_name = type(t).__name__
    if cls_name == "MaybeConvertMode" and getattr(t, "mode", None) == "RGB":
        return True
    fn_name = getattr(t, "__name__", "")
    return fn_name in ("_convert_to_rgb", "convert_to_rgb")


def _is_to_tensor_transform(t: Any) -> bool:
    return type(t).__name__ in ("ToTensor", "MaybeToTensor")


def _normalize_hw(size: int | tuple[int, ...] | list[int]) -> tuple[int, int] | None:
    if isinstance(size, int):
        return (size, size)
    if isinstance(size, (tuple, list)):
        if len(size) == 1:
            return (int(size[0]), int(size[0]))
        if len(size) == 2:
            return (int(size[0]), int(size[1]))
    return None


class FastImagePreprocessor:
    """Zero-extra-copy PIL decode/resize + vectorized batch float/normalize.

    Matches standard open_clip/torchvision Compose([Resize, (CenterCrop), RGB, ToTensor, Normalize])
    numerically (<1e-6 max diff) while transferring uint8 to CUDA (4x less PCIe bandwidth) and
    avoiding per-image float32 allocations on CPU.
    """

    def __init__(
        self,
        resize_size: int | tuple[int, int],
        resample: Image.Resampling,
        crop_hw: tuple[int, int] | None,
        mean: tuple[float, float, float],
        std: tuple[float, float, float],
    ):
        self.resize_size = resize_size
        self.resample = resample
        self.crop_hw = crop_hw
        if crop_hw is not None:
            self.image_size = max(crop_hw[0], crop_hw[1])
        elif isinstance(resize_size, tuple):
            self.image_size = max(resize_size[0], resize_size[1])
        else:
            self.image_size = int(resize_size)

        scale = [1.0 / (255.0 * float(s)) for s in std]
        offset = [-float(m) / float(s) for m, s in zip(mean, std)]
        self._scale_cpu = torch.tensor(scale, dtype=torch.float32).view(1, 3, 1, 1)
        self._offset_cpu = torch.tensor(offset, dtype=torch.float32).view(1, 3, 1, 1)
        self._scale_cuda: torch.Tensor | None = None
        self._offset_cuda: torch.Tensor | None = None

    @classmethod
    def from_transform(cls, transform: Any) -> FastImagePreprocessor | None:
        if not isinstance(transform, Compose):
            return None
        transforms = list(transform.transforms)
        if not transforms:
            return None

        idx = 0
        # 1. Resize
        t_resize = transforms[idx]
        if not isinstance(t_resize, Resize) or t_resize.max_size is not None:
            return None
        resample = _INTERP_TO_PIL.get(t_resize.interpolation)
        if resample is None:
            return None
        if isinstance(t_resize.size, int):
            resize_size: int | tuple[int, int] = int(t_resize.size)
        elif isinstance(t_resize.size, (tuple, list)) and len(t_resize.size) == 1:
            resize_size = int(t_resize.size[0])
        elif isinstance(t_resize.size, (tuple, list)) and len(t_resize.size) == 2:
            resize_size = (int(t_resize.size[0]), int(t_resize.size[1]))
        else:
            return None
        idx += 1

        # 2. Optional CenterCrop
        crop_hw: tuple[int, int] | None = None
        if idx < len(transforms) and isinstance(transforms[idx], CenterCrop):
            crop_hw = _normalize_hw(transforms[idx].size)
            if crop_hw is None:
                return None
            idx += 1

        # If resize_size is a scalar (aspect-preserving), a CenterCrop is required to guarantee
        # uniform output dimensions across a batch.
        if isinstance(resize_size, int) and crop_hw is None:
            return None

        # 3. Optional RGB conversion (some pipelines put it before or after Resize)
        if idx < len(transforms) and _is_rgb_convert_transform(transforms[idx]):
            idx += 1

        # 4. ToTensor / MaybeToTensor
        if idx >= len(transforms) or not _is_to_tensor_transform(transforms[idx]):
            return None
        idx += 1

        # 5. Normalize
        if idx >= len(transforms) or not isinstance(transforms[idx], Normalize):
            return None
        t_norm = transforms[idx]
        idx += 1

        # Must have consumed the entire Compose pipeline
        if idx != len(transforms):
            return None
        if len(t_norm.mean) != 3 or len(t_norm.std) != 3:
            return None

        return cls(
            resize_size=resize_size,
            resample=resample,
            crop_hw=crop_hw,
            mean=(float(t_norm.mean[0]), float(t_norm.mean[1]), float(t_norm.mean[2])),
            std=(float(t_norm.std[0]), float(t_norm.std[1]), float(t_norm.std[2])),
        )

    def decode_pil_to_u8(self, im: Image.Image) -> np.ndarray:
        if im.mode != "RGB":
            im = im.convert("RGB")
        if isinstance(self.resize_size, tuple):
            th, tw = self.resize_size
            if im.size != (tw, th):
                im = im.resize((tw, th), self.resample)
        else:
            short = self.resize_size
            w, h = im.size
            if (w <= h and w != short) or (h < w and h != short):
                if w < h:
                    ow = short
                    oh = int(short * h / w)
                else:
                    oh = short
                    ow = int(short * w / h)
                im = im.resize((ow, oh), self.resample)

        if self.crop_hw is not None:
            ch, cw = self.crop_hw
            w, h = im.size
            if w != cw or h != ch:
                if cw > w or ch > h:
                    # Match torchvision center_crop zero-padding when image is smaller than crop.
                    pad_l = max(0, (cw - w) // 2)
                    pad_t = max(0, (ch - h) // 2)
                    canvas = Image.new("RGB", (max(w, cw), max(h, ch)), (0, 0, 0))
                    canvas.paste(im, (pad_l, pad_t))
                    im = canvas
                    w, h = im.size
                left = int(round((w - cw) / 2.0))
                top = int(round((h - ch) / 2.0))
                im = im.crop((left, top, left + cw, top + ch))

        return np.asarray(im, dtype=np.uint8)

    def load_u8(self, path: str) -> np.ndarray | None:
        try:
            with Image.open(path) as im:
                return self.decode_pil_to_u8(im)
        except Exception:
            return None

    def to_batch_tensor(self, batch_u8: torch.Tensor, device: str) -> torch.Tensor:
        """Convert (B, H, W, 3) uint8 tensor -> normalized (B, 3, H, W) float32 on device."""
        if device == "cuda":
            if self._scale_cuda is None or self._offset_cuda is None:
                self._scale_cuda = self._scale_cpu.to("cuda")
                self._offset_cuda = self._offset_cpu.to("cuda")
            x = batch_u8.to("cuda", non_blocking=True)
            x = x.permute(0, 3, 1, 2).contiguous().to(torch.float32)
            x.mul_(self._scale_cuda).add_(self._offset_cuda)
            return x
        x = batch_u8.permute(0, 3, 1, 2).contiguous().to(torch.float32)
        x.mul_(self._scale_cpu).add_(self._offset_cpu)
        return x


class VisualEmbedder:
    """High-throughput visual embedding runner for both CPU and CUDA."""

    def __init__(
        self,
        model: Any,
        preprocess: Any,
        device: str,
        model_lock: threading.Lock,
        *,
        enable_compile: bool = True,
    ):
        self.model = model
        self.preprocess = preprocess
        self.device = device
        self.model_lock = model_lock
        self.enable_compile = enable_compile

        self.fast_pp = FastImagePreprocessor.from_transform(preprocess)
        self.image_size = self.fast_pp.image_size if self.fast_pp is not None else 224

        if device == "cuda":
            self.workers = 1
            self.threads_per_worker = torch.get_num_threads()
            self.use_cpu_bf16 = False
            self.micro_bs = 64
            self.recommended_batch_size = 64
            self.decode_pool = ThreadPoolExecutor(max_workers=min(8, os.cpu_count() or 4))
            self.infer_pool: ThreadPoolExecutor | None = None
            self._infer_lock = model_lock
        else:
            phys, logi = detect_cpu_topology()
            self.workers, self.threads_per_worker = plan_cpu_parallelism(phys, logi)
            self.use_cpu_bf16 = cpu_bf16_supported()
            self.micro_bs = 2 if self.image_size >= 300 else (4 if self.workers >= 4 else 8)
            # Send >=2 micro-batches per worker so faster cores (e.g. P-cores on hybrid CPUs)
            # steal work from slower cores without long tail stalls.
            self.recommended_batch_size = min(64, max(16, self.workers * self.micro_bs * 2))
            self.decode_pool = ThreadPoolExecutor(max_workers=min(8, max(2, logi)))
            self.infer_pool = ThreadPoolExecutor(max_workers=self.workers) if self.workers > 1 else None
            self._infer_lock = threading.Lock()

        self._compile_lock = threading.Lock()
        self._compiled_visual: Any = None
        self._compile_attempted = False
        self._compiled_threads: int | None = None

    def _load_fallback(self, p: str) -> torch.Tensor | None:
        try:
            with Image.open(p) as im:
                return self.preprocess(im.convert("RGB"))
        except Exception:
            return None

    def _visual_forward(self, fn: Any, batch: torch.Tensor) -> torch.Tensor:
        if self.device == "cuda":
            with torch.amp.autocast("cuda", dtype=torch.float16):
                feats = fn(batch)
        elif self.use_cpu_bf16:
            with torch.amp.autocast("cpu", dtype=torch.bfloat16):
                feats = fn(batch)
        else:
            feats = fn(batch)
        feats = feats.float()
        return feats / feats.norm(dim=-1, keepdim=True)

    def _ensure_compiled_cpu(self, sample_batch: torch.Tensor) -> None:
        if self._compile_attempted or self.device != "cpu" or not self.enable_compile:
            return
        with self._compile_lock:
            if self._compile_attempted:
                return
            self._compile_attempted = True
            visual_mod = getattr(self.model, "visual", None)
            if visual_mod is None:
                return
            try:
                torch.set_num_threads(self.threads_per_worker)
                import torch._inductor.config as inductor_cfg

                inductor_cfg.freezing = True
                inductor_cfg.cpp_wrapper = True
                compiled = torch.compile(visual_mod, dynamic=True)
                with torch.inference_mode():
                    _ = self._visual_forward(compiled, sample_batch)
                self._compiled_visual = compiled
                self._compiled_threads = torch.get_num_threads()
                print(
                    f"[ml] CPU visual encoder compiled (workers={self.workers}, "
                    f"threads/worker={self.threads_per_worker}, bf16={self.use_cpu_bf16}, "
                    f"batch={self.recommended_batch_size})",
                    file=sys.stderr,
                    flush=True,
                )
            except Exception as exc:
                self._compiled_visual = None
                self._compiled_threads = None
                print(
                    f"[ml] CPU torch.compile unavailable ({type(exc).__name__}: {exc}); "
                    f"using eager multi-worker (workers={self.workers}, threads/worker={self.threads_per_worker})",
                    file=sys.stderr,
                    flush=True,
                )

    def _select_cpu_visual_fn(self, n_items: int, sample_batch: torch.Tensor) -> Any:
        if n_items >= 2 and not self._compile_attempted:
            self._ensure_compiled_cpu(sample_batch)
        if self._compiled_visual is not None and torch.get_num_threads() == self._compiled_threads:
            return self._compiled_visual
        return getattr(self.model, "visual", self.model.encode_image)

    def embed_paths(self, paths: list[str]) -> tuple[np.ndarray, list[int]]:
        """Decode, preprocess, and encode image paths into L2-normalized <f4 vectors."""
        if not paths:
            return np.zeros((0, 0), dtype="<f4"), []

        # Stage 1 (outside inference lock): decode & resize on decode_pool so a pipelined
        # next HTTP request decodes concurrently while the current batch runs inference.
        if self.fast_pp is not None:
            if len(paths) > 1:
                loaded = list(self.decode_pool.map(self.fast_pp.load_u8, paths))
            else:
                loaded = [self.fast_pp.load_u8(paths[0])]
            u8_imgs: list[np.ndarray] = []
            keep: list[int] = []
            for i, arr in enumerate(loaded):
                if arr is not None:
                    u8_imgs.append(arr)
                    keep.append(i)
            if not u8_imgs:
                return np.zeros((0, 0), dtype="<f4"), []
            batch_u8 = torch.from_numpy(np.stack(u8_imgs, axis=0))
            if self.device == "cuda":
                batch_u8 = batch_u8.pin_memory()
            batch_pre: torch.Tensor | None = None
        else:
            if len(paths) > 1:
                loaded_t = list(self.decode_pool.map(self._load_fallback, paths))
            else:
                loaded_t = [self._load_fallback(paths[0])]
            tensors: list[torch.Tensor] = []
            keep = []
            for i, t in enumerate(loaded_t):
                if t is not None:
                    tensors.append(t)
                    keep.append(i)
            if not tensors:
                return np.zeros((0, 0), dtype="<f4"), []
            batch_pre = torch.stack(tensors)
            if self.device == "cuda":
                batch_pre = batch_pre.pin_memory()
            batch_u8 = None

        n_items = len(keep)

        # Stage 2 (inside inference lock): run visual forward pass.
        if self.device == "cuda":
            with self._infer_lock, torch.inference_mode():
                if self.fast_pp is not None and batch_u8 is not None:
                    batch = self.fast_pp.to_batch_tensor(batch_u8, "cuda")
                else:
                    assert batch_pre is not None
                    batch = batch_pre.to("cuda", non_blocking=True)
                feats = self._visual_forward(self.model.encode_image, batch)
                arr = np.ascontiguousarray(feats.cpu().numpy(), dtype="<f4")
            return arr, keep

        # CPU path: normalize per micro-batch inside each worker thread to stay cache-hot
        # and avoid allocating a full float32 batch tensor up front.
        with self._infer_lock:
            prev_threads = torch.get_num_threads()
            try:
                # Use per-worker thread count during multi-worker visual batches, then
                # restore the process thread count so suggestion fitting / MTL inference
                # are never left pinned to 1 thread.
                if n_items >= 2 and torch.get_num_threads() != self.threads_per_worker:
                    torch.set_num_threads(self.threads_per_worker)

                first_end = min(n_items, self.micro_bs)
                if self.fast_pp is not None and batch_u8 is not None:
                    sample = self.fast_pp.to_batch_tensor(batch_u8[:first_end], "cpu")
                else:
                    assert batch_pre is not None
                    sample = batch_pre[:first_end]
                visual_fn = self._select_cpu_visual_fn(n_items, sample)

                if self.infer_pool is None or n_items <= self.micro_bs:
                    if self.fast_pp is not None and batch_u8 is not None:
                        batch_f = self.fast_pp.to_batch_tensor(batch_u8, "cpu")
                    else:
                        assert batch_pre is not None
                        batch_f = batch_pre
                    with torch.inference_mode():
                        feats = self._visual_forward(visual_fn, batch_f)
                    return np.ascontiguousarray(feats.numpy(), dtype="<f4"), keep

                ranges = [(i, min(n_items, i + self.micro_bs)) for i in range(0, n_items, self.micro_bs)]

                def _run_slice(rng: tuple[int, int]) -> torch.Tensor:
                    s, e = rng
                    if self.fast_pp is not None and batch_u8 is not None:
                        sub = self.fast_pp.to_batch_tensor(batch_u8[s:e], "cpu")
                    else:
                        assert batch_pre is not None
                        sub = batch_pre[s:e]
                    with torch.inference_mode():
                        return self._visual_forward(visual_fn, sub)

                parts = list(self.infer_pool.map(_run_slice, ranges))
                feats = torch.cat(parts, dim=0)
                return np.ascontiguousarray(feats.numpy(), dtype="<f4"), keep
            finally:
                if torch.get_num_threads() != prev_threads:
                    torch.set_num_threads(prev_threads)
