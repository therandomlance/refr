export type TagModelMode = "local" | "graph";

export const TAG_MODEL_MODES = ["local", "graph"] as const;

export type TagModelOption = {
  value: TagModelMode;
  label: string;
  description: string;
};

export const TAG_MODEL_OPTIONS: readonly TagModelOption[] = [
  {
    value: "local",
    label: "Balanced (local similarity)",
    description: "Best all-rounder for small tags, new folders, and new art styles. Works immediately on new imports.",
  },
  {
    value: "graph",
    label: "Deep discovery (neighbor graph)",
    description: "Stronger deep-tail recall on large tags and broader ✕ suppression. Uses the visual groups neighbor graph.",
  },
] as const;

export type MlModelPreset = {
  model: string;
  pretrained: string;
  label: string;
  note: string;
};

/** Drop-in open_clip presets curated for refr (all support encode_image + encode_text). */
export const ML_MODEL_PRESETS: readonly MlModelPreset[] = [
  {
    model: "ViT-B-16-SigLIP2",
    pretrained: "webli",
    label: "SigLIP2 B/16 · 224px (Default)",
    note: "768d · Fastest balanced CPU option (~5h / 200k imgs on 4 cores, ~2.4 GB RAM)",
  },
  {
    model: "ViT-B-16-SigLIP2-384",
    pretrained: "webli",
    label: "SigLIP2 B/16 · 384px (Sharper detail)",
    note: "768d · Same RAM & DB size as default; sharper on small & reference tags (~21h / 200k imgs on 4 CPU cores)",
  },
  {
    model: "ViT-SO400M-14-SigLIP2",
    pretrained: "webli",
    label: "SigLIP2 SO400M · 224px (Best text search)",
    note: "1152d · Strongest text search (+3.4 GB RAM, +49% DB size, ~42h+ / 200k imgs on 4 CPU cores)",
  },
  {
    model: "PE-Core-L-14-336",
    pretrained: "meta",
    label: "PE-Core L/14 · 336px (Max accuracy)",
    note: "1024d · Highest accuracy ceiling (+1.4 GB RAM, +33% DB size; GPU strongly recommended — multi-day on CPU)",
  },
] as const;

export function modelPresetKey(model: string, pretrained: string): string {
  return `${model}__${pretrained}`;
}

export function findModelPreset(model: string, pretrained: string): MlModelPreset | undefined {
  return ML_MODEL_PRESETS.find((p) => p.model === model && p.pretrained === pretrained);
}
