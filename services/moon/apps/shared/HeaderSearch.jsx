"use client";

import {useEffect, useState} from "react";
import dynamic from "next/dynamic";
import {validCataloguePage} from "../user-next/lib/catalogueState.js";
import {buildTitlePathForTitle} from "../user-next/lib/titleRoutes.js";
import {cardUrl, resultsHref} from "./headerModel.js";

const Suggestions = dynamic(() => import("./HeaderResults.jsx").then(module => module.Suggestions));

export function HeaderSearch({open, show, close, field, request}) {
  const [value, setValue] = useState("");
  const [result, setResult] = useState(null);
  const [selected, select] = useState(-1);
  const query = value.trim();
  const matches = result?.query === query ? result.titles : [];
  const choose = title => window.location.assign(buildTitlePathForTitle(title));

  useEffect(() => {
    if (!open) { setValue(""); setResult(null); select(-1); return; }
    if (query.length < 2) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      const {ok, payload} = await request(cardUrl(query), {signal: controller.signal});
      if (controller.signal.aborted) return;
      const valid = ok && validCataloguePage(payload);
      setResult({query, titles: valid ? payload.titles.slice(0, 5) : [], error: !valid});
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [open, query, request]);

  const icon = <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="7"/><path d="m16 16 5 5"/></svg>;
  return <div className="pk-search" data-open={open}>
    <button className="pk-find" onClick={show} aria-label="Open library search" aria-expanded={open}>{icon}</button>
    <form role="search" aria-label="Entire library" action="/library" onSubmit={event => {
      if (matches[selected]) { event.preventDefault(); choose(matches[selected]); }
      else if (!query) event.preventDefault();
    }}>
      <div className="pk-field">{icon}
        <input ref={field} type="text" name="q" maxLength={200} role="combobox" autoComplete="off"
          aria-label="Search entire library" aria-autocomplete="list" aria-expanded={open && !!matches.length}
          aria-controls={matches.length ? "pk-matches" : undefined}
          aria-activedescendant={matches[selected] ? "pk-result-" + selected : undefined}
          placeholder="Search library" value={value} onFocus={show} onClick={show}
          onChange={event => {show(); setValue(event.target.value); select(-1); if (query !== event.target.value.trim()) setResult(null);}}
          onKeyDown={event => {
            if (!matches.length || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
            event.preventDefault();
            const index = event.key === "ArrowDown" ? (selected + 1) % matches.length : selected <= 0 ? matches.length - 1 : selected - 1;
            select(index);
            document.getElementById("pk-result-" + index)?.scrollIntoView({block:"nearest"});
          }}/>
        {!open ? <kbd>Ctrl K</kbd> : <button type="button" aria-label={value ? "Clear search" : "Close search"}
          onClick={() => { if (!value) return close(); setValue(""); setResult(null); select(-1); field.current.focus(); }}>×</button>}
      </div>
      {open && query.length >= 2 && <div className="pk-panel pk-options">
        {matches.length ? <Suggestions titles={matches} selected={selected} choose={choose}/> :
          <p role="status">{result?.query !== query ? "Searching…" : result.error ? "Suggestions unavailable" : "No matching titles"}</p>}
        <a className="pk-all" href={resultsHref(query)}>View all results for “{query}” →</a>
      </div>}
    </form>
  </div>;
}
