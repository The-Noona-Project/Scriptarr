const ordinals = ["first", "second", "third", "fourth"];
const small = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(" ");
const tens = "twenty thirty forty fifty sixty seventy eighty ninety".split(" ");
const wordNumber = new RegExp(
  "^(?:" + tens.join("|") + ")(?:[ -](?:" + small.slice(1, 10).join("|") + "))?\\b|^(?:" + small.join("|") + ")\\b", "i",
);

// Only rewrite words after a chapter marker. Titles like One Piece must stay intact.
function normalizeChapter(text) {
  return text.replace(/^(?:the )?(first|second|third|fourth) chapter\b/i, (_, ordinal) =>
    "chapter " + (ordinals.indexOf(ordinal.toLowerCase()) + 1),
  ).replace(/\b(chapter|ch\.?)\s+#?([a-z]+(?:[ -][a-z]+)?)/gi, (_, marker, words) =>
    marker + " " + words.replace(wordNumber, (spelling) => {
      const [first, last] = spelling.toLowerCase().split(/[ -]/);
      return String(small.includes(first) ? small.indexOf(first) : (tens.indexOf(first) + 2) * 10 + (last ? small.indexOf(last) : 0));
    }),
  );
}

/** A Discord link is a catalogue reference only. Never fetch a pasted URL. */
export function readingLink(link, publicBaseUrl) {
  try {
    const url = new URL(link);
    if (url.origin !== new URL(publicBaseUrl).origin || url.username || url.password) return null;
    const match = url.pathname.match(/^\/title\/([a-z0-9-]+)\/([a-z0-9_-]{1,150})\/?$/i);
    return match ? {type: match[1], id: match[2]} : null;
  } catch {
    return null;
  }
}

/** Interpret a direct request for Noona to read, without treating a reader's own plans as a command. */
export function readingPrompt(message) {
  const clean = message.trim().replace(/^(?:hey[,! ]+)?(?:noona[,! ]+)?(?:please\s+)?/i, "")
    .replace(/^(?:(?:can|could|will|would) you(?: please)?|(?:i (?:think|feel like) )?you (?:should|ought to)|i(?:'d|’d| would) like you to|i want you to|why don['’]t you)\s+(?=(?:please )?read\b)/i, "")
    .replace(/^please\s+/i, "");
  if (/^(?:how (?:do i (?:ask|get|tell) you to|can i get you to) read\b.*|read(?: (?:a book|a title|something))?)[?!.]*$/i.test(clean))
    return {tool: "read", guide: true};
  if (!/^read\s+/i.test(clean)) return null;
  const links = [];
  const completion = /(?:,\s*|\s+)(?:and\s+)?(?:please\s+)?(?:let me know|tell me|notify me|ping me|dm me)\s+(?:once|when)\s+(?:(?:you(?:['’]re| are)|it(?:['’]s| is))\s+(?:done|finished)|you(?:['’]ve| have)?\s+finish(?:ed)?)(?:\s+reading)?(?:\s+it)?[.!?]*$/i;
  const notify = completion.test(clean);
  const text = clean.replace(completion, "").replace(/^read\s+/i, "")
    .replace(/\(\s*<?(https?:\/\/[^\s()<>]+)>?\s*\)/gi, " $1 ")
    .replace(/\[([^\]]+)\]\s+(https?:\/\/\S+)/gi, "$1 $2")
    .replace(/<?(https?:\/\/[^\s<>]+)>?/gi, (_, url) => {
      links.push(url);
      return " ";
    }).replace(/\s+/g, " ").trim().replace(/[?]+$/, "").replace(/\s+(?:for me|please)[.!]*$/i, "").trim();
  if (links.length > 1) return {tool: "read", clarify: true};
  const intent = links.length ? {tool: "read", link: links[0]} : {tool: "read"};
  if (notify) intent.notify = true;
  const rest = normalizeChapter(text).replace(/\b(chapter|ch\.?)\s*#(?=\d)/gi, "$1 ");
  const numberOnly = rest.match(/^ch(?:apter)?\.?\s*#?(\d+(?:\.\d+)?)(?: (?:of|from))?[.!]?$/i);
  if (numberOnly) return {...intent, chapter: numberOnly[1]};
  const prefix = rest.match(/^ch(?:apter)?\.?\s*(\d+(?:\.\d+)?)\s+(?:of |from )?(.+)$/i);
  const suffix = rest.match(/^(.+?)\s+ch(?:apter)?\.?\s*(\d+(?:\.\d+)?)[.!]?$/i);
  if (prefix || suffix) return {...intent, title: prefix?.[2] ?? suffix[1], chapter: prefix?.[1] ?? suffix[2]};
  if (/^(?:chapter|ch\.?)\s|\s(?:chapter|ch\.?)\s+\S+$/i.test(rest)) return {tool: "read", clarify: true};
  return {...intent, title: rest.replace(/^(?:all of |the (?:entire|whole) series (?:of )?)/i, "")};
}

/** Resolve only an explicit selection from Noona's last screened list. No authority travels with a choice. */
export function readingChoice(message, choice) {
  if (!choice) return null;
  const text = message.toLowerCase().trim().replace(/[.!?]+$/, "").replace(/,? please$/, "");
  const selection = text.match(/^(?:read )?(?:the )?(?:option |number |#)?([1-4]|first|second|third|fourth)(?: one)?$/);
  const chapter = normalizeChapter(text).match(/^ch(?:apter)?\.?\s*(\d{1,6}(?:\.\d+)?)$/);
  if (selection && choice.awaitingChapter) return null;
  if (!selection && !(chapter && choice.books.length === 1)) return null;
  const index = selection ? (Number(selection[1]) || ordinals.indexOf(selection[1]) + 1) - 1 : 0;
  const book = choice.books[index];
  if (!book) return null;
  return {tool: "read", selected: book.id, title: book.title, chapter: chapter?.[1] ?? choice.chapter, notify: choice.notify};
}
