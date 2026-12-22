import { type NextRequest } from "next/server";
import { isAccent, renderFaviconSvg } from "refr/lib/brand-icon";
import { get as getConfig } from "refr/server/services/config";

export const dynamic = "force-dynamic";

export function GET(req: NextRequest) {
  const param = req.nextUrl.searchParams.get("accent");
  const explicit = isAccent(param);
  const accent = explicit ? param : getConfig().accent;

  return new Response(renderFaviconSvg(accent), {
    headers: {
      "Content-Type": "image/svg+xml; charset=utf-8",
      "Cache-Control": explicit ? "public, max-age=86400" : "no-cache",
    },
  });
}
