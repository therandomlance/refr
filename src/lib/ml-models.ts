export type TagModelMode = "local" | "graph" | "auto" | "vector";

export const TAG_MODEL_MODES = ["local", "graph", "auto", "vector"] as const;

export function isSharedTagModel(mode: TagModelMode): mode is "local" | "graph" {
  return mode === "local" || mode === "graph";
}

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
    note: "768d · Same RAM & DB size as default; much better on small/reference tags (~21h / 200k imgs on 4 CPU cores)",
  },
  {
    model: "ViT-SO400M-14-SigLIP2",
    pretrained: "webli",
    label: "SigLIP2 SO400M · 224px (Best text search)",
    note: "1152d · Best zero-shot text search (+3.4 GB RAM, +49% DB size, ~42h+ / 200k imgs on 4 CPU cores)",
  },
  {
    model: "PE-Core-L-14-336",
    pretrained: "meta",
    label: "PE-Core L/14 · 336px (Max hard-tail accuracy)",
    note: "1024d · Highest accuracy ceiling (+1.4 GB RAM, +33% DB size; GPU strongly recommended — multi-day on CPU)",
  },
] as const;

export function modelPresetKey(model: string, pretrained: string): string {
  return `${model}__${pretrained}`;
}

export function findModelPreset(model: string, pretrained: string): MlModelPreset | undefined {
  return ML_MODEL_PRESETS.find((p) => p.model === model && p.pretrained === pretrained);
}
