"use client";

/**
 * @file Shared app shell for Moon's Next-based user experience.
 */

import AccessPanel, {ReaderReminder} from "./AccessPanel.jsx";
import {useCallback, useEffect, useMemo, useRef, useState} from "react";
import Link from "./AppLink.jsx";
import {usePathname} from "next/navigation";
import {buildMoonLoginHref, loadMoonChromeContext, requestJson, logoutMoonSession} from "../lib/api.js";
import {useInstallPrompt} from "../../shared/useInstallPrompt.js";
import SiteHeader from "../../shared/SiteHeader.jsx";
import {useGlobalLoadingActivity} from "../lib/loadingActivity.js";
import {startUserLiveInvalidation} from "../lib/live.js";
import GlobalLoadingOverlay from "./GlobalLoadingOverlay.jsx";
import MoonChromeContext from "./MoonChromeContext.jsx";
import SiteFooter from "./SiteFooter.jsx";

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
  const {installAvailable, promptInstall} = useInstallPrompt();
  const sessionDelayed = Boolean(chrome.authError) || Boolean(chrome.bootstrapError);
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

  const title = chrome.branding?.siteName || "Library";
  const chromeContextValue = useMemo(() => ({
    ...chrome,
    retrySession: () => retrySession(),
    installAvailable,
    promptInstall
  }), [chrome, installAvailable, promptInstall, retrySession]);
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
        chrome.authFailure?.status === 403 ? <AccessPanel siteName={title} recover={publicPathname!=="/appeal"}/>
          : sessionDelayed && !chrome.recovering ? <section className="moon-panel moon-state-panel"><h2>Session check delayed</h2><p>We could not verify your session. Please try again.</p><button type="button" onClick={() => retrySession()}>Retry</button> <a href="/library">Back to library</a></section>
          : <AuthResolvingSurface label={chrome.loaded && !sessionDelayed ? "Opening login." : "Checking your session…"} />
      ) : (
        <div className="moon-app-shell">
          <GlobalLoadingOverlay active={loadingActivity.active} label={loadingActivity.label} />
          {publicPathname !== "/appeal" && <SiteHeader path={publicPathname} branding={chrome.branding}
            user={chrome.auth} request={requestJson} logout={logoutMoonSession}
            install={installAvailable ? promptInstall : null} Link={Link}/>}
          <main className="moon-main-stage"><ReaderReminder grace={chrome.auth?.readerGrace}/>{children}</main>
          <SiteFooter siteName={title} />
        </div>
      )}
    </MoonChromeContext.Provider>
  );
};

export default MoonShell;
