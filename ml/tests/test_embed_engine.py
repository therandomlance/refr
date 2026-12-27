"""Unit tests for ml/embed_engine.py."""
from __future__ import annotations

import os
from pathlib import Path
import sys
import tempfile
import threading
import unittest

import numpy as np
from PIL import Image
import torch
import torch.nn as nn
from torchvision.transforms import CenterCrop, Compose, InterpolationMode, Normalize, Resize, ToTensor

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import embed_engine


class DummyVisual(nn.Module):
    def __init__(self, out_dim: int = 32):
        super().__init__()
        self.pool = nn.AdaptiveAvgPool2d((2, 2))
        self.proj = nn.Linear(12, out_dim, bias=False)
        with torch.no_grad():
            torch.manual_seed(7)
            nn.init.normal_(self.proj.weight)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        h = self.pool(x).flatten(1)
        return self.proj(h)


class DummyModel(nn.Module):
    def __init__(self, out_dim: int = 32):
        super().__init__()
        self.visual = DummyVisual(out_dim)

    def encode_image(self, x: torch.Tensor) -> torch.Tensor:
        return self.visual(x)


class TestCpuTopology(unittest.TestCase):
    def test_detect_topology_bounds(self):
        phys, logi = embed_engine.detect_cpu_topology()
        self.assertGreaterEqual(phys, 1)
        self.assertGreaterEqual(logi, phys)

    def test_plan_cpu_parallelism(self):
        cases = [
            ((1, 1), (1, 1)),
            ((2, 2), (2, 1)),
            ((2, 4), (2, 2)),
            ((4, 4), (4, 1)),
            ((4, 8), (4, 2)),
            ((8, 16), (8, 1)),
            ((16, 24), (16, 1)),
            ((32, 64), (16, 2)),
            ((64, 128), (16, 4)),
        ]
        for inp, expected in cases:
            self.assertEqual(embed_engine.plan_cpu_parallelism(*inp), expected, f"failed for {inp}")


class TestFastImagePreprocessor(unittest.TestCase):
    def _make_test_images(self, tmpdir: Path) -> list[Path]:
        specs = [
            ("landscape.png", (120, 80), "RGB"),
            ("portrait.png", (70, 140), "RGB"),
            ("square.png", (96, 96), "RGB"),
            ("gray.png", (100, 90), "L"),
            ("rgba.png", (110, 60), "RGBA"),
            ("tiny.png", (16, 12), "RGB"),
        ]
        rng = np.random.default_rng(42)
        out = []
        for name, (w, h), mode in specs:
            if mode == "L":
                arr = rng.integers(0, 256, size=(h, w), dtype=np.uint8)
            elif mode == "RGBA":
                arr = rng.integers(0, 256, size=(h, w, 4), dtype=np.uint8)
            else:
                arr = rng.integers(0, 256, size=(h, w, 3), dtype=np.uint8)
            p = tmpdir / name
            Image.fromarray(arr, mode=mode).save(p)
            out.append(p)
        return out

    def _assert_matches_torchvision(self, pp: Compose, img_paths: list[Path]):
        fast = embed_engine.FastImagePreprocessor.from_transform(pp)
        self.assertIsNotNone(fast)
        assert fast is not None
        u8s = [fast.load_u8(str(p)) for p in img_paths]
        self.assertTrue(all(x is not None for x in u8s))
        got = fast.to_batch_tensor(torch.from_numpy(np.stack(u8s, axis=0)), "cpu")
        ref = torch.stack([pp(Image.open(p).convert("RGB")) for p in img_paths])
        max_diff = float((got - ref).abs().max().item())
        self.assertLess(max_diff, 1e-5, f"max_diff={max_diff}")

    def test_matches_siglip_and_pecore_and_clip_transforms(self):
        with tempfile.TemporaryDirectory() as td:
            img_paths = self._make_test_images(Path(td))
            # SigLIP2-style tuple Resize BICUBIC
            pp_siglip = Compose([
                Resize((64, 64), interpolation=InterpolationMode.BICUBIC, antialias=True),
                ToTensor(),
                Normalize(mean=(0.5, 0.5, 0.5), std=(0.5, 0.5, 0.5)),
            ])
            self._assert_matches_torchvision(pp_siglip, img_paths)

            # PE-Core-L-style tuple Resize BILINEAR
            pp_pecore = Compose([
                Resize((84, 84), interpolation=InterpolationMode.BILINEAR, antialias=True),
                ToTensor(),
                Normalize(mean=(0.5, 0.5, 0.5), std=(0.5, 0.5, 0.5)),
            ])
            self._assert_matches_torchvision(pp_pecore, img_paths)

            # OpenAI CLIP-style scalar Resize + CenterCrop
            pp_clip = Compose([
                Resize(64, interpolation=InterpolationMode.BICUBIC, antialias=True),
                CenterCrop((64, 64)),
                ToTensor(),
                Normalize(mean=(0.48145466, 0.4578275, 0.40821073), std=(0.26862954, 0.26130258, 0.27577711)),
            ])
            self._assert_matches_torchvision(pp_clip, img_paths)

    def test_rejects_unrecognized_transform_cleanly(self):
        pp_custom = Compose([
            Resize((64, 64), max_size=128),
            ToTensor(),
            Normalize(mean=(0.5, 0.5, 0.5), std=(0.5, 0.5, 0.5)),
        ])
        self.assertIsNone(embed_engine.FastImagePreprocessor.from_transform(pp_custom))

        pp_extra = Compose([
            Resize((64, 64)),
            ToTensor(),
            Normalize(mean=(0.5, 0.5, 0.5), std=(0.5, 0.5, 0.5)),
            lambda x: x,
        ])
        self.assertIsNone(embed_engine.FastImagePreprocessor.from_transform(pp_extra))


