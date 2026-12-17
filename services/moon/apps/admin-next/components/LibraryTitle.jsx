"use client";
import {useAdminJson} from "../lib/api.js";
import {hasAdminGrant} from "../lib/access.js";
import {ChapterRepairPanel} from "./ChapterRepairPanel.jsx";
import LibraryRepairs from "./LibraryRepairs.jsx";
import {useState} from "react";

export default function LibraryTitle({route, user}) {
  const {data, error, refresh, refreshing} = useAdminJson(
    "/api/moon/v3/admin/library/" + encodeURIComponent(route.params.titleId),
  );
  const [review, setReview] = useState(false);
  const t = data?.title;
  if (!t) return <div className="ops-panel">{error || "Loading title…"}</div>;
  return (
    <div className="ops-stack">
      <div className="ops-panel ops-row">
        {t.coverUrl && <img width={118} alt="" src={t.coverUrl} />}
        <div>
          <a href="/admin/library">← Library</a>
          <h2>{t.title}</h2>
          <p>
            {t.libraryTypeLabel || t.libraryTypeSlug} · {t.author || "Unknown author"}
          </p>
          <p>
            {t.ingestedChapterCount ?? 0} / {t.chapterCount ?? t.chapters?.length ?? 0} chapters ready ·{" "}
            {t.ingestStatus}
          </p>
          <div className="ops-row">
            <button className="admin-button" disabled={refreshing} onClick={refresh}>
              Refresh
            </button>
            <button className="admin-button" onClick={() => setReview(true)}>
              Review repairs
            </button>
            {hasAdminGrant(user, "wanted") && <a href="/admin/wanted/missing-content">Missing content →</a>}
          </div>
        </div>
      </div>
      {review && <LibraryRepairs titles={[t]} user={user} clear={() => setReview(false)} refresh={refresh} />}
      <ChapterRepairPanel
        key={t.id}
        actorId={user.discordUserId}
        title={t}
        canRead={true}
        canRepair={hasAdminGrant(user, "library", "root")}
      />
      {hasAdminGrant(user, "activity") && (
        <section className="ops-panel">
          <h3>Related work</h3>
          {[...data.activeTasks, ...data.recentTasks].map((x) => (
            <p key={x.taskId}>
              {x.titleName || x.title || t.title} · {x.status} · {x.message}
            </p>
          ))}
          {!data.activeTasks.length && !data.recentTasks.length && <p>No recent tasks.</p>}
        </section>
      )}
      {hasAdminGrant(user, "requests") && (
        <section className="ops-panel">
          <h3>Requests</h3>
          {data.requests.map((x) => (
            <p key={x.id}>
              {x.title} · {x.status}
            </p>
          ))}
          <a href="/admin/requests">Review requests →</a>
        </section>
      )}
    </div>
  );
}
