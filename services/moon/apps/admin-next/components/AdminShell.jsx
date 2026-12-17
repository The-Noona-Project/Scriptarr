"use client";

/**
 * @file Dense Arr-style shell for Moon's Next admin foundation.
 */

import {useInstallPrompt} from "../../shared/useInstallPrompt.js";
import SiteHeader from "../../shared/SiteHeader.jsx";
import {requestJson} from "../lib/api.js";
import {clearPersistentMoonJsonCache} from "../../user-next/lib/persistentJsonCache.js";
import {hasAdminGrant} from "../lib/access.js";
import {useEffect} from "react";
import {usePathname} from "next/navigation";
import {filterRoutesForUser} from "../lib/access.js";
import {useGlobalLoadingActivity} from "../lib/loadingActivity.js";
import {getAdminNavigationGroups, matchAdminRoute} from "../lib/routes.js";
import GlobalLoadingOverlay from "./GlobalLoadingOverlay.jsx";
import {useAdminChrome} from "./AdminProviders.jsx";

const logout = async () => {
  const result = await requestJson("/api/moon/auth/logout", {method:"POST"});
  await clearPersistentMoonJsonCache();
  return result;
};

const toPublicAdminPath = (pathname) => {
  const normalized = pathname || "/";
  if (normalized.startsWith("/admin")) {
    return normalized;
  }
  return `/admin${normalized === "/" ? "" : normalized}`;
};

const AdminAuthResolvingSurface = ({label = "Checking admin session."}) => (
  <main className="admin-auth-resolving" role="status" aria-live="polite">
    <span>{label}</span>
  </main>
);

/**
 * Wrap admin routes in the shared shell, nav, and route guard.
 *
 * @param {{children: import("react").ReactNode}} props
 * @returns {import("react").ReactNode}
 */
export const AdminShell = ({children}) => {
  const pathname = usePathname();
  const publicPathname = toPublicAdminPath(pathname);
  const route = matchAdminRoute(publicPathname);
  const chrome = useAdminChrome();
  const {installAvailable, promptInstall} = useInstallPrompt();
  const groups = getAdminNavigationGroups()
    .map((group) => ({
      ...group,
      routes: filterRoutesForUser(group.routes, chrome.user)
    }))
    .filter((group) => group.routes.length > 0);
  const activeNavId = route.id === "library-title" ? "library" : route.id === "settings-database" ? "settings" : route.id;
  const siteName = chrome.branding?.siteName || "Scriptarr";
  const loadingActivity = useGlobalLoadingActivity();

  useEffect(() => {
    if (!chrome.loading && chrome.user && !chrome.canAccessAdmin) {
      window.location.replace("/");
    }
  }, [chrome.canAccessAdmin, chrome.loading, chrome.user]);

  useEffect(() => {
    document.title = `${route.title} - ${siteName} Admin`;
  }, [route.title, siteName]);

  const sessionDelayed = Boolean(chrome.authError || chrome.bootstrapError);

  if (chrome.loading || !chrome.user) {
    return <AdminAuthResolvingSurface label={sessionDelayed ? "Session check is delayed. Retrying." : chrome.loading ? "Checking admin session." : "Opening login."} />;
  }

  const firstAllowed = groups[0]?.routes[0]?.path;
  const redirect = publicPathname === "/admin" && !hasAdminGrant(chrome.user, "overview") && firstAllowed;
  if (chrome.canAccessAdmin && redirect) return <AdminLanding path={firstAllowed}/>;
  if (!chrome.canAccessAdmin) return <AdminAuthResolvingSurface/>;

  return <>
    <SiteHeader path={publicPathname} branding={chrome.branding} user={chrome.user} request={requestJson}
      groups={groups} logout={logout} install={installAvailable ? promptInstall : null}/>
    <div className="admin-next-shell">
      <GlobalLoadingOverlay active={loadingActivity.active} label={loadingActivity.label} />
      <aside className="admin-sidebar">
        <nav className="admin-nav" aria-label="Admin navigation">
          {groups.map((group) => (
            <section className="admin-nav-group" key={group.label}>
              <div className="admin-nav-label">{group.label}</div>
              {group.routes.map((navRoute) => (
                <a
                  className={navRoute.id === activeNavId ? "admin-nav-link is-active" : "admin-nav-link"}
                  href={navRoute.path}
                  key={navRoute.id}
                >
                  <span>{navRoute.navLabel}</span>
                  {navRoute.ported ? <em>live</em> : null}
                </a>
              ))}
            </section>
          ))}
        </nav>
      </aside>
      <div className="admin-stage">
        <header className="admin-topbar">
          <div>
            <div className="admin-kicker">{route.group}</div>
            <h1>{route.title}</h1>
            <p>{route.description}</p>
          </div>
          <div className="admin-topbar-actions">
            {sessionDelayed ? <span className="admin-badge warning" role="status">Session retrying</span> : null}
          </div>
        </header>
        <main className="admin-page-surface">{children}</main>
      </div>
    </div>
  </>;
};

function AdminLanding({path}) {
  useEffect(() => { window.location.replace(path); }, [path]);
  return <AdminAuthResolvingSurface label="Opening admin tools…"/>;
}

export default AdminShell;
