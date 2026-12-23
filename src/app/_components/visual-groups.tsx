"use client";

import { Icon } from "refr/app/_components/icon";
import { thumbUrl } from "refr/lib/thumbs";
import {
  isAutoVisualGroupLabel,
  visualGroupTitle,
  type VisualGroupLabelSource,
} from "refr/lib/clusters";

/** Clean 2x2 collage card for a visual group (used in Browse -> Visual). */
export function VisualGroupCard({
  label,
  labelSource,
  labelHint,
  count,
  previewIds,
  subgroups = 0,
  unclustered = false,
  onOpen,
  onContextMenu,
  onMenu,
}: {
  label: string;
  labelSource?: VisualGroupLabelSource;
  labelHint?: string;
  count: number;
  previewIds: string[];
  subgroups?: number;
  unclustered?: boolean;
  onOpen: () => void;
  onContextMenu?: (e: React.MouseEvent) => void;
  onMenu?: (x: number, y: number) => void;
}) {
  const thumbs = previewIds.slice(0, 4);
  const collageClass =
    thumbs.length <= 1 ? "c1" : thumbs.length === 2 ? "c2" : thumbs.length === 3 ? "c3" : "c4";
  const title = unclustered ? "Unclustered" : visualGroupTitle(label, "Untitled group", labelSource);
  const isAuto = !unclustered && isAutoVisualGroupLabel(labelSource);
  const fullTooltip = labelHint ? `${isAuto ? `*${title}` : title} — ${labelHint}` : (label || title);

  return (
    <div
      className={`vgroup-card ${unclustered ? "unclustered" : ""}`}
      onContextMenu={onContextMenu}
      title={fullTooltip}
    >
      <button
        type="button"
        className="vgroup-card-open"
        onClick={onOpen}
        aria-label={`Open ${title} (${count.toLocaleString()} images)`}
      >
        <div className="vgroup-collage-wrap">
          <div className={`vgroup-collage ${collageClass}`}>
            {thumbs.length > 0 ? (
              thumbs.map((id) => (
                // eslint-disable-next-line @next/next/no-img-element
                <img key={id} src={thumbUrl(id)} alt="" loading="lazy" decoding="async" />
              ))
            ) : (
              <div className="grid place-items-center text-xs text-fg-subtle">—</div>
            )}
          </div>
          <span className="vgroup-count-badge">{count.toLocaleString()}</span>
        </div>
        <div className="vgroup-card-footer flex w-full items-baseline justify-between gap-2 px-2.5 py-2 text-left">
          <span
            className={`min-w-0 flex-1 truncate text-[13px] ${
              unclustered || !label
                ? "font-medium text-fg-muted"
                : isAuto
                  ? "font-medium text-fg-muted"
                  : "font-semibold text-fg"
            }`}
          >
            {isAuto && <span className="mr-0.5 text-fg-subtle" aria-hidden="true">*</span>}
            {title}
          </span>
          {subgroups > 0 && (
            <span className="shrink-0 text-[11px] tabular-nums text-fg-subtle">
              {subgroups} {subgroups === 1 ? "subgroup" : "subgroups"}
            </span>
          )}
        </div>
      </button>
      {onMenu && (
        <button
          type="button"
          className="vgroup-card-menu"
          aria-label={`Actions for ${title}`}
          onClick={(e) => {
            e.stopPropagation();
            const r = e.currentTarget.getBoundingClientRect();
            onMenu(r.left, r.bottom);
          }}
        >
          <Icon name="more" size={16} />
        </button>
      )}
    </div>
  );
}
