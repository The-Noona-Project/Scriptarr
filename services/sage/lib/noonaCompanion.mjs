/** @file Noona's scoped assistant. Models propose, the broker resolves and authorizes. */
import {randomUUID, createHash} from "node:crypto";
import {canReadDiscordOperations} from "@scriptarr/access";
import {knowledgeFor} from "./aiKnowledge.mjs";
import {findBooks, matchesReadingTitle, readingDesk, chaptersFor, usable, identity} from "./noonaReading.mjs";
import {getReaderEngagement} from "./readerEngagement.mjs";
import {isNoonaChatAllowed} from "./noonaChatAccess.mjs";
import {readPortalDiscordSettings} from "./portalDiscordSettings.mjs";
import {recommendNoonaTitles} from "./noonaRecommendations.mjs";
import {readingLink, readingPrompt} from "./noonaReadingPrompt.mjs";

const key = "ai.noona.companion.v1",
  instances = new WeakMap();
const defaults = {
  mode: "off",
  agent: false,
  reading: false,
  club: false,
  monitor: false,
  presence: false,
  chatId: "",
  clubId: "",
  statusId: "",
  staffId: "",
  clubRoleId: "",
  style: "Warm, witty older sister. A little cheeky. Short, honest replies.",
  tools: [
    "search",
    "help",
    "recommend",
    "compare",
    "follow",
    "save",
    "request",
    "journal",
    "read",
    "discuss",
    "recap",
  ],
};
const compact = (x) =>
  String(x || "")
    .replace(/[\x00-\x1f<>@|]/g, " ")
    .trim()
    .slice(0, 150);
const fail = () => {
  throw new Error("Companion operation unavailable");
};
const titleLink = (c, b) =>
  c.publicBaseUrl.replace(/\/$/, "") +
  "/title/" +
  encodeURIComponent(b.libraryTypeSlug) +
  "/" +
  encodeURIComponent(b.id);
const result = (reply, extra = {}) => ({ok: true, reply, ...extra});
const hash = (x) => createHash("sha256").update(x).digest("hex");

const staff = (p, d) => canReadDiscordOperations({...p.user, guildId: p.guildId}, d);
const allowed = (p, d, o) =>
  p.guildId === d.guildId &&
  d.noonaChat.enabled &&
  o.mode !== "off" &&
  (staff(p, d)
    ? o.mode === "readers" || p.direct === true || Boolean(o.staffId && p.channelId === o.staffId)
    : o.mode === "readers" && d.noonaChat.readerRoleIds?.some((id) => p.user?.roleIds?.includes(id))) &&
  (p.direct === true ||
    d.noonaChat.allowedChannelIds.includes(p.channelId) ||
    (!!p.parentChannelId && d.noonaChat.allowedChannelIds.includes(p.parentChannelId)));

/** Resolve explicit actions without requiring model inference or a public echo of private data. */
export function explicitIntent(text) {
  const reading = readingPrompt(text);
  if (reading) return reading;
  const clean = text
    .trim()
    .replace(/^what (?:did|do) you think (?:of|about) (?:the )?/i, "discuss ")
    .replace(/^(?:hey\s+)?(?:noona[,! ]+)?(?:(?:can|could|would) you )?(?:please )?/i, "");
  if (
    /^(?:what (?:are you|have you been) reading|show (?:your |me your )?bookshelf|your reading journal)/i.test(
      clean,
    )
  )
    return {tool: "journal"};
  if (/^(?:where did i leave off|catch me up|recap my last chapter)/i.test(clean)) return {tool: "recap"};
  const comparison = clean.match(/^compare (.+?) (?:with|and|to|vs\.?) (.+?)\??$/i);
  if (comparison) return {tool: "compare", title: comparison[1], secondTitle: comparison[2]};
  const chapter = clean.match(
    /^(?:read|discuss|recap|summari[sz]e) (?:ch(?:apter)?\.?\s*)(\d+(?:\.\d+)?) (?:of |from )?(.+?)\s*[?!.]*$/i,
  );
  const action = /^discuss/i.test(clean) ? "discuss" : /^(recap|summari[sz]e)/i.test(clean) ? "recap" : "read";
  if (chapter) return {tool: action, title: chapter[2], chapter: chapter[1]};
  const suffix = clean.match(
    /^(?:read|discuss|recap|summari[sz]e) (.+?)\s+(?:ch(?:apter)?\.?\s*)(\d+(?:\.\d+)?)\s*[?!.]*$/i,
  );
  if (suffix) return {tool: action, title: suffix[1], chapter: suffix[2]};
  const m = clean.match(
    /^(follow|save|request|read|recap|discuss|find|look up)\s+(.+?)(?: for (?:me|later))?\??$/i,
  );
  if (m) return {tool: /find|look up/i.test(m[1]) ? "search" : m[1].toLowerCase(), title: m[2]};
  return null;
}

