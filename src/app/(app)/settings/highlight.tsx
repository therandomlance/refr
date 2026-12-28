"use client";

import { createContext, useContext } from "react";
import { normalizeSearchTerms, splitHighlightSegments } from "refr/lib/settings-search";

const SettingsSearchContext = createContext("");

export function SettingsSearchProvider({
  query,
  children,
}: {
  query: string;
  children: React.ReactNode;
}) {
  return <SettingsSearchContext.Provider value={query}>{children}</SettingsSearchContext.Provider>;
}

export function useSettingsSearchQuery(): string {
  return useContext(SettingsSearchContext);
}

/** Highlights substrings matching the active settings search query. */
export function Highlight({ text }: { text: string }) {
  const query = useSettingsSearchQuery();
  if (!query.trim()) return <>{text}</>;
  const parts = splitHighlightSegments(text, query);
  if (parts.length === 1 && !parts[0]?.match) return <>{text}</>;
  return (
    <>
      {parts.map((part, i) =>
        part.match ? (
          <mark key={i} className="settings-highlight">
            {part.text}
          </mark>
        ) : (
          <span key={i}>{part.text}</span>
        ),
      )}
    </>
  );
}

/** Displays highlighted matches for closed <select> options whose labels match the active search query. */
export function SelectOptionMatches({ options }: { options: readonly string[] }) {
  const query = useSettingsSearchQuery();
  const terms = normalizeSearchTerms(query);
  if (terms.length === 0) return null;
  const matched = options.filter((opt) => {
    const low = opt.toLowerCase();
    return terms.some((t) => low.includes(t));
  });
  if (matched.length === 0) return null;
  return (
    <span className="settings-option-match">
      {matched.map((opt, i) => (
        <span key={opt}>
          {i > 0 && " · "}
          <Highlight text={opt} />
        </span>
      ))}
    </span>
  );
}
