/** @file Content-free reader/auth response timing for conversion pressure safeguards. */

/** Mark an actual upstream deadline, including streams that already sent headers. */
export const markConversionReaderDeadline = res => { res.conversionReaderDeadline = true; };

/** Create a bounded passive monitor; it never opens pages or writes reading activity. */
export const createConversionReaderMetrics = ({now = Date.now} = {}) => {
  const samples = [];
  return {
    middleware(req, res, next) {
      if (req.method === "GET" && /^\/api\/(?:moon-v3\/user\/(?:bootstrap|home|titles?|reader)(?:\/|$)|auth\/(?:session|status)(?:\/|$))/.test(req.path)) {
        const started = now();
        let recorded = false;
        const record = closed => {
          if (recorded || closed && !res.conversionReaderDeadline) return;
          recorded = true;
          if (!req.user && res.statusCode < 500) return;
          samples.push({at: now(), duration: Math.max(0, now() - started), timeout: Boolean(res.conversionReaderDeadline) || res.statusCode === 504 || res.statusCode === 503});
          while (samples.length > 1000 || samples.length && samples[0].at < now() - 300000) samples.shift();
        };
        res.once("finish", () => record(false));
        res.once("close", () => record(true));
      }
      next();
    },
    read() {
      const recent = samples.filter(s => s.at >= now() - 300000), durations = recent.map(s => s.duration).sort((a, b) => a - b);
      return {sampleCount: recent.length, ...(recent.length ? {readerP95Ms: durations[Math.max(0, Math.ceil(durations.length * .95) - 1)], readerTimeouts: recent.filter(s => s.timeout).length} : {})};
    }
  };
};
