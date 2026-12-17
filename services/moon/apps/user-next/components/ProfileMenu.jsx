"use client";

import {useState} from "react";
import {buildProfilePath} from "../lib/navigationRoutes.js";

export default function ProfileMenu({user, logout, install}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const profile = buildProfilePath();
  return <div className="pk-panel pk-profile">
    <div><strong>{user.username || "Reader"}</strong><small>{user.isOwner ? "Owner" : user.role || "Reader"}</small></div>
    <a href={profile}>My profile</a>
    <a href={profile + "?tab=stats"}>Reading statistics</a>
    <a href={profile + "?tab=preferences"}>Preferences</a>
    <a href="/following?tab=saved">Saved for later</a>
    {install && <button onClick={install}>Install app</button>}
    <button className="pk-signout" disabled={busy} onClick={async () => {
      setBusy(true);
      const result = await logout();
      if (result.ok || result.status === 401) window.location.assign("/");
      else {setError(true); setBusy(false);}
    }}>{busy ? "Signing out…" : "Sign out"}</button>
    {error && <p role="alert">Could not sign out. Please retry.</p>}
  </div>;
}
