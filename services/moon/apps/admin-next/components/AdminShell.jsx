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
  const siteName = chrome.branding?.siteName || "Scriptarr";
  const {installAvailable, promptInstall} = useInstallPrompt();
  const groups = getAdminNavigationGroups()
    .map((group) => ({
      ...group,
      routes: filterRoutesForUser(group.routes, chrome.user)
    }))
    .filter((group) => group.routes.length > 0);
  const activeNavId = route.id === "library-title" ? "library" : route.id === "settings-database" ? "settings" : route.id;
  const current = groups.find(g => g.routes.some(r => r.id === activeNavId));
  const icons = {Overview:"M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z", Library:"M3 4v16M8 4v16M13 4v16M17 4l4 16",Downloads:"M12 2v13m-5-5 5 5 5-5M3 16v5h18v-5",Conversions:"M4 10a8 8 0 0 1 15-3l1 2m0-6v6h-6M20 14a8 8 0 0 1-15 3l-1-2m0 6v-6h6", Requests:"M4 4h16v13H9l-5 4zM8 9h8m-8 4h5",Discord:"M4 6q8-4 16 0l2 12-5 2-2-3H9l-2 3-5-2z M8 11v2m8-2v2", Users:"M3 21v-2a7 6 0 0 1 14 0v2M6 7a4 4 0 1 0 8 0a4 4 0 1 0-8 0M18 4q6 4 0 8m1 3q3 1 3 6", Settings:"M3 6h18M3 12h18M3 18h18M7 4v4m10 2v4M9 16v4",System:"M2 4h20v13H2zM8 21h8m-4-4v4"};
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
          {groups.map(group => <a key={group.label} className={"admin-nav-link"+(group===current?" is-active":"")} aria-current={group===current?"location":undefined} href={group.routes[0].path}>
            <svg aria-hidden="true" viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d={icons[group.label]}/></svg>
            {group.label}
          </a>)}
        </nav>
      </aside>
      <div className="admin-stage">
        <header className="admin-topbar">
          <div>
            <h1>{route.id==="library-title" ? route.title : current?.label==="Users"?"User management":current?.label || route.title}</h1>
          </div>
          <div className="admin-topbar-actions">
            {sessionDelayed ? <span className="admin-badge warning" role="status">Session retrying</span> : null}
          </div>
        </header>
        {current?.routes.length>1 && <nav className="ops-tabs" aria-label={current.label}>{current.routes.map(item=><a key={item.id} href={item.path} aria-current={item.id===activeNavId?"page":undefined}>{item.id==="library"?"Catalogue":item.navLabel}</a>)}</nav>}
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
