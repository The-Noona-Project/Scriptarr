/** @file Temporary, same-channel conversation evidence for moderation. */
const redact = value => String(value || "").replace(/https?:\/\/\S+/g, "[link]")
  .replace(/\b[\w-]{20,}\.[\w-]{6,}\.[\w-]{20,}\b/g, "[secret]")
  .replace(/\b(token|password|secret|api[_ -]?key)\s*[:=]\s*\S+/gi, "$1=[redacted]").slice(0, 600);
const bounded = async work => {
  let timer;
  try {return await Promise.race([work(), new Promise(resolve => {timer = setTimeout(() => resolve(null), 2000);})]);}
  catch {return null;} finally {clearTimeout(timer);}
};

/** Create an ephemeral reader; never read DMs or another channel's history.
 * @param {{getSettings:Function,clock?:Function}} options Runtime settings and time.
 * @returns {Function} Bounded context loader for a Discord message.
 */
export const createModerationContext = ({getSettings, clock = Date.now}) => {
  const channels = new Map();
  return async message => {
    const settings = getSettings(), m = settings.appa?.moderation, channel = message.channel;
    if (!m?.enabled || message.guildId !== settings.guildId || !channel || !/^\d+$/.test(message.id) || ![channel.id, channel.parentId].some(id => m.channelIds?.includes(id))) return [];
    const key = `${message.guildId}:${channel.id}`, now = clock();
    for (const [id, row] of channels) if (now - row.at > 300000) channels.delete(id);
    const prior = channels.get(key), rows = new Map((prior?.rows || []).filter(r => now - r.at <= 300000).map(r => [r.id, r]));
    const add = item => {
      if (!item || item.guildId !== message.guildId || item.channelId !== message.channelId || !/^\d+$/.test(item.id)) return;
      rows.set(item.id, {id: item.id, author: item.author?.id, at: item.createdTimestamp || now, content: redact(item.content)});
    };
    if (!prior && channel.messages?.fetch) {
      const history = await bounded(() => channel.messages.fetch({before: message.id, limit: 8}));
      for (const item of history?.values?.() || []) add(item);
    }
    let reply;
    if (message.reference?.messageId) {
      const ref = rows.get(message.reference.messageId) || await bounded(() => message.fetchReference?.());
      if (ref?.guildId === message.guildId && ref.channelId === message.channelId) {add(ref); reply = rows.get(ref.id);}
      else if (ref?.id && rows.has(ref.id)) reply = ref;
    }
    const earlier = [...rows.values()].filter(r => BigInt(r.id) < BigInt(message.id) && now - r.at <= 300000).sort((a, b) => BigInt(a.id) < BigInt(b.id) ? -1 : 1).slice(-8);
    if (reply && BigInt(reply.id) < BigInt(message.id) && !earlier.some(r => r.id === reply.id)) {if (earlier.length === 8) earlier.shift(); earlier.push(reply);}
    const speakers = new Map();
    const context = earlier.map(r => {
      if (!speakers.has(r.author)) speakers.set(r.author, `participant-${speakers.size + 1}`);
      return {speaker: r.author === message.author?.id ? "current-author" : speakers.get(r.author), content: r.content, replyTarget: r.id === reply?.id};
    });
    add(message);
    channels.delete(key); channels.set(key, {at: now, rows: [...rows.values()].filter(r => now - r.at <= 300000).sort((a, b) => BigInt(a.id) < BigInt(b.id) ? -1 : 1).slice(-8)});
    while (channels.size > 50) channels.delete(channels.keys().next().value);
    return context;
  };
};
