import { useSyncExternalStore } from "react";

/** Breakpoint where the left rail moves to the floating bottom bar (globals.css). */
export const NARROW_MAX_WIDTH = 960;
export const NARROW_MEDIA_QUERY = `(max-width: ${NARROW_MAX_WIDTH}px)`;

/** Breakpoint where sidebars collapse into overlay drawers (phone only).
 *  Tablets (641px–960px) keep sidebars open in-flow like desktop. */
export const PHONE_MAX_WIDTH = 640;
export const PHONE_MEDIA_QUERY = `(max-width: ${PHONE_MAX_WIDTH}px)`;

/** SSR- and test-safe reactive wrapper around `window.matchMedia`. */
export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (cb) => {
      if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => undefined;
      const mq = window.matchMedia(query);
      mq.addEventListener("change", cb);
      return () => mq.removeEventListener("change", cb);
    },
    () => (typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(query).matches : false),
    () => false,
  );
}
