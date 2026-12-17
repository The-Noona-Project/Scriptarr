"use client";

import {useEffect, useState, useCallback} from "react";

export function useInstallPrompt() {
  const [event, setEvent] = useState(null);
  useEffect(() => {
    const capture = e => { e.preventDefault(); setEvent(e); };
    window.addEventListener("beforeinstallprompt", capture);
    return () => window.removeEventListener("beforeinstallprompt", capture);
  }, []);
  const promptInstall = useCallback(async () => {
    if (!event) return false;
    setEvent(null);
    await event.prompt();
    return true;
  }, [event]);
  return {installAvailable: Boolean(event), promptInstall};
}
