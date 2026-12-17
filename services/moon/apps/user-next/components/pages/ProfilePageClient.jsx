"use client";

/**
 * @file Tabbed profile hub for Moon's Next user shell.
 */

import {useEffect, useState} from "react";
import dynamic from "next/dynamic";
import {useMoonChrome} from "../MoonChromeContext.jsx";
import {AuthRequiredView, ErrorView, LoadingView} from "../StateView.jsx";
import {useMoonJson} from "../../lib/api.js";
import {canAccessAdmin} from "../../lib/navigationRoutes.js";

import {buildAvatarProps} from "../../lib/profile.js";
import Link from "next/link";
import {Avatar, Button, Flex} from "../UiPrimitives.jsx";
import {Activity, Notifications, ReaderDefaults} from "./ProfileSections.jsx";
import CoverImage from "../CoverImage.jsx";
import "../../app/profile.css";
const PersonalKeys = dynamic(() => import("./PersonalKeys.jsx"), {ssr: false});


const PROFILE_TABS = Object.freeze([
  {id: "overview", label: "Activity"},
  {id: "preferences", label: "Preferences"},
  {id: "notifications", label: "Notifications"},
  {id: "api", label: "API Keys"},
]);

const emptyProfile = Object.freeze({
  user: null,
  stats: {
    bookshelfCount: 0,
    inProgressCount: 0,
    completedCount: 0,
    followingCount: 0,
    requestCounts: {total: 0, active: 0, completed: 0, closed: 0},
    likedTagCount: 0,
    dislikedTagCount: 0,
  },
  overview: {
    bookshelfPreview: [],
    requestPreview: [],
    followingPreview: [],
  },
  statsPanels: {
    inProgressTitles: [],
    completedTitles: [],
    followingTitles: [],
    recentActivity: [],
  },
  adminCapable: false,
  tagPreferences: {likedTags: [], dislikedTags: []},
});

export const ProfilePageClient = ({initialTab}) => {
  const {
    auth,
    authError,
    branding,
    installAvailable,
    loaded: chromeLoaded = false,
    loginUrl,
    promptInstall,
  } = useMoonChrome();
  const siteName = branding?.siteName || "Scriptarr";
  const activeTab = initialTab;
  const [showCovers, setShowCovers] = useState(true);
  useEffect(() => {
    try { setShowCovers(localStorage.getItem("profile.hideArtwork") !== "yes"); } catch {}
  }, []);
  const [installPending, setInstallPending] = useState(false);
  const {loading, error, status, data, refresh} = useMoonJson(auth ? "/api/moon-v3/user/profile" : null, {
    enabled: Boolean(auth),
    fallback: emptyProfile,
    deps: [auth?.discordUserId || ""],
    persistentCache: {userKey: auth?.discordUserId, scope: "profile"},
  });
  if (!chromeLoaded) {
    return <LoadingView label={`${siteName} is checking your Discord session.`} />;
  }

  if (authError) {
    return <ErrorView detail={authError} />;
  }

  if (!auth) {
    return <AuthRequiredView loginUrl={loginUrl} />;
  }

  if (loading) {
    return <LoadingView label={`${siteName} is loading your profile, reading stats, and quick access routes.`} />;
  }

  if (error) {
    return <ErrorView detail={status ? error : `${siteName} could not load your profile right now.`} />;
  }

  const profile = data || emptyProfile;
  const effectiveUser = profile.user || auth;
  const adminCapable = profile.adminCapable || canAccessAdmin(auth);
  const stats = profile.stats || emptyProfile.stats;
  const overview = profile.overview || emptyProfile.overview;
  const panels = profile.statsPanels || emptyProfile.statsPanels;
  const tagPreferences = profile.tagPreferences || emptyProfile.tagPreferences;
  const tab = PROFILE_TABS.find((entry) => entry.id === activeTab)?.id || "overview";

  const preferencesContent = (
    <div className="pk-split">
      <ReaderDefaults tags={tagPreferences} refresh={refresh} />
      <section className="moon-profile-card">
        <h3>Profile appearance</h3>
        <label className="pk-line">
          <input type="checkbox" checked={showCovers} onChange={event => {
            const show = event.target.checked;
            setShowCovers(show);
            try { localStorage.setItem("profile.hideArtwork", show ? "no" : "yes"); } catch {}
          }} />
          Show recently read covers in my banner on this browser
        </label>
      </section>
      {installAvailable ? (
        <section className="moon-profile-card">
          <h3>Install app</h3>
          <p className="moon-muted">
            Install {siteName} as a desktop-style app so the reader feels closer to a dedicated library client.
          </p>
          <Button
            variant="secondary"
            size="m"
            disabled={installPending}
            onClick={async () => {
              setInstallPending(true);
              try {
                await promptInstall();
              } finally {
                setInstallPending(false);
              }
            }}
          >
            {installPending ? "Opening installer..." : "Install app"}
          </Button>
        </section>
      ) : null}
      <section className="moon-profile-card">
        <h3>Reading routes</h3>
        <p className="moon-muted">
          Jump back into the parts of {siteName} you use most often without digging through the header.
        </p>
        <Flex gap="10" wrap>
          <Link className="moon-profile-inline-link" href="/library">
            Library
          </Link>
          <Link className="moon-profile-inline-link" href="/myrequests">
            Requests
          </Link>
          <Link className="moon-profile-inline-link" href="/following">
            Following
          </Link>
        </Flex>
      </section>
      {adminCapable ? (
        <section className="moon-profile-card">
          <h3>Admin tools</h3>
          <p className="moon-muted">
            Open the admin panel for moderation, queue operations, source repair, and system settings.
          </p>
          <Button href="/admin" variant="secondary" size="m">
            Open admin
          </Button>
        </section>
      ) : null}
    </div>
  );

  const shelf = overview.bookshelfPreview || [];
  const covers = [
    ...new Map(
      [...shelf, ...(panels.completedTitles || [])]
        .filter((t) => t.coverUrl)
        .sort((a, b) => Date.parse(b.lastActivityAt) - Date.parse(a.lastActivityAt))
        .map((t) => [t.titleId, t]),
    ).values(),
  ].slice(0, 5);
  return (
    <div className="pk-profile">
      <header className="pk-identity">
        <Avatar size="xl" {...buildAvatarProps(effectiveUser)} />
        <div>
          <h1>{effectiveUser.username}</h1>
          <small>
            {stats.completedCount} completed · <a href="/following">{stats.followingCount} following</a>
          </small>
        </div>
        <div className="pk-strip" aria-hidden="true">
          {showCovers && covers.map((x) => (
            <span key={x.titleId}>
              <CoverImage title={x.title} coverUrl={x.coverUrl} />
            </span>
          ))}
        </div>
      </header>
      <nav aria-label="Profile sections">
        {PROFILE_TABS.map((t) => (
          <a key={t.id} href={"/profile?tab=" + t.id} aria-current={t.id === tab ? "page" : undefined}>
            {t.label}
          </a>
        ))}
      </nav>
      {tab === "api" ? (
        <PersonalKeys key={auth.discordUserId} />
      ) : tab === "preferences" ? (
        preferencesContent
      ) : tab === "notifications" ? (
        <Notifications key={auth.discordUserId} />
      ) : (
        <Activity key={auth.discordUserId} shelf={shelf} />
      )}
    </div>
  );
};
export default ProfilePageClient;
