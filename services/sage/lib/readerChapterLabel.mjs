/** @file Reader-only chapter names; durable source labels and reading history stay intact. */
const text = value => String(value ?? "").trim();
const historySuffix = /\s+Last Read\s+\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\s*$/i;
const numberedLabel = /^(?:chapter|ch\.?|episode|ep\.?)\s*#?\s*(\d+(?:\.\d+)?)(?=\s|[:—–.-]|$)\s*(?:[:—–-]\s*)?(.*)$/i;

/** Format a chapter number and genuine source subtitle without import bookkeeping.
 * @param {{label?: string, chapterNumber?: string | number}} chapter Saved source chapter.
 * @returns {string} Human-readable chapter name.
 */
export const readerChapterLabel = ({label, chapterNumber} = {}) => {
  const clean = text(label).replace(historySuffix, "").trim();
  const match = clean.match(numberedLabel);
  const number = text(chapterNumber) || match?.[1] || "";
  // Named specials/volumes carry their own ordering and must not become invented chapters.
  if (/\b(?:prologue|epilogue|extra|special|side story|volume|vol\.)\b/i.test(clean)) return clean;
  if (!/^\d+(?:\.\d+)?$/.test(number)) return clean || "Chapter";
  if (match && Number(match[1]) !== Number(number)) return clean;
  const subtitle = match ? text(match[2]) : /^(?:chapter|episode|ch\.?|ep\.?)$/i.test(clean) || clean === number ? "" : clean;
  return `Chapter ${number}${subtitle ? ` — ${subtitle}` : ""}`;
};

/** Remove recognizable provider link appendices and present synopsis prose as plain text.
 * @param {string} value Source synopsis, already projected through reader privacy.
 * @returns {string} Source wording without link-directory markup.
 */
export const readerSynopsis = value => text(value)
  .replace(/(?:\s*-{3,}\s*|\n\s*)(?:\*\*|__|#{1,6}\s*)?(?:links|external links|official links)(?:\*\*|__)?\s*:(?:\*\*|__)?[\s\S]*$/i, "")
  .replace(/<[^>]*>/g, "")
  .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
  .replace(/\*\*|__/g, "")
  .trim();
