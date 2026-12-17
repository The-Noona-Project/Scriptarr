import {classifyPathname, getLibraryTypes} from "../user-next/lib/navigationRoutes.js";
import {validCataloguePage} from "../user-next/lib/catalogueState.js";

export const mainLinks = [
  ["home", "Home", "/"], ["library", "Library", "/library"],
  ["requests", "Requests", "/myrequests"], ["following", "Following", "/following"]
];

export const shortcuts = [
  ["Recently updated", "/library?sort=recent"], ["Your bookshelf", "/#home-bookshelf"],
  ["Following updates", "/following?tab=updates"], ["Saved for later", "/following?tab=saved"]
];

export function activeSection(path) {
  if (path.startsWith("/admin")) return "admin";
  const section = classifyPathname(path);
  return section === "title" ? "library" : section;
}

export function currentType(path, search) {
  const match = path.match(/^\/(?:library|title)\/([^/]+)/);
  if (path === "/library" || path === "/browse") return new URLSearchParams(search).get("type") || "";
  return match?.[1] || "";
}

export const resultsHref = query => "/library?q=" + encodeURIComponent(query.trim());
export const cardUrl = query => "/api/moon-v3/user/library?view=card&" +
  (query ? "pageSize=5&q=" + encodeURIComponent(query.trim()) : "pageSize=3&sort=recent");

// Each authenticated header owns its own cache. Never share it between accounts or requests.
export function createPreviewLoader(request) {
  let saved, expires = 0, pending;
  return () => {
    if (saved && Date.now() < expires) return Promise.resolve(saved);
    if (!pending) {
      pending = request(cardUrl()).then(({ok, payload}) => {
        if (!ok || !validCataloguePage(payload)) throw Error("Preview unavailable");
        saved = {types: getLibraryTypes(payload.counts.byType), titles: payload.titles.slice(0, 3)};
        expires = Date.now() + 60000;
        return saved;
      }).finally(() => { pending = null; });
    }
    return pending;
  };
}
