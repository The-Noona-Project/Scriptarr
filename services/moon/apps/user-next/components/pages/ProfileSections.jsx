"use client";
import {useState} from "react";
import {requestJson, useMoonJson} from "../../lib/api.js";
import {buildTitlePath} from "../../lib/titleRoutes.js";
import HomeArtCard from "../home/HomeArtCard.jsx";
import CoverImage from "../CoverImage.jsx";

export function Activity({shelf}) {
  const [days, range] = useState(7),
    [page, go] = useState(1);
  const {data, error, loading} = useMoonJson("/api/moon-v3/user/profile/activity?days=" + days + "&page=" + page);
  const max = Math.max(1, ...(data?.series || []).map((x) => x.count));
  return (
    <>
      <div className="pk-line">
        <h2>Reading activity</h2>
        <select
          aria-label="Activity period"
          value={days}
          onChange={(e) => {
            range(+e.target.value);
            go(1);
          }}
        >
          <option value={7}>Last 7 days</option>
          <option value={30}>Last 30 days</option>
          <option value={0}>All time</option>
        </select>
      </div>
      {error ? (
        <p role="alert">{error}</p>
      ) : loading || !data ? (
        <p>Loading history…</p>
      ) : (
        <div className="pk-stats pk-section">
          {[
            ["chapters", "Chapters marked read"],
            ["titles", "Series"],
            ["activeDays", "Active days"],
          ].map(([k, label]) => (
            <div key={k}>
              <b>{data.counts[k]}</b>
              <small>{label}</small>
            </div>
          ))}
          <div>
            <div className="pk-bars">
              {data.series.map((x) => (
                <div
                  key={x.date}
                  title={x.date + " · " + x.count + " chapters"}
                  aria-label={x.date + " · " + x.count + " chapters"}
                  role="img"
                  style={{height: Math.max(1, (x.count / max) * 100) + "%"}}
                />
              ))}
            </div>
            <small>{days || 30} days · UTC</small>
          </div>
        </div>
      )}
      <h2>Continue reading</h2>
      {shelf.length ? (
        <div className="pk-shelf">
          {shelf.map((item) => (
            <HomeArtCard key={item.titleId} item={item} shelfKind="bookshelf" reveal={false} />
          ))}
        </div>
      ) : (
        <p>
          Open a chapter to get started. <a href="/library">Browse library →</a>
        </p>
      )}
      <h2>Reading history</h2>
      {data?.entries?.map((x) => (
        <div className="pk-line pk-history" key={x.mediaId + ":" + x.chapterId}>
          {x.title ? (
            <a href={buildTitlePath(x.libraryTypeSlug, x.mediaId)}>
              <CoverImage coverUrl={x.coverUrl} title={x.title} />
              <span>
                {x.title}
                <small>{x.label || "Chapter marked read"}</small>
              </span>
            </a>
          ) : (
            <span>Title unavailable</span>
          )}
          <small>{new Date(x.readAt).toLocaleString()}</small>
        </div>
      ))}
      {data?.counts?.chapters === 0 && <p>No chapters marked read during this period.</p>}
      {(page > 1 || data?.counts?.chapters > 20) && (
        <div className="pk-line">
          <button disabled={page <= 1} onClick={() => go(page - 1)}>
            Previous
          </button>
          Page {page}
          <button disabled={page * 20 >= data?.counts?.chapters} onClick={() => go(page + 1)}>
            Next
          </button>
        </div>
      )}
    </>
  );
}

