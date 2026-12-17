"use client";

import {useCallback, useEffect, useMemo, useRef, useState} from "react";
import dynamic from "next/dynamic";
import {buildLibraryPath, canAccessAdmin} from "../user-next/lib/navigationRoutes.js";
import {initialsFromName} from "../user-next/lib/profile.js";
import ProfileMenu from "../user-next/components/ProfileMenu.jsx";
import {activeSection, createPreviewLoader, currentType, mainLinks, shortcuts} from "./headerModel.js";
import {HeaderSearch} from "./HeaderSearch.jsx";

const Recent = dynamic(() => import("./HeaderResults.jsx").then(module => module.Recent));
const arrow = <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>;

function LibraryLinks({preview, type, retry}) {
  return <>
    <div><h2>Browse libraries</h2>
      {!preview ? <p role="status">Loading libraries…</p> : preview.error ?
        <button onClick={retry}>Retry library preview</button> :
        preview.types.map(item => <a key={item.slug} href={buildLibraryPath(item.slug)}
          aria-current={item.slug === type ? "page" : undefined}>{item.label}<span>{item.count.toLocaleString()}</span></a>)}
      <a href="/library" className="pk-all">Browse all titles →</a>
    </div>
    <div><h2>Quick access</h2>{shortcuts.map(([label, href]) => <a key={href} href={href}>{label}</a>)}</div>
  </>;
}

function Drawer({close, links, library, groups, path, name}) {
  const dialog = useRef(null);
  useEffect(() => {
    const el = dialog.current;
    el.showModal();
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = previous; el.close(); };
  }, []);
  return <dialog className="pk-drawer" ref={dialog} aria-label="Site menu" onCancel={close}
    onClick={e => {if (e.target === dialog.current || e.target.closest("a")) close();}}>
    <div><div className="pk-drawer-head"><strong>{name}</strong><button aria-label="Close menu" onClick={close}>×</button></div>
      <nav aria-label="Mobile navigation">
        {links.map(([id,label,href]) => id === "library" ?
          <details key={id} open><summary>Library</summary>{library}</details> :
          <a key={id} aria-current={activeSection(path) === id ? "page" : undefined} href={href}>{label}</a>)}
        {groups.length > 0 && <details><summary>Admin tools</summary>
          {groups.map(group => <div key={group.label}><h2>{group.label}</h2>
            {group.routes.map(route => <a href={route.path} key={route.id} aria-current={path === route.path ? "page" : undefined}>{route.navLabel}</a>)}
          </div>)}
        </details>}
      </nav>
    </div>
  </dialog>;
}

// Keep transient data isolated even when an auth refresh replaces the user in place.
export default function SiteHeader(props) {
  return <AuthenticatedHeader key={props.user.discordUserId || props.user.username} {...props}/>;
}