class TestVisualEmbedder(unittest.TestCase):
    def test_multiworker_order_and_missing_paths_and_accuracy(self):
        with tempfile.TemporaryDirectory() as td:
            tmpdir = Path(td)
            rng = np.random.default_rng(123)
            paths = []
            for i in range(18):
                p = tmpdir / f"img_{i:02d}.png"
                arr = rng.integers(0, 256, size=(40, 50, 3), dtype=np.uint8)
                Image.fromarray(arr, mode="RGB").save(p)
                paths.append(str(p))

            # Insert missing/corrupt paths at start, middle, end
            bad1 = str(tmpdir / "missing_a.png")
            bad2 = str(tmpdir / "corrupt.png")
            Path(bad2).write_bytes(b"not an image")
            all_paths = [bad1] + paths[:9] + [bad2] + paths[9:]

            pp = Compose([
                Resize((32, 32), interpolation=InterpolationMode.BILINEAR, antialias=True),
                ToTensor(),
                Normalize(mean=(0.5, 0.5, 0.5), std=(0.5, 0.5, 0.5)),
            ])
            model = DummyModel(out_dim=32).eval()
            embedder = embed_engine.VisualEmbedder(
                model, pp, "cpu", threading.Lock(), enable_compile=False
            )
            embedder.micro_bs = 3

            vecs, kept = embedder.embed_paths(all_paths)
            expected_kept = list(range(1, 10)) + list(range(11, 20))
            self.assertEqual(kept, expected_kept)
            self.assertEqual(vecs.shape, (18, 32))
            self.assertEqual(vecs.dtype, np.dtype("<f4"))

            # Verify exact match with single-thread reference
            with torch.inference_mode():
                ref_in = torch.stack([pp(Image.open(p).convert("RGB")) for p in paths])
                ref = model.encode_image(ref_in).float()
                ref = (ref / ref.norm(dim=-1, keepdim=True)).numpy()
            cos = (vecs * ref).sum(axis=-1)
            self.assertGreater(float(cos.min()), 0.99999)

            # Empty / all-bad returns empty arrays
            empty_vecs, empty_kept = embedder.embed_paths([bad1, bad2])
            self.assertEqual(empty_kept, [])
            self.assertEqual(empty_vecs.shape[0], 0)

    def test_restores_torch_num_threads_after_batch(self):
        with tempfile.TemporaryDirectory() as td:
            tmpdir = Path(td)
            rng = np.random.default_rng(99)
            paths = []
            for i in range(6):
                p = tmpdir / f"t_{i}.png"
                arr = rng.integers(0, 256, size=(32, 32, 3), dtype=np.uint8)
                Image.fromarray(arr, mode="RGB").save(p)
                paths.append(str(p))

            pp = Compose([
                Resize((32, 32), interpolation=InterpolationMode.BILINEAR, antialias=True),
                ToTensor(),
                Normalize(mean=(0.5, 0.5, 0.5), std=(0.5, 0.5, 0.5)),
            ])
            model = DummyModel(out_dim=16).eval()
            embedder = embed_engine.VisualEmbedder(
                model, pp, "cpu", threading.Lock(), enable_compile=False
            )
            embedder.threads_per_worker = 1
            embedder.micro_bs = 2

            prev = torch.get_num_threads()
            try:
                torch.set_num_threads(2)
                embedder.embed_paths(paths)
                self.assertEqual(torch.get_num_threads(), 2)
            finally:
                torch.set_num_threads(prev)


if __name__ == "__main__":
    unittest.main()
