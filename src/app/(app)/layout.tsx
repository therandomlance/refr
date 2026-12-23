import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { SESSION_COOKIE, verifySession } from "refr/server/services/auth";
import { get as getConfig } from "refr/server/services/config";
import { Rail } from "refr/app/_components/rail";
import { ReferenceWindowProvider } from "refr/app/_components/reference-window";
import { MobileChromeProvider } from "refr/app/_components/mobile-chrome";

export const dynamic = "force-dynamic";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const jar = await cookies();
  if (!verifySession(jar.get(SESSION_COOKIE)?.value)) redirect("/login");
  const { nav } = getConfig();
  return (
    // ponytail: MobileChromeProvider wraps both Rail and .app-content so hiding the
    // mobile top bar on scroll (or immersive mode on boards) hides the floating bottom
    // rail in sync via [data-chrome-hidden="true"] on .app-shell.
    <MobileChromeProvider>
      <Rail initialNav={nav} />
      <div className="app-content flex min-h-0 min-w-0 flex-1 flex-col">
        <ReferenceWindowProvider>{children}</ReferenceWindowProvider>
      </div>
    </MobileChromeProvider>
  );
}
