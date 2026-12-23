import { redirect } from "next/navigation";
import { get as getConfig } from "refr/server/services/config";
import { firstVisibleNavHref } from "refr/lib/nav";

export const dynamic = "force-dynamic";

export default function Home() {
  redirect(firstVisibleNavHref(getConfig().nav));
}
