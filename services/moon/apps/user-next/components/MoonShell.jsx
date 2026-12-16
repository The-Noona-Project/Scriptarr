"use client";

/**
 * @file Shared app shell for Moon's Next-based user experience.
 */

import AccessPanel from "./AccessPanel.jsx";
import {useCallback, useEffect, useMemo, useRef, useState} from "react";
import Link from "next/link";
import {usePathname} from "next/navigation";
import {buildMoonLoginHref, loadMoonChromeContext, requestJson} from "../lib/api.js";
import {normalizeBrowseType} from "../lib/browse.js";
import {useGlobalLoadingActivity} from "../lib/loadingActivity.js";
import {startUserLiveInvalidation} from "../lib/live.js";
import {buildLibraryPath, classifyPathname, getLibraryTypes} from "../lib/navigationRoutes.js";
import {Flex} from "./UiPrimitives.jsx";
import {DesktopNavigation, MobileNavigation} from "./LocalNavigation.jsx";
import GlobalLoadingOverlay from "./GlobalLoadingOverlay.jsx";
import MoonChromeContext from "./MoonChromeContext.jsx";
import ProfileMenu from "./ProfileMenu.jsx";
import SiteFooter from "./SiteFooter.jsx";

/**
 * Build navigation groups for the Moon user shell.
 *
 * @param {string} pathname
 * @param {Array<{slug: string, label: string}>} libraryTypes
 * @param {string} activeType
 * @returns {Array<Record<string, any>>}
 */
const buildMenuGroups = (pathname, libraryTypes = [], activeType = "") => {
  const active = classifyPathname(pathname);
  const libraryLinks = libraryTypes.map((entry) => ({
    label: entry.label,
    href: buildLibraryPath(entry.slug),
    selected: active === "library" && entry.slug === activeType
  }));
  const librarySections = libraryLinks.length ? [{links: libraryLinks}] : [];

  return [
    {
      id: "home",
      label: "Home",
      href: "/",
      selected: active === "home"
    },
    {
      id: "library",
      label: "Library",
      href: "/library",
      selected: active === "library" || active === "title" || active === "reader",
      sections: librarySections
    },
    {
      id: "requests",
      label: "Requests",
      href: "/myrequests",
      selected: active === "requests"
    },
    {
      id: "following",
      label: "Following",
      href: "/following",
      selected: active === "following"
    }
  ];
};

const AuthResolvingSurface = ({label = "Checking session."}) => (
  <div className="moon-auth-resolving" role="status" aria-live="polite">
    <span>{label}</span>
  </div>
);


const UserLiveSync = ({enabled}) => {
  useEffect(() => {
    if (!enabled) {
      return undefined;
    }
    return startUserLiveInvalidation();
  }, [enabled]);
  return null;
};

const mergeMoonChromeResult = (current, nextValue, localLoginUrl) => {
  const brokerDelayed = Boolean(nextValue.authError || nextValue.bootstrapError);
  const denied = [401, 403].includes(nextValue.authFailure?.status);
  const auth = denied ? null : nextValue.auth || (brokerDelayed ? current.auth : null);
  return {
    ...current,
    ...nextValue,
    auth,
    branding: nextValue.branding || current.branding,
    bootstrap: nextValue.bootstrap || current.bootstrap,
    libraryTypes: nextValue.libraryTypes?.length ? nextValue.libraryTypes : current.libraryTypes,
    loaded: true,
    loginUrl: auth ? "" : nextValue.loginUrl || localLoginUrl
  };
};

/**
 * Wrap every user page in Moon's local Next shell.
 *
 * @param {{children: import("react").ReactNode}} props
 * @returns {import("react").ReactNode}
 */
