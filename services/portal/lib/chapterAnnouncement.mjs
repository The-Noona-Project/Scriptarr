/** @file Exact readable chapter counts and compact, gap-preserving Discord ranges. */
const text = value => typeof value === "string" ? value.trim() : "";
const escape = value => text(value).replace(/([\\*_`~|\[\]])/g, "\\$1").replace(/@/g, "＠");
const safeUrl = value => {
  try {const url = new URL(value); return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url.href.replace(/\(/g, "%28").replace(/\)/g, "%29") : "";}
  catch {return "";}
};

/** Describe exactly the immutable event's chapters, never the current full catalogue.
 * @param {object[]} chapters Reader-ready event chapters.
 * @param {number} [limit] Discord field/description budget.
 * @returns {{count: number, text: string, firstReaderUrl: string}} Bounded linked chapter ranges.
 */
export const chapterAnnouncement = (chapters = [], limit = 1024) => {
  const seen = new Set();
  const rows = chapters.filter(c => {
    if (!c?.id || seen.has(c.id)) return false;
    seen.add(c.id); return true;
  }).slice().sort((a, b) => String(a.chapterNumber || a.label || a.id).localeCompare(String(b.chapterNumber || b.label || b.id), "en", {numeric: true}));
  const numbers = new Map();
  for (const row of rows) numbers.set(text(row.chapterNumber), (numbers.get(text(row.chapterNumber)) || 0) + 1);
  const integer = row => /^(?:0|[1-9]\d*)$/.test(text(row.chapterNumber)) && Number.isSafeInteger(Number(row.chapterNumber))
    && numbers.get(row.chapterNumber) === 1
    && (!text(row.label) || text(row.label) === `Chapter ${row.chapterNumber}`);
  const groups = [];
  for (let i = 0; i < rows.length; i++) {
    const first = rows[i]; let last = first, size = 1;
    if (integer(first)) while (i + 1 < rows.length && integer(rows[i + 1]) && Number(rows[i + 1].chapterNumber) === Number(last.chapterNumber) + 1) {
      last = rows[++i]; size++;
    }
    const label = size > 1 ? `${first.chapterNumber}–${last.chapterNumber}` : text(first.label) && text(first.label) !== `Chapter ${first.chapterNumber}`
      ? text(first.label) : text(first.chapterNumber) || text(first.label) || "Chapter";
    const escaped = escape(label.length > 120 ? label.slice(0, 119) + "…" : label), url = safeUrl(first.readerUrl);
    groups.push({text: url ? `[${escaped}](${url})` : escaped, size});
  }
  const visible = []; let shown = 0;
  for (const group of groups) {
    const suffix = rows.length > shown + group.size ? ` · +${rows.length - shown - group.size} more — see the title page.` : "";
    if ([...visible, group.text].join(", ").length + suffix.length > limit) break;
    visible.push(group.text); shown += group.size;
  }
  const suffix = rows.length > shown ? `+${rows.length - shown} more — see the title page.` : "";
  return {count: rows.length, text: visible.join(", ") + (suffix ? (visible.length ? " · " : "") + suffix : ""), firstReaderUrl: safeUrl(rows[0]?.readerUrl)};
};
