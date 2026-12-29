/** Renders a tag name inside a single-line chip: for hierarchical tags
 *  (`parent/sub/leaf`), the parent path truncates first with an ellipsis so the
 *  leaf segment stays visible (`parent/…/leaf`). */
export function TagLabel({ tag }: { tag: string }) {
  const slash = tag.lastIndexOf("/");
  if (slash <= 0 || slash === tag.length - 1) {
    return <span className="chip-tag-flat">{tag}</span>;
  }
  const parent = tag.slice(0, slash);
  const leaf = tag.slice(slash + 1);
  return (
    <span className="chip-tag">
      <span className="chip-tag-parent">{parent}</span>
      <span className="chip-tag-leaf">
        <span className="chip-tag-sep">/</span>
        {leaf}
      </span>
    </span>
  );
}
