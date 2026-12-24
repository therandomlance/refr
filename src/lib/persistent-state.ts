import { useCallback, useEffect, useState } from "react";

/**
 * A boolean toggle that persists across reloads in localStorage. The fallback
 * initializer is used for the first render (SSR-safe — no hydration mismatch),
 * then the stored value overrides after mount. Each change writes back.
 * try/catch covers private mode / disabled storage (Safari throws on access).
 */
export function usePersistentBoolean(
  key: string,
  fallback: () => boolean,
): readonly [boolean, (v: boolean | ((prev: boolean) => boolean)) => void] {
  const [value, setValue] = useState(fallback);
  useEffect(() => {
    try {
      const stored = localStorage.getItem(key);
      if (stored !== null) setValue(stored === "1");
    } catch { /* storage unavailable */ }
  }, [key]);
  const update = useCallback(
    (v: boolean | ((prev: boolean) => boolean)) => {
      setValue((prev) => {
        const next = typeof v === "function" ? v(prev) : v;
        try { localStorage.setItem(key, next ? "1" : "0"); } catch { /* ignore */ }
        return next;
      });
    },
    [key],
  );
  return [value, update] as const;
}

/** A number that persists across reloads in localStorage (same contract as
 *  usePersistentBoolean). Stored values outside [min, max] are ignored. */
export function usePersistentNumber(
  key: string,
  fallback: number,
  min = -Infinity,
  max = Infinity,
): readonly [number, (v: number) => void] {
  const [value, setValue] = useState(fallback);
  useEffect(() => {
    try {
      const raw = localStorage.getItem(key);
      const stored = raw === null ? NaN : Number(raw);
      if (Number.isFinite(stored) && stored >= min && stored <= max) setValue(stored);
    } catch { /* storage unavailable */ }
  }, [key, min, max]);
  const update = useCallback(
    (next: number) => {
      setValue(next);
      try { localStorage.setItem(key, String(next)); } catch { /* ignore */ }
    },
    [key],
  );
  return [value, update] as const;
}

/** A string enum/value that persists across reloads in localStorage (SSR-safe).
 *  If `allowed` is provided, stored values outside the list are ignored. */
export function usePersistentString<T extends string>(
  key: string,
  fallback: T,
  allowed?: readonly T[],
): readonly [T, (v: T) => void] {
  const [value, setValue] = useState<T>(fallback);
  useEffect(() => {
    try {
      const stored = localStorage.getItem(key);
      if (stored !== null && (!allowed || (allowed as readonly string[]).includes(stored))) {
        setValue(stored as T);
      } else {
        setValue(fallback);
      }
    } catch {
      setValue(fallback);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const update = useCallback(
    (next: T) => {
      setValue(next);
      try { localStorage.setItem(key, next); } catch { /* ignore */ }
    },
    [key],
  );
  return [value, update] as const;
}

/** A string set persisted as a JSON array in localStorage (SSR-safe). */
export function usePersistentStringSet(
  key: string | null,
): readonly [ReadonlySet<string>, (updater: (prev: ReadonlySet<string>) => Set<string>) => void] {
  const [value, setValue] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    if (!key) return;
    try {
      const raw = localStorage.getItem(key);
      if (raw !== null) {
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          setValue(new Set(parsed.filter((v): v is string => typeof v === "string")));
          return;
        }
      }
      setValue(new Set());
    } catch {
      setValue(new Set());
    }
  }, [key]);
  const update = useCallback(
    (updater: (prev: ReadonlySet<string>) => Set<string>) => {
      setValue((prev) => {
        const next = updater(prev);
        if (key) {
          try { localStorage.setItem(key, JSON.stringify([...next])); } catch { /* ignore */ }
        }
        return next;
      });
    },
    [key],
  );
  return [value, update] as const;
}