function AuthenticatedHeader({user, branding, path, request, logout, install, groups = [], Link = "a"}) {
  const [panel, setPanel] = useState("");
  const [preview, setPreview] = useState(null);
  const [type, setType] = useState("");
  const header = useRef(null), field = useRef(null), delay = useRef(null);
  const load = useMemo(() => createPreviewLoader(request), [request]);
  const name = branding?.siteName || "Library", logo = branding?.logo?.urls?.chrome;
  const links = canAccessAdmin(user) ? [...mainLinks, ["admin", "Admin", "/admin"]] : mainLinks;
  const active = activeSection(path);
  const open = useCallback(next => { clearTimeout(delay.current); setPanel(next); }, []);
  const close = useCallback(() => open(""), [open]);
  const showSearch = useCallback(() => open("search"), [open]);
  const dismiss = useCallback(() => {
    close();
    if (panel === "search") {
      field.current?.blur();
      header.current.querySelector(".pk-find")?.focus();
    } else header.current.querySelector('[aria-expanded="true"]')?.focus();
  }, [panel, close]);
  const refresh = useCallback(() => {
    setPreview(null);
    load().then(setPreview, () => setPreview({error:true}));
  }, [load]);

  useEffect(() => {
    if (panel === "library" || panel === "drawer") {
      setType(currentType(path, window.location.search));
      refresh();
    }
    if (panel === "search") field.current?.focus();
  }, [panel, path, refresh]);
  useEffect(() => {
    close();
    const shortcut = event => {
      if (event.key === "Escape") { if (!event.defaultPrevented) close(); return; }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k" && !document.querySelector("dialog[open]")) {
        event.preventDefault(); showSearch(); field.current?.focus();
      }
    };
    const outside = event => {
      const root = header.current;
      if (!root?.contains(event.target)) return close();
      const panelRoot = root.querySelector(".pk-mega")?.parentElement ||
        root.querySelector(".pk-profile")?.parentElement || root.querySelector('.pk-search[data-open="true"]');
      if (panelRoot && !panelRoot.contains(event.target) && !event.target.closest(".pk-library,.pk-account,.pk-search,.pk-hamburger")) close();
    };
    const mobile = window.matchMedia("(max-width: 1023px)");
    mobile.addEventListener("change", close);
    document.addEventListener("keydown", shortcut);
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    window.addEventListener("popstate", close);
    return () => {
      clearTimeout(delay.current);
      mobile.removeEventListener("change", close);
      document.removeEventListener("keydown", shortcut);
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      window.removeEventListener("popstate", close);
    };
  }, [path, close, showSearch]);

  const library = <LibraryLinks preview={preview} type={type} retry={refresh}/>;
  const expanded = panel === "library";
  const hover = useRef(false);
  return <header className="pk-header" ref={header}
    onKeyDown={e => { if (e.key === "Escape" && panel && panel !== "drawer") {e.preventDefault(); dismiss();} }}
    onClick={e => {if (e.target.closest("a")) close();}}>
    <div className="pk-bar">
      <Link className="pk-brand" href="/">{logo && <img alt="" src={logo}/>}<strong>{name}</strong></Link>
      <nav className="pk-nav" aria-label="Primary navigation">
        {links.map(([id,label,href]) => {
          const NavLink = id === "library" && active === "library" ? "a" : Link;
          const item = <NavLink href={href} className="pk-link" aria-current={active === id ? "page" : undefined}
            {...(NavLink !== "a" ? {prefetch:false} : {})}>{label}</NavLink>;
          return id !== "library" ? <div key={id}>{item}</div> :
            <div key={id} className="pk-library"
              onPointerEnter={event => {
                clearTimeout(delay.current);
                if (event.pointerType === "mouse" && !panel) delay.current = setTimeout(() => {hover.current = true; open("library");}, 200);
              }}
              onPointerLeave={() => {
                clearTimeout(delay.current);
                if (expanded && !header.current.querySelector(".pk-library:focus-within")) delay.current = setTimeout(close, 280);
              }}>
              {item}<button className="pk-chevron" aria-label="Library menu" aria-expanded={expanded}
                onClick={() => {open(expanded && !hover.current ? "" : "library"); hover.current = false;}}>{arrow}</button>
              {expanded && <div className="pk-panel pk-mega">{library}
                <div><h2>Recently updated</h2>
                  {preview?.titles?.length ? <Recent titles={preview.titles}/> : <p>{!preview ? "Loading…" : preview.error ? "Preview unavailable" : "No titles yet"}</p>}
                </div>
              </div>}
            </div>;
        })}
      </nav>
      <HeaderSearch open={panel === "search"} show={showSearch} close={dismiss} field={field} request={request}/>
      <div className="pk-account">
        <button className="pk-avatar" aria-current={active === "profile" ? "page" : undefined} aria-label="Account menu" aria-expanded={panel === "account"}
          onClick={() => open(panel === "account" ? "" : "account")}>
          {user.avatarUrl ? <img alt="" src={user.avatarUrl}/> : <span>{initialsFromName(user.username)}</span>}{arrow}
        </button>
        {panel === "account" && <ProfileMenu user={user} logout={logout} install={install}/>}
      </div>
      <button className="pk-hamburger" aria-label="Open menu" aria-expanded={panel === "drawer"} onClick={() => open("drawer")}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 5h18M3 12h18M3 19h18"/></svg>
      </button>
      {panel === "drawer" && <Drawer close={close} links={links} library={library} groups={groups} path={path} name={name}/>}
    </div>
  </header>;
}