export function ReaderDefaults({tags, refresh}) {
  const [typeSlug, setType] = useState("manga"),
    [notice, tell] = useState(""),
    [busy, lock] = useState(false);
  const path = "/api/moon-v3/user/reader/preferences";
  const prefs = useMoonJson(path + "?type=" + typeSlug);
  const save = async (url, json) => {
    lock(true);
    try {
      const r = await requestJson(url, {method: "PUT", json});
      tell(r.ok ? "Saved." : r.payload?.error || "Save failed.");
      if (r.ok) await (url === path ? prefs.refresh() : refresh());
    } finally {
      lock(false);
    }
  };
  return (
    <section className="pk-section">
      <h3>Reader defaults</h3>
      <p>Individual title preferences take priority.</p>
      <label>
        Library{" "}
        <select disabled={busy} value={typeSlug} onChange={(e) => setType(e.target.value)}>
          {["manga", "manhwa", "manhua", "oel"].map((x) => (
            <option key={x}>{x}</option>
          ))}
        </select>
      </label>
      {prefs.error && <p>{prefs.error}</p>}
      {prefs.data && !prefs.loading && (
        <form
          key={typeSlug}
          className="pk-line"
          onSubmit={(e) => {
            e.preventDefault();
            const {layoutMode, readingDirection} = Object.fromEntries(new FormData(e.currentTarget));
            save(path, {...prefs.data, typeSlug, layoutMode, readingDirection});
          }}
        >
          <label>
            Layout{" "}
            <select name="layoutMode" defaultValue={prefs.data.layoutMode}>
              {["webtoon", "single", "double", "manga-double"].map((x) => (
                <option key={x}>{x}</option>
              ))}
            </select>
          </label>
          <label>
            Direction{" "}
            <select name="readingDirection" defaultValue={prefs.data.readingDirection}>
              <option value="ltr">Left to right</option>
              <option value="rtl">Right to left</option>
            </select>
          </label>
          <button disabled={busy}>Save defaults</button>
        </form>
      )}
      <h3>Tag preferences</h3>
      {["likedTags", "dislikedTags"].map((x) => (
        <div key={x}>
          <p>{x === "likedTags" ? "Preferred" : "Disliked"}</p>
          {tags[x]?.map((tag) => (
            <button
              disabled={busy}
              key={tag}
              onClick={() => save("/api/moon-v3/user/tag-preferences", {tag, preference: "clear"})}
            >
              {tag} ×
            </button>
          ))}
        </div>
      ))}
      <form
        className="pk-line"
        onSubmit={(e) => {
          e.preventDefault();
          save("/api/moon-v3/user/tag-preferences", Object.fromEntries(new FormData(e.target)));
        }}
      >
        <input required placeholder="Tag name" aria-label="Tag" name="tag" />
        <select name="preference" aria-label="Preference">
          <option value="like">Prefer</option>
          <option value="dislike">Dislike</option>
        </select>
        <button disabled={busy}>Save</button>
      </form>
      <p role="status">{notice}</p>
    </section>
  );
}

export function Notifications() {
  const path = "/api/moon-v3/user/following";
  const [busy, lock] = useState(false),
    [notice, tell] = useState("");
  const {data, refresh, error} = useMoonJson(path + "/dashboard?tab=following");
  async function toggle(route, enabled) {
    lock(true);
    try {
      const r = await requestJson(path + route, {
        method: enabled == null ? "POST" : "PATCH",
        json: {enabled, requestId: crypto.randomUUID()},
      });
      tell(r.ok ? "Updated." : r.payload?.error || "Could not update.");
      if (r.ok) await refresh();
    } finally {
      lock(false);
    }
  }
  if (!data) return <p>{error || "Checking delivery…"}</p>;
  return (
    <section className="pk-section">
      <h2>Discord notifications</h2>
      <label>
        <input
          type="checkbox"
          disabled={busy}
          checked={data.defaultDmEnabled !== false}
          onChange={(e) => toggle("/preferences", e.target.checked)}
        />{" "}
        Chapter DMs for future follows
      </label>
      <p role="status">{notice}</p>
      {data.entries?.map((x) => (
        <div className="pk-line pk-history" key={x.titleId}>
          <span>
            {x.title.title}
            <small>
              {x.dmStatus === "blocked"
                ? "Allow server DMs in Discord, then retry."
                : x.dmStatus === "ambiguous"
                  ? "Delivery unconfirmed"
                  : x.dmStatus}
            </small>
          </span>
          <label>
            <input
              disabled={busy || x.title.unavailable}
              type="checkbox"
              checked={x.dmEnabled}
              onChange={(e) => toggle("/" + encodeURIComponent(x.titleId) + "/preferences", e.target.checked)}
            />{" "}
            Chapter DMs
          </label>
        </div>
      ))}
      {data.entries?.some((x) => x.dmStatus === "blocked") && (
        <button disabled={busy} onClick={() => toggle("/retry-dms")}>
          Retry blocked DMs
        </button>
      )}
      <p>
        <a href="/following?tab=following">Manage all followed titles →</a>
      </p>
    </section>
  );
}
