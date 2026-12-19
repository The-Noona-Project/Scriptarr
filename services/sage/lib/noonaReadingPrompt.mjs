/** Interpret a direct request for Noona to read, without treating a reader's own plans as a command. */
export function readingPrompt(message) {
  const clean = message.trim().replace(/^(?:hey[,! ]+)?(?:noona[,! ]+)?(?:please\s+)?/i, "")
    .replace(/^(?:(?:can|could|will|would) you(?: please)?|(?:i (?:think|feel like) )?you (?:should|ought to)|i(?:'d|’d| would) like you to|i want you to|why don['’]t you)\s+(?=(?:please )?read\b)/i, "")
    .replace(/^please\s+/i, "");
  if (/^(?:how (?:do i (?:ask|get|tell) you to|can i get you to) read\b.*|read(?: (?:a book|a title|something))?)[?!.]*$/i.test(clean))
    return {tool: "read", guide: true};
  if (!/^read\s+/i.test(clean)) return null;
  const rest = clean.replace(/^read\s+/i, "").replace(/[?]+$/, "").replace(/\s+(?:for me|please)[.!]*$/i, "");
  const prefix = rest.match(/^ch(?:apter)?\.?\s*(\d+(?:\.\d+)?)\s+(?:of |from )?(.+)$/i);
  const suffix = rest.match(/^(.+?)\s+ch(?:apter)?\.?\s*(\d+(?:\.\d+)?)[.!]?$/i);
  if (prefix || suffix) return {tool: "read", title: prefix?.[2] ?? suffix[1], chapter: prefix?.[1] ?? suffix[2]};
  return {tool: "read", title: rest.replace(/^(?:all of |the (?:entire|whole) series (?:of )?)/i, "")};
}

const ordinals = ["first", "second", "third", "fourth"];
/** Resolve only an explicit selection from Noona's last screened list. No authority travels with a choice. */
export function readingChoice(message, choice) {
  if (!choice) return null;
  const text = message.toLowerCase().trim().replace(/[.!?]+$/, "").replace(/,? please$/, "");
  const selection = text.match(/^(?:read )?(?:the )?(?:option |number |#)?([1-4]|first|second|third|fourth)(?: one)?$/);
  const chapter = text.match(/^ch(?:apter)?\.?\s*(\d{1,6}(?:\.\d+)?)$/);
  if (selection && choice.awaitingChapter) return null;
  if (!selection && !(chapter && choice.books.length === 1)) return null;
  const index = selection ? (Number(selection[1]) || ordinals.indexOf(selection[1]) + 1) - 1 : 0;
  const book = choice.books[index];
  if (!book) return null;
  return {tool: "read", selected: book.id, title: book.title, chapter: chapter?.[1] ?? choice.chapter};
}