/** Use one serialized coordinator per Vault client. Public surfaces never receive journal notes or votes. */
export function companionFor({config, vaultClient: vault, serviceJson}) {
  if (instances.has(vault)) return instances.get(vault);
  let tail = Promise.resolve(),
    timer,
    cached,
    expires = 0;
  const decisions = new Map(),
    events = [];
  const read = async () => {
    const row = (await vault.getSetting(key))?.value || {};
    return {
      queue: [],
      held: [],
      finished: [],
      choices: [],
      votes: {},
      ...row,
      settings: {...defaults, ...row.settings},
    };
  };
  const settings = async () => {
    if (!cached || Date.now() >= expires) {
      cached = (await read()).settings;
      expires = Date.now() + 5000;
    }
    return cached;
  };
  const change = (fn) => {
    const job = tail.then(async () => {
      const state = await read(),
        out = fn(state);
      if (out !== false) {
        await vault.setSetting(key, state);
        cached = state.settings;
        expires = Date.now() + 5000;
      }
      return out;
    });
    tail = job.catch(() => {});
    return job;
  };
  const knowledge = knowledgeFor(config, vault);
  const desk = readingDesk({vault, config, knowledge, serviceJson, read, change});
  const ai = async (input, tools) => {
    const at = Date.now();
    const res = await serviceJson(config.oracleBaseUrl, "/api/noona/turn", {
      method: "POST",
      body: {input, tools},
      timeoutMs: 21000,
    }).catch(() => null);
    const item = res?.ok && tools.includes(res.payload?.tool) ? res.payload : null;
    events.unshift({at, elapsed: Date.now() - at, tool: item?.tool || "fallback"});
    events.splice(50);
    return item;
  };
  const confirm = (p, tool, b, options = {}) => {
    const id = randomUUID();
    for (const [k, v] of decisions) if (v.until < Date.now() || decisions.size >= 500) decisions.delete(k);
    decisions.set(id, {
      actor: p.user.discordUserId,
      channel: p.channelId,
      guild: p.guildId,
      tool,
      title: b.title,
      book: b.id,
      ...options,
      until: Date.now() + 120000,
    });
    return result(
      (tool === "request" ? "Open the request form for " : "Confirm " + tool + " for ") +
        "**" +
        compact(b.title) +
        "**" +
        (options.number ? " · Chapter " + options.number : options.whole ? " · Whole series" : "") +
        "?",
      {confirmation: {id, tool}},
    );
  };
  const act = async (p, d, actor) => {
    const cfg = await settings();
    if (!allowed(p, d, cfg) || (!staff(p, d) && !isNoonaChatAllowed(actor, d, p))) fail();
    if (p.vote) {
      if (!cfg.club || p.channelId !== cfg.clubId || cfg.mode !== "readers") fail();
      return change((s) => {
        if (!s.choices.some((x) => x.id === p.vote)) fail();
        s.votes[hash(s.week + ":" + p.user.discordUserId)] = p.vote;
        return {reply: "Your vote is in."};
      });
    }
    const token = decisions.get(p.id);
    if (
      !token ||
      token.actor !== p.user.discordUserId ||
      token.channel !== p.channelId ||
      token.guild !== p.guildId ||
      token.until < Date.now() ||
      !cfg.tools.includes(token.tool)
    )
      fail();
    decisions.delete(p.id);
    if (token.tool === "request") return {request: token.title};
    const t = await desk.card(token.book);
    if (!t || t.title !== token.title) fail();
    if (token.tool === "read") {
      if (!cfg.reading || (token.whole && !staff(p, d))) fail();
      const watch = token.notify && !token.whole ? {user: token.actor, channel: token.channel, direct: !!p.direct} : null;
      const accepted = await desk.enqueue(t, token.number, token.whole, false, watch);
      return {
        reply: accepted
          ? watch ? "It’s on my shelf. I’ll try to DM you when I finish." : "It’s on my shelf. I’ll read when the worker is free."
          : "That edition or chapter isn’t ready to read yet.",
      };
    }
    if (!actor || !["save", "follow"].includes(token.tool)) fail();
    await getReaderEngagement(vault, config).action(p.user.discordUserId, t.id, token.tool, "noona-" + p.id);
    return {reply: token.tool === "save" ? "Saved for later." : "You’re following " + compact(t.title) + "."};
  };
  const turn = async (p, d, memory, history, selection = null) => {
    const cfg = await settings();
    if (!allowed(p, d, cfg)) return p.direct ? result("Private chat is unavailable.") : null;
    const text = p.message.trim(),
      uid = p.user.discordUserId;
    const tools = [...cfg.tools, "reply", ...(p.ambient ? ["react", "silent"] : [])];
    const explicit = selection || explicitIntent(text);
    let action = explicit;
    if (!action && /^(?:read )?(?:the )?(?:first|second|third|fourth) one[.!?]*$/i.test(text))
      return result("Which title do you mean? Try **Read chapter 1 of Solo Leveling**.");
    if (!action && /\b(?:spoilers?|plot twist|what happens|ending|who dies|summari[sz]e|recap)\b/i.test(text))
      return result("Ask me privately for a recap with the title and chapter so I can check your progress first.");
    if (!action && cfg.agent) {
      const references = cfg.tools.includes("help") ? await knowledge.guidance("help", text).catch(() => []) : [];
      const last = (await read()).finished[0];
      action = await ai(
        {
          message: text.slice(0, 1200),
          style: cfg.style,
          conversation: history.slice(-6),
          savedPreferences: p.direct ? memory.userFacts : [],
          approvedHelp: references,
          lastRead: last ? {title: last.title, chapter: last.number} : null,
        },
        tools,
      );
    }
    if (!action)
      return p.ambient
        ? result("", {quiet: true})
        : cfg.agent || p.direct
          ? result("I can’t check that just now. Try asking me to find a title.")
          : null;
    if (!tools.includes(action.tool)) return result("That capability is turned off here.");
    const {tool, title, chapter} = action;
    if (tool === "read" && action.guide)
      return result("Try **Read chapter 1 of Solo Leveling**, then tap **Add to Noona’s shelf**." +
        (staff(p, d) ? " For the whole series, say **Read Solo Leveling**." : ""));
    if (tool === "request" && p.direct)
      return result("Use /request in the server to choose an edition and send it for staff review.");
    if (tool === "silent" || tool === "react") return result("", {quiet: true, react: tool === "react"});
    if (tool === "reply" || tool === "help") {
      const answer = String(action.text || "").trim();
      if (
        !answer ||
        /https?:|@[a-z]|<[@#]|<think|(?:I['’]ve|I) (?:read|saved|queued|checked|followed|requested)\b/i.test(
          answer,
        )
      )
        return result("Which title or chapter do you mean?");
      return result(answer);
    }
    if (tool === "journal") {
      const s = await read(),
        last = s.finished[0],
        next = s.queue[0];
      return result(
        [
          last
            ? "Last finished · " + compact(last.title) + " chapter " + last.number
            : "I haven’t finished a chapter yet.",
          next ? "Next up · " + compact(next.title) + " chapter " + next.number +
            (next.checked ? " · " + next.checked + "/" + next.total + " sections read" : "") + " · " + desk.activity() : "",
          s.held.length ? "A chapter needs a staff check before I can finish it." : "",
        ]
          .filter(Boolean)
          .join("\n"),
      );
    }
    if (tool === "recommend") {
      const hits = await knowledge.search("catalogue", text).catch(() => []);
      const recommendations = await recommendNoonaTitles({vault, discordUserId: uid, query: text, hits});
      return result(
        recommendations.cards.length ? "These would be my picks." : "I couldn't find a readable match.",
        {recommendations},
      );
    }
    if (["recap", "discuss"].includes(tool) && !p.direct) {
      if (cfg.club && cfg.clubId && tool === "discuss" && p.parentChannelId === cfg.clubId && chapter) {
        const thread = (await read()).thread;
        if (thread?.id === p.channelId && thread.number === chapter && thread.title === title) {
          const notes = await vault.getJob(thread.key);
          const t = await desk.card(thread.book);
          const current = t && (await chaptersFor(vault, t.id)).find((c) => c.id === thread.chapter);
          if (
            current &&
            current.available &&
            current.qualityStatus === "clean" &&
            current.ingestStatus === "ready" &&
            current.ingestRevision === notes?.payload?.revision &&
            notes.status === "completed" &&
            notes.payload.notes?.length === current.expectedSegmentCount
          ) {
            const entry = notes.payload.notes.find((x) => !/^blank/i.test(x.note));
            if (entry)
              return result(
                "Chapter " +
                  chapter +
                  " · Page " +
                  entry.page +
                  "\n||" +
                  entry.note +
                  "||\nWhat stood out to you here?",
              );
          }
        }
      }
      return result("DM me for a recap. I’ll check your finished chapters first so I don’t spoil anything.");
    }
    let query = title;
    if (tool === "recap" && !query) {
      const latest = (await vault.getProgress(uid)).sort(
        (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
      )[0];
      const item = latest?.mediaId && (await desk.card(latest.mediaId));
      if (!item) return result("Which series should I check?");
      return result(await desk.recap(item, uid));
    }
    if (tool === "read" && !cfg.reading) return result("My page reader is currently paused.");
    if (explicit?.clarify) return result("Please send one title and a chapter number, like **Read chapter 1 of Solo Leveling**.");
    let selected = selection && await desk.card(selection.selected);
    if (tool === "read" && explicit?.link) {
      const link = readingLink(explicit.link, config.publicBaseUrl);
      selected = link && await desk.card(link.id);
      if (!selected || selected.libraryTypeSlug !== link.type)
        return result("I couldn’t verify that library link. Try **Read chapter 1 of Solo Leveling** with just the title.");
      if (query && !matchesReadingTitle(selected, query))
        return result("The title and link don’t match. Please send just the title or just its library link with the chapter number.");
    }
    if (!query && !selected) return result("Which title do you mean?");
    if (selection && selected?.title !== selection.title)
      return result("That edition has changed. Please ask me again with its title.");
    const books = selected ? [selected] : await findBooks(vault, query, tool !== "search");
    if (tool === "search" || (tool === "read" && books.length !== 1)) {
      const list = (tool === "search" || books.length ? books : await findBooks(vault, query, false)).slice(0, 4);
      if (!list.length) return result(tool === "read"
        ? "I couldn’t find that title. Try **Read chapter 1 of Solo Leveling** or paste a library title link after **Read chapter 1 of**."
        : "No readable match. Try the exact title.");
      const picking = cfg.reading && tools.includes("read");
      return result(
        list.map((t, i) => (i + 1) + ". [" + compact(t.title).replace(/[\[\]\\]/g, "") + "](<" +
          titleLink(config, t) + ">) · " + t.ingestedChapterCount + " ready").join("\n") +
          (picking ? "\nWant me to read one? Reply **the first one** or give its number." : ""),
        picking ? {readingOptions: {books: list.map(({id, title}) => ({id, title})), chapter, notify: explicit?.notify}} : {},
      );
    }
    if (books.length !== 1) {
      if (!books.length && tool === "request" && !p.direct) return confirm(p, tool, {title: compact(query)});
      return result("I couldn’t pick one readable edition. Can you give me the exact title?");
    }
    const book = books[0];
    if (tool === "request") return result("Already in the library · " + titleLink(config, book));
    if (tool === "compare") {
      const other = await findBooks(vault, action.secondTitle);
      if (other.length !== 1) return result("Which two editions should I compare?");
      return result(
        [book, other[0]]
          .map(
            (b) =>
              compact(b.title) +
              " · " +
              b.ingestedChapterCount +
              " chapters · " +
              compact(b.author) +
              "\n" +
              titleLink(config, b),
          )
          .join("\n"),
      );
    }
    if (tool === "recap" || tool === "discuss") return result(await desk.recap(book, uid, chapter));
    if (tool === "read") {
      if (!chapter && !staff(p, d)) return result(
        "Which chapter of **" + compact(book.title) + "** should I read? Reply **chapter 1** or another chapter number.",
        {readingOptions: {awaitingChapter: true, notify: explicit?.notify, books: [{id: book.id, title: book.title}]}},
      );
      if (chapter && !/^\d{1,6}(?:\.\d+)?$/.test(chapter)) return result("What’s the chapter number?");
      const notify = Boolean(chapter && explicit?.notify);
      const prompt = confirm(p, tool, book, {number: chapter, whole: !chapter, notify});
      prompt.reply = "Should I read **" + compact(book.title) + "**" +
        (chapter ? " · Chapter " + chapter : " · Whole series (" + book.ingestedChapterCount + " ready)") +
        "?\n" + (notify ? "I’ll DM you when I finish. " : "") + "Tap **Add to Noona’s shelf** to confirm.";
      return prompt;
    }
    if (["follow", "save"].includes(tool)) return confirm(p, tool, book);
    return null;
  };

  const review = async (p, d) => {
    const cfg = await settings();
    if (
      cfg.mode === "off" ||
      !cfg.statusId ||
      !staff(p, d) ||
      p.channelId !== cfg.statusId ||
      !p.verified ||
      !cfg.club
    )
      fail();
    return change((s) => {
      if (
        !s.draft ||
        p.id !== s.draft.id ||
        !s.draft.preview ||
        p.messageId !== s.draft.preview ||
        s.draft.decision
      )
        fail();
      s.draft.decision = p.approve ? "approved" : "skipped";
      return {reply: p.approve ? "Approved for book club." : "Skipped this post."};
    });
  };
  const schedule = async () => {
    const s = await read();
    if (!s.settings.club || !s.settings.reading || s.settings.mode === "off") return;
    const week = Math.floor((Date.now() - 345600000) / 604800000);
    if (s.week !== week) {
      const list = await vault.listRavenTitleCards({pageSize: 50, sort: "recent"});
      const eligible = list.titles.filter(usable).filter((x) => !s.finished.some((y) => y.id === x.id));
      const options = s.choices.length ? s.choices : eligible;
      const score = (id) => Object.values(s.votes).filter((x) => x === id).length;
      const chosen = options
        .slice()
        .sort((a, b) => score(b.id) - score(a.id) || hash(week + a.id).localeCompare(hash(week + b.id)))[0];
      if (!chosen) return;
      const t = await desk.card(chosen.id);
      if (!t) return;
      const [first] = await chaptersFor(vault, t.id);
      if (!first || !(await desk.enqueue(t, first.chapterNumber, false, true))) return;
      return change((x) => {
        x.week = week;
        x.choices = eligible
          .filter((e) => e.id !== t.id)
          .slice(0, 3)
          .map(({title, id}) => ({title, id}));
        x.votes = {};
        x.thread = null;
        x.pick = {
          key: identity(t.id, first),
          book: t.id,
          title: t.title,
          number: String(first.chapterNumber),
          chapter: first.id,
        };
        x.draft = {
          ...x.pick,
          id: randomUUID(),
          type: "pick",
          message:
            "This week I’m reading **" +
            compact(t.title) +
            "**. Join me for chapter " +
            first.chapterNumber +
            "! What caught your eye about the cover?",
        };
      });
    }
    if (
      s.thread &&
      s.draft?.type === "pick" &&
      Date.now() >= s.thread.at + 3 * 86400000 &&
      s.settings.mode === "readers"
    ) {
      const item = s.finished.find((f) => f.chapter === s.pick.chapter && f.id === s.pick.book);
      if (item)
        await change((x) => {
          x.draft = {
            ...s.pick,
            id: randomUUID(),
            type: "discussion",
            message:
              "I finished chapter " +
              s.pick.number +
              " of **" +
              compact(s.pick.title) +
              "**. Which moment would you want to see animated? Please use spoiler tags.",
          };
        });
    }
  };
  // Keep recipient identities out of journal rows, admin projections and inference.
  const pendingNotices = async () => {
    const state = await read();
    if (!state.settings.reading || state.settings.mode === "off") return [];
    return (state.notices || []).filter(n => n.until > Date.now() && state.finished.some(x => x.key === n.key))
      .slice(0, 5).map(({id, user}) => ({id, user}));
  };
  const claimNotice = async (p, d, actor) => {
    const state = await read();
    const n = state.notices?.find(x => x.id === p.id && x.user === p.user?.discordUserId);
    const row = n && state.finished.find(x => x.key === n.key);
    if (!row || n.until <= Date.now() || !state.settings.reading) return {};
    const context = {...p, channelId: n.channel, direct: n.direct};
    if (!allowed(context,d,state.settings) || (!staff(context,d) && !isNoonaChatAllowed(actor,d,context))) return {};
    const book = await desk.card(row.id);
    if (!book) return {};
    // Claim before Discord delivery so a lost response cannot send a second DM.
    return change(s => {
      if (!s.notices?.some(x => x.id === n.id) || !s.settings.reading || !allowed(context,d,s.settings)) return {};
      s.notices = s.notices.filter(x => x.id !== n.id && x.until > Date.now());
      return {title: compact(book.title), number: row.number};
    });
  };
  const status = async () => {
    const s = await read();
    return {
      settings: s.settings,
      queue: s.queue.slice(0, 25),
      total: s.queue.length,
      held: s.held.slice(0, 25),
      finished: s.finished.slice(0, 12),
      choices: s.choices.map((t) => ({...t, votes: Object.values(s.votes).filter((id) => t.id === id).length})),
      draft: s.draft,
      thread: s.thread,
      posts: s.posts || {},
      events,
    };
  };
  const control = async (input) => {
    if (input.action === "preview") {
      const message = compact(input.message);
      if (!message) fail();
      const response = await ai({message, style: compact(input.style)}, ["reply"]);
      return {reply: response?.text || "Local agent unavailable."};
    }
    return change((s) => {
      if (input.action === "retry") {
        const row = s.held.find((x) => x.key === input.key);
        if (!row) fail();
        s.queue.unshift({...row, problem: "", retries: 0});
        s.held = s.held.filter((x) => x !== row);
      } else if (input.action === "configure") {
        for (const [k, x] of Object.entries(input.settings || {})) {
          if (!Object.hasOwn(defaults, k)) fail();
          if (typeof defaults[k] === "boolean" && typeof x !== "boolean") fail();
          if (k === "mode" && !["off", "staff", "readers"].includes(x)) fail();
          if (k === "tools" && (!Array.isArray(x) || !x.every((v) => defaults.tools.includes(v)))) fail();
          if (k.endsWith("Id") && (typeof x !== "string" || (x && !/^\d{15,22}$/.test(x)))) fail();
          if (k === "statusId" && x !== s.settings.statusId) {
            delete s.posts?.dashboard;
            delete s.posts?.alert;
            if (s.draft && !s.draft.decision) delete s.draft.preview;
          }
          if (k === "clubId" && x !== s.settings.clubId) {
            delete s.posts?.shelf;
            s.thread = null;
            if (s.draft && !s.draft.sent) {
              delete s.draft.decision;
              delete s.draft.preview;
              s.draft.id = randomUUID();
            }
          }
          s.settings[k] = k === "style" ? compact(x) : x;
        }
      } else fail();
      return {ok: true};
    });
  };
  const record = (p) =>
    change((s) => {
      if (
        !/^\d{15,22}$/.test(p.messageId) ||
        !["dashboard", "alert", "shelf", "review", "discussion", "pick"].includes(p.kind)
      )
        fail();
      s.posts ||= {};
      if (["review", "discussion", "pick"].includes(p.kind)) {
        if (!s.draft || s.draft.id !== p.id || (p.kind !== "review" && p.kind !== s.draft.type)) fail();
        if (p.kind === "review") {
          if (s.draft.preview && s.draft.preview !== p.messageId) fail();
          s.draft.preview = p.messageId;
        } else {
          if (s.draft.decision !== "approved" || (s.draft.sent && s.draft.sent !== p.messageId)) fail();
          s.draft.sent = p.messageId;
          if (p.kind === "pick") s.thread = {...s.pick, id: p.messageId, at: Date.now()};
        }
      } else s.posts[p.kind] = p.messageId;
      return {ok: true};
    });
  const start = () => {
    if (timer) return;
    let minute = 0,
      running = false;
    timer = setInterval(async () => {
      if (running) return;
      running = true;
      try {
        const cfg = await settings();
        if (cfg.mode !== "off" && cfg.reading) {
          if (cfg.club && Date.now() > minute) {
            minute = Date.now() + 60000;
            await schedule().catch(() => {});
          }
          await desk.step();
        }
      } catch {
        /* Keep reader and moderation paths independent of the optional worker. */
      } finally {
        running = false;
      }
    }, 5000);
    timer.unref();
  };
  const api = {act, turn, status, pendingNotices, claimNotice, control, settings, start, schedule, review, record, desk, allowed};
  instances.set(vault, api);
  return api;
}

/** Register the bot-authenticated projection and private controls. */
export function registerCompanion(app, auth, opts, operations) {
  const companion = companionFor(opts),
    vault = opts.vaultClient;
  companion.start();
  app.post(
    "/api/internal/portal/noona-companion",
    auth(async (req, res) => {
      const p = req.body || {},
        cfg = await companion.settings();
      res.set?.("Cache-Control", "private, no-store");
      if (p.action === "state") {
        if (cfg.mode === "off") return res.json({settings: {mode: "off"}});
        const {events, ...state} = await companion.status();
        return res.json({
          ...state,
          notices: await companion.pendingNotices(),
          report: cfg.monitor && p.verified ? await operations.getSnapshot() : undefined,
        });
      }
      try {
        if (p.action === "receipt") return res.json(await companion.record(p));
        const d = await readPortalDiscordSettings(vault);
        if (p.action === "claim-reading-notice" && p.user?.discordUserId)
          return res.json(await companion.claimNotice(p, d, await vault.getUserByDiscordId(p.user.discordUserId)));
        if (p.action === "review") return res.json(await companion.review(p, d));
        if (p.action !== "confirm" || !p.user?.discordUserId) fail();
        return res.json(await companion.act(p, d, await vault.getUserByDiscordId(p.user.discordUserId)));
      } catch {
        return res.status(409).json({error: "Check your access or ask me again. This control may have expired."});
      }
    }),
  );
}