export const MoonShell = ({children}) => {
  const pathname = usePathname();
  const publicPathname = pathname || "/";
  const isLoginRoute = publicPathname === "/login";
  const [queryType, setQueryType] = useState("");
  const [chrome, setChrome] = useState({
    branding: {siteName: "Library"},
    auth: null,
    loaded: false,
    bootstrap: null,
    libraryTypes: [],
    authError: "",
    bootstrapError: "",
    loginUrl: buildMoonLoginHref(publicPathname),
    installAvailable: false,
    promptInstall: async () => false
  });
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [installPrompt, setInstallPrompt] = useState(null);
  const libraryTypesLoadingRef = useRef(false);
  const sessionDelayed = Boolean(chrome.authError) || Boolean(chrome.bootstrapError);
  const syncQueryTypeFromLocation = useCallback(() => {
    try {
      const nextType = String(new URLSearchParams(window.location.search).get("type") || "").trim();
      setQueryType(nextType ? normalizeBrowseType(nextType) : "");
    } catch {
      setQueryType("");
    }
  }, []);

  const chromeRequestRef = useRef(null);
  const retrySession = useCallback(async () => {
    chromeRequestRef.current?.abort();
    const controller = new AbortController();
    chromeRequestRef.current = controller;
    const signal = controller.signal;
    const currentRoute = `${window.location.pathname}${window.location.search}`;
    const loginUrl = buildMoonLoginHref(currentRoute);
    setChrome(current => ({...current, recovering: true}));
    const nextValue = await loadMoonChromeContext(currentRoute, {signal});
    if (!signal?.aborted) setChrome(current => ({...mergeMoonChromeResult(current, nextValue, loginUrl), recovering: false}));
  }, []);

  useEffect(() => {
    void retrySession();
    return () => chromeRequestRef.current?.abort();
  }, [publicPathname, retrySession]);

  useEffect(() => {
    if (isLoginRoute || !chrome.loaded || chrome.auth || (sessionDelayed && chrome.authFailure?.status !== 401) || chrome.authFailure?.status === 403) {
      return;
    }
    window.location.replace(buildMoonLoginHref(`${window.location.pathname}${window.location.search}`));
  }, [chrome.auth, chrome.authFailure?.status, chrome.loaded, isLoginRoute, sessionDelayed]);

  useEffect(() => {
    syncQueryTypeFromLocation();
    window.addEventListener("popstate", syncQueryTypeFromLocation);
    return () => {
      window.removeEventListener("popstate", syncQueryTypeFromLocation);
    };
  }, [pathname, syncQueryTypeFromLocation]);

  const ensureLibraryTypes = useCallback(() => {
    if (!chrome.auth || chrome.libraryTypes.length || libraryTypesLoadingRef.current) {
      return;
    }
    libraryTypesLoadingRef.current = true;
    void requestJson("/api/moon-v3/user/library?view=card&pageSize=1").then((result) => {
      if (result.ok) {
        setChrome((current) => ({
          ...current,
          libraryTypes: getLibraryTypes(result.payload?.counts?.byType)
        }));
      }
    }).finally(() => {
      libraryTypesLoadingRef.current = false;
    });
  }, [chrome.auth, chrome.libraryTypes.length]);

  useEffect(() => {
    const handleBeforeInstallPrompt = (event) => {
      event.preventDefault();
      setInstallPrompt(event);
    };
    window.addEventListener("beforeinstallprompt", handleBeforeInstallPrompt);
    return () => window.removeEventListener("beforeinstallprompt", handleBeforeInstallPrompt);
  }, []);

  const activeType = useMemo(() => {
    if (queryType) {
      return queryType;
    }
    const pathMatch = String(pathname || "").match(/^\/library\/([^/?#]+)/);
    if (pathMatch?.[1]) {
      try {
        return normalizeBrowseType(decodeURIComponent(pathMatch[1]));
      } catch {
        return normalizeBrowseType(pathMatch[1]);
      }
    }
    return "";
  }, [pathname, queryType]);
  const menuGroups = useMemo(() => buildMenuGroups(pathname, chrome.libraryTypes, activeType), [activeType, chrome.libraryTypes, pathname]);
  const title = chrome.branding?.siteName || "Library";
  const logoUrl = chrome.branding?.logo?.urls?.chrome || "";
  const promptInstall = useMemo(() => async () => {
    if (!installPrompt) {
      return false;
    }
    await installPrompt.prompt();
    setInstallPrompt(null);
    return true;
  }, [installPrompt]);
  const chromeContextValue = useMemo(() => ({
    ...chrome,
    retrySession: () => retrySession(),
    installAvailable: Boolean(installPrompt),
    promptInstall
  }), [chrome, installPrompt, promptInstall, retrySession]);
  const loadingActivity = useGlobalLoadingActivity();
  useEffect(()=>{if(chrome.loaded)document.title=title;},[title,chrome.loaded]);

  return (
    <MoonChromeContext.Provider value={chromeContextValue}>
      <UserLiveSync enabled={Boolean(chrome.auth)} />
      {isLoginRoute ? (
        <div className="moon-login-shell">
          <GlobalLoadingOverlay active={!chrome.loaded || loadingActivity.active} label={loadingActivity.active ? loadingActivity.label : "Checking session."} />
          <main className="moon-login-stage">{children}</main>
        </div>
      ) : !chrome.loaded || !chrome.auth ? (
        chrome.authFailure?.status === 403 ? <AccessPanel/>
          : sessionDelayed && !chrome.recovering ? <section className="moon-panel moon-state-panel"><h2>Session check delayed</h2><p>We could not verify your session. Please try again.</p><button type="button" onClick={() => retrySession()}>Retry</button> <a href="/library">Back to library</a></section>
          : <AuthResolvingSurface label={chrome.loaded && !sessionDelayed ? "Opening login." : "Checking your session…"} />
      ) : (
        <div className="moon-app-shell">
          <GlobalLoadingOverlay active={loadingActivity.active} label={loadingActivity.label} />
          <header className="moon-header">
            <div className="moon-header-top">
              <Link className="moon-brandmark" href="/">
                {logoUrl ? <img src={logoUrl} alt="" /> : null}
                <strong>{title}</strong>
              </Link>
              <Flex gap="16" vertical="center" className="moon-header-actions">
                <div className="moon-nav-desktop">
                  <DesktopNavigation menuGroups={menuGroups} onGroupOpen={(group) => {
                    if (group?.id === "library") {
                      syncQueryTypeFromLocation();
                      ensureLibraryTypes();
                    }
                  }} />
                </div>
                <div className="moon-nav-mobile">
                  <button
                    className="moon-mobile-menu-trigger"
                    type="button"
                    onClick={() => {
                      setMobileMenuOpen((value) => {
                        const nextValue = !value;
                        if (nextValue) {
                          ensureLibraryTypes();
                        }
                        return nextValue;
                      });
                    }}
                  >
                    {mobileMenuOpen ? "Close" : "Menu"}
                  </button>
                  {mobileMenuOpen ? (
                    <div className="moon-mobile-menu-surface">
                      <MobileNavigation
                        menuGroups={menuGroups}
                        onClose={() => setMobileMenuOpen(false)}
                        onGroupOpen={(group) => {
                          if (group?.id === "library") {
                            syncQueryTypeFromLocation();
                            ensureLibraryTypes();
                          }
                        }}
                      />
                    </div>
                  ) : null}
                </div>
                <ProfileMenu user={chrome.auth} loginUrl={chrome.loginUrl} />
              </Flex>
            </div>
          </header>
          <main className="moon-main-stage">{children}</main>
          <SiteFooter siteName={title} />
        </div>
      )}
    </MoonChromeContext.Provider>
  );
};

export default MoonShell;
