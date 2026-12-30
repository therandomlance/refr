"use client";

import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { httpBatchStreamLink, httpLink, loggerLink, splitLink } from "@trpc/client";
import { createTRPCReact } from "@trpc/react-query";
import { type inferRouterInputs, type inferRouterOutputs } from "@trpc/server";
import { useState } from "react";

import { type AppRouter } from "refr/server/api/root";
import { createQueryClient } from "./query-client";
import { ActionFeedback } from "refr/app/_components/action-feedback";

let clientQueryClientSingleton: QueryClient | undefined = undefined;
const getQueryClient = () => {
  if (typeof window === "undefined") {
    // Server: always make a new query client
    return createQueryClient();
  }
  // Browser: use singleton pattern to keep the same query client
  clientQueryClientSingleton ??= createQueryClient();

  return clientQueryClientSingleton;
};

export const api = createTRPCReact<AppRouter>();

/**
 * Inference helper for inputs.
 *
 * @example type HelloInput = RouterInputs['example']['hello']
 */
export type RouterInputs = inferRouterInputs<AppRouter>;

/**
 * Inference helper for outputs.
 *
 * @example type HelloOutput = RouterOutputs['example']['hello']
 */
export type RouterOutputs = inferRouterOutputs<AppRouter>;

function isHeavyMlTrpcOp(op: { path: string; input: unknown }): boolean {
  if (op.path.startsWith("ml.suggest") || op.path === "ml.similar") return true;
  if (op.path === "search.query" && op.input && typeof op.input === "object" && "tokens" in op.input) {
    const tokens = (op.input as { tokens?: unknown }).tokens;
    if (Array.isArray(tokens)) {
      return tokens.some((t) => {
        if (!t || typeof t !== "object") return false;
        const rec = t as { kind?: unknown; tag?: unknown };
        return (
          rec.kind === "text" ||
          rec.kind === "similar" ||
          rec.kind === "image" ||
          (rec.kind === "tag" && typeof rec.tag === "string" && rec.tag.startsWith("suggest:"))
        );
      });
    }
  }
  return false;
}

export function TRPCReactProvider(props: { children: React.ReactNode }) {
  const queryClient = getQueryClient();

  const [trpcClient] = useState(() =>
    api.createClient({
      links: [
        loggerLink({
          enabled: (op) =>
            process.env.NODE_ENV === "development" ||
            (op.direction === "down" && op.result instanceof Error),
        }),
        // Keep heavy ML suggestion/similarity/suggest-search calls off the shared batch stream so
        // fast SQLite queries (files.list, timeline, tagTree) never stall behind them
        // on reverse proxies or shared HTTP streams.
        splitLink({
          condition: (op) => isHeavyMlTrpcOp(op),
          true: httpLink({
            url: getBaseUrl() + "/api/trpc",
            headers: () => {
              const headers = new Headers();
              headers.set("x-trpc-source", "nextjs-react");
              return headers;
            },
          }),
          false: httpBatchStreamLink({
            url: getBaseUrl() + "/api/trpc",
            // many small per-tile queries (tile tag badges) batch into one GET; split long URLs
            maxURLLength: 6000,
            headers: () => {
              const headers = new Headers();
              headers.set("x-trpc-source", "nextjs-react");
              return headers;
            },
          }),
        }),
      ],
    })
  );

  return (
    <QueryClientProvider client={queryClient}>
      <api.Provider client={trpcClient} queryClient={queryClient}>
        <ActionFeedback>{props.children}</ActionFeedback>
      </api.Provider>
    </QueryClientProvider>
  );
}

function getBaseUrl() {
  if (typeof window !== "undefined") return window.location.origin;
  if (process.env.VERCEL_URL) return `https://${process.env.VERCEL_URL}`;
  return `http://localhost:${process.env.PORT ?? 3000}`;
}
