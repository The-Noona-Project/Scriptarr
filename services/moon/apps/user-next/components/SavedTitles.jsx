"use client";

import {TitleIcon} from "./title/TitleIcon.jsx";
import {useState} from "react";
import Link from "next/link";
import {requestJson, useMoonJson} from "../lib/api.js";
import {buildTitlePath} from "../lib/titleRoutes.js";
import {Button} from "./UiPrimitives.jsx";

/** A separate reading list: saving never starts reading or subscribes to DMs.
 * @returns {import("react").ReactNode} Bounded saved-title collection.
 */
export const SavedTitles = () => {
  const [cursor, setCursor] = useState("0"), [busy, setBusy] = useState(""), [failure, setFailure] = useState("");
  const {data, error, loading, refreshing, refresh} = useMoonJson(`/api/moon-v3/user/saved-titles?cursor=${cursor}&pageSize=20`, {fallback: {titles: []}});
  const remove = async id => {
    setBusy(id); setFailure("");
    const result = await requestJson(`/api/moon-v3/user/saved-titles/${encodeURIComponent(id)}`, {method: "DELETE"});
    if (!result.ok) setFailure(result.payload?.error || "Could not remove saved title.");
    else {if (cursor !== "0") setCursor("0"); else refresh();}
    setBusy("");
  };
  return <section className="moon-profile-card">
    <h3>Saved for later{data?.total ? ` (${data.total})` : ""}</h3>
    <p className="moon-muted">Your reading list from the website and Discord. Saving keeps reading progress and chapter DMs unchanged.</p>
    {(error || failure) && <p role="alert">{failure || error}</p>}
    {error && <Button variant="secondary" onClick={refresh}>Retry saved titles</Button>}
    {loading ? <p>Loading saved titles…</p> : <div className="moon-list">
      {(data?.titles || []).map(title => <article key={title.titleId} className="moon-list-row moon-profile-preview-row">
        <Link className="moon-profile-inline-link" href={buildTitlePath(title.libraryTypeSlug || title.mediaType || "manga", title.titleId)}>{title.title}</Link>
        <Button variant="secondary" disabled={Boolean(busy) || refreshing || Boolean(error)} onClick={() => remove(title.titleId)}>Remove</Button>
      </article>)}
      {!data?.titles?.length && <p className="moon-muted">Save a title here from its page or use 🔖 on a Discord release card.</p>}
    </div>}
    <div className="moon-title-action-strip">
      {cursor !== "0" && <Button variant="secondary" onClick={() => setCursor("0")}>Back to first page</Button>}
      {data?.pageInfo?.hasMore && <Button variant="secondary" onClick={() => setCursor(data.pageInfo.nextCursor)}>Next saved titles</Button>}
    </div>
  </section>;
};

/** Save a canonical title without changing its follow or read state.
 * @param {{titleId: string, compact?: boolean}} props Canonical title identity.
 * @returns {import("react").ReactNode} Private save/remove control.
 */
export const TitleSaveControl = ({titleId, compact = false}) => {
  const {data, loading, refreshing, error, setData, refresh} = useMoonJson(`/api/moon-v3/user/engagement/${encodeURIComponent(titleId)}`, {fallback: {saved: false}});
  const [busy, setBusy] = useState(false), [failure, setFailure] = useState("");
  const toggle = async () => {
    setBusy(true); setFailure("");
    const result = await requestJson(data?.saved ? `/api/moon-v3/user/saved-titles/${encodeURIComponent(titleId)}` : "/api/moon-v3/user/saved-titles",
      data?.saved ? {method: "DELETE"} : {method: "POST", json: {titleId}});
    if (!result.ok) setFailure(result.payload?.error || "Could not update saved title.");
    else setData(current => ({...current, saved: result.payload.saved}));
    setBusy(false);
  };
  return <div className={compact ? "moon-title-save" : undefined}>
    <Button variant="secondary" size="l" disabled={busy || loading || refreshing || Boolean(error)} aria-pressed={Boolean(data?.saved)} onClick={toggle}>{compact && <TitleIcon name="save" />}{compact ? data?.saved ? "Saved" : "Save" : data?.saved ? "Remove saved title" : "Save for later"}</Button>
    {(failure || error) && <p role="alert">{failure || error}</p>}
    {error && <Button variant="secondary" onClick={refresh}>Retry saved state</Button>}
  </div>;
};
