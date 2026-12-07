import {extractGlobalDefinitions, extractGuildDefinitions} from "./commandCatalog.mjs";
import {syncPortalCommands} from "./commandSynchronizer.mjs";
import {createInteractionHandler} from "./interactionRouter.mjs";
import {syncDiscordBotAvatar} from "./botIdentity.mjs";

const DEFAULT_EVENT_NAMES = Object.freeze({
  ready: "ready",
  interactionCreate: "interactionCreate",
  messageCreate: "messageCreate",
  messageReactionAdd: "messageReactionAdd",
  guildMemberAdd: "guildMemberAdd",
  shardDisconnect: "shardDisconnect",
  shardError: "shardError",
  error: "error"
});

const DEFAULT_GATEWAY_INTENTS = Object.freeze({
  Guilds: "Guilds",
  GuildMessages: "GuildMessages",
  GuildMessageReactions: "GuildMessageReactions",
  DirectMessageReactions: "DirectMessageReactions",
  GuildMembers: "GuildMembers",
  DirectMessages: "DirectMessages",
  MessageContent: "MessageContent"
});

const DEFAULT_PARTIALS = Object.freeze({
  Channel: "Channel",
  Message: "Message",
  Reaction: "Reaction",
  GuildMember: "GuildMember",
  User: "User"
});

const normalizeString = (value) => typeof value === "string" ? value.trim() : "";

const describeError = (error) => error instanceof Error ? error.message : String(error ?? "");

const createDiagnosticError = (prefix, error) => {
  const message = describeError(error);
  const diagnostic = new Error(message ? `${prefix}: ${message}` : prefix, {
    cause: error instanceof Error ? error : undefined
  });
  if (error && typeof error === "object") {
    if ("code" in error) {
      diagnostic.code = error.code;
    }
    if ("reason" in error) {
      diagnostic.reason = error.reason;
    }
    if ("status" in error) {
      diagnostic.status = error.status;
    }
  }
  return diagnostic;
};

const createDisconnectError = (closeEvent, shardId) => {
  const error = new Error(formatDisconnectMessage(closeEvent, shardId));
  if (closeEvent?.code != null) {
    error.code = closeEvent.code;
  }
  if (normalizeString(closeEvent?.reason)) {
    error.reason = normalizeString(closeEvent.reason);
  }
  return error;
};

const formatDisconnectMessage = (closeEvent, shardId) => {
  const code = closeEvent?.code ?? null;
  const reason = normalizeString(closeEvent?.reason);
  const shardSuffix = shardId == null ? "" : ` on shard ${shardId}`;
  return code != null
    ? `Discord gateway disconnected${shardSuffix} with code ${code}${reason ? `: ${reason}` : "."}`
    : `Discord gateway disconnected${shardSuffix}.`;
};

const resolveDiscordBindings = (discordModule) => {
  if (!discordModule) {
    return {
      events: DEFAULT_EVENT_NAMES,
      intents: DEFAULT_GATEWAY_INTENTS,
      partials: DEFAULT_PARTIALS
    };
  }

  return {
    events: {
      ready: discordModule.Events?.ClientReady || DEFAULT_EVENT_NAMES.ready,
      interactionCreate: discordModule.Events?.InteractionCreate || DEFAULT_EVENT_NAMES.interactionCreate,
      messageCreate: discordModule.Events?.MessageCreate || DEFAULT_EVENT_NAMES.messageCreate,
      messageReactionAdd: discordModule.Events?.MessageReactionAdd || DEFAULT_EVENT_NAMES.messageReactionAdd,
      guildMemberAdd: discordModule.Events?.GuildMemberAdd || DEFAULT_EVENT_NAMES.guildMemberAdd,
      shardDisconnect: discordModule.Events?.ShardDisconnect || DEFAULT_EVENT_NAMES.shardDisconnect,
      shardError: discordModule.Events?.ShardError || DEFAULT_EVENT_NAMES.shardError,
      error: DEFAULT_EVENT_NAMES.error
    },
    intents: {
      Guilds: discordModule.GatewayIntentBits?.Guilds ?? DEFAULT_GATEWAY_INTENTS.Guilds,
      GuildMessages: discordModule.GatewayIntentBits?.GuildMessages ?? DEFAULT_GATEWAY_INTENTS.GuildMessages,
      GuildMessageReactions: discordModule.GatewayIntentBits?.GuildMessageReactions ?? DEFAULT_GATEWAY_INTENTS.GuildMessageReactions,
      DirectMessageReactions: discordModule.GatewayIntentBits?.DirectMessageReactions ?? DEFAULT_GATEWAY_INTENTS.DirectMessageReactions,
      GuildMembers: discordModule.GatewayIntentBits?.GuildMembers ?? DEFAULT_GATEWAY_INTENTS.GuildMembers,
      DirectMessages: discordModule.GatewayIntentBits?.DirectMessages ?? DEFAULT_GATEWAY_INTENTS.DirectMessages,
      MessageContent: discordModule.GatewayIntentBits?.MessageContent ?? DEFAULT_GATEWAY_INTENTS.MessageContent
    },
    partials: {
      Channel: discordModule.Partials?.Channel ?? DEFAULT_PARTIALS.Channel,
      Message: discordModule.Partials?.Message ?? DEFAULT_PARTIALS.Message,
      Reaction: discordModule.Partials?.Reaction ?? DEFAULT_PARTIALS.Reaction,
      GuildMember: discordModule.Partials?.GuildMember ?? DEFAULT_PARTIALS.GuildMember,
      User: discordModule.Partials?.User ?? DEFAULT_PARTIALS.User
    }
  };
};

export const createDiscordClient = async ({
  token,
  clientId,
  commandMap,
  roleManager,
  getSettings,
  directMessageHandler,
  guildMessageHandler,
  guildMessageUpdateHandler,
  reactionHandler,
  componentHandler,
  reactionRemoveHandler,
  guildMemberAddHandler,
  guildMemberUpdateHandler,
  enableGuildMemberEvents = false,
  botIdentity,
  avatarMode = "missing",
  onRuntimeEvent,
  logger,
  clientFactory
} = {}) => {
  if (!token) {
    throw new Error("Discord token is required.");
  }
  if (!clientId) {
    throw new Error("Discord client id is required.");
  }

  let discordModule = null;
  if (!clientFactory) {
    try {
      discordModule = await import("discord.js");
    } catch (error) {
      throw new Error(`discord.js is unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const {events, intents, partials} = resolveDiscordBindings(discordModule);
  const requestedIntents = [
    intents.Guilds,
    intents.GuildMessages,
    intents.GuildMessageReactions,
    intents.DirectMessages,
    intents.DirectMessageReactions,
    intents.MessageContent,
    ...(enableGuildMemberEvents ? [intents.GuildMembers] : [])
  ];
  const requestedPartials = [
    partials.Channel,
    partials.Message,
    partials.Reaction,
    partials.User,
    ...(enableGuildMemberEvents ? [partials.GuildMember] : [])
  ];
  logger?.info?.("Portal Discord client configured.", {
    intents: requestedIntents,
    partials: requestedPartials,
    guildMemberEventsEnabled: enableGuildMemberEvents
  });
  const client = typeof clientFactory === "function"
    ? await clientFactory({
      intents: requestedIntents,
      partials: requestedPartials,
      enableGuildMemberEvents
    })
    : new discordModule.Client({
      intents: requestedIntents,
      partials: requestedPartials
    });

  let readyResolve;
  let readyReject;
  let readySettled = false;
  const ready = new Promise((resolve, reject) => {
    readyResolve = (value) => {
      if (readySettled) {
        return;
      }
      readySettled = true;
      resolve(value);
    };
    readyReject = (error) => {
      if (readySettled) {
        return;
      }
      readySettled = true;
      reject(error);
    };
  });
  ready.catch(() => {});

  client.once(events.ready, (bot) => {
    onRuntimeEvent?.({
      type: "ready",
      userTag: bot?.user?.tag || client?.user?.tag || ""
    });
    readyResolve(bot || client);
  });

  client.on(events.error, (error) => {
    const diagnostic = createDiagnosticError("Discord client error before ready", error);
    onRuntimeEvent?.({
      type: "client-error",
      error,
      message: describeError(error)
    });
    logger?.error?.("Portal Discord client error.", {error});
    if (!readySettled) {
      readyReject(diagnostic);
    }
  });

  client.on(events.shardError, (error, shardId) => {
    const diagnostic = createDiagnosticError("Discord shard error before ready", error);
    onRuntimeEvent?.({
      type: "shard-error",
      error,
      shardId,
      message: describeError(error)
    });
    logger?.error?.("Portal Discord shard error.", {error, shardId});
    if (!readySettled) {
      readyReject(diagnostic);
    }
  });

  client.on(events.shardDisconnect, (closeEvent, shardId) => {
    const message = formatDisconnectMessage(closeEvent, shardId);
    const disconnectError = createDisconnectError(closeEvent, shardId);
    onRuntimeEvent?.({
      type: "disconnect",
      shardId,
      code: closeEvent?.code ?? null,
      reason: normalizeString(closeEvent?.reason),
      message
    });
    logger?.warn?.("Portal Discord gateway disconnected.", {
      shardId,
      code: closeEvent?.code ?? null,
      reason: normalizeString(closeEvent?.reason)
    });
    if (!readySettled) {
      readyReject(disconnectError);
    }
  });

  client.on(events.interactionCreate, createInteractionHandler({
    commandMap,
    roleManager,
    componentHandler,
    logger
  }));

  if (typeof directMessageHandler === "function") {
    client.on(events.messageCreate, (message) => {
      if (!message?.guildId && !message?.inGuild?.()) {
        onRuntimeEvent?.({
          type: "dm-message-received",
          at: new Date().toISOString(),
          authorId: normalizeString(message?.author?.id)
        });
        logger?.info?.("Portal Discord DM received.", {
          authorId: normalizeString(message?.author?.id),
          isBot: Boolean(message?.author?.bot),
          hasContent: Boolean(normalizeString(message?.content)),
          contentLength: normalizeString(message?.content).length
        });
      }
      Promise.resolve(directMessageHandler(message)).catch((error) => {
        logger?.error?.("Portal DM handler failed.", {error});
      });
    });
  }

  if (typeof guildMessageHandler === "function") {
    client.on(events.messageCreate, (message) => {
      if (message?.guildId || message?.inGuild?.()) {
        Promise.resolve(guildMessageHandler(message)).catch((error) => {
          logger?.error?.("Portal guild message handler failed.", {error});
        });
      }
    });
  }

  if (typeof guildMessageUpdateHandler === "function") client.on("messageUpdate", async (_old, message) => {
    try {const resolved = message.partial ? await message.fetch() : message; if (resolved.guildId) await guildMessageUpdateHandler(resolved);}
    catch {logger?.warn?.("Discord edited-message review unavailable.");}
  });
  if (typeof reactionHandler === "function") {
    client.on(events.messageReactionAdd, async (reaction, user) => {
      try {
        const resolvedReaction = reaction?.partial && typeof reaction.fetch === "function"
          ? await reaction.fetch()
          : reaction;
        const resolvedUser = user?.partial && typeof user.fetch === "function"
          ? await user.fetch()
          : user;
        await reactionHandler(resolvedReaction, resolvedUser);
      } catch (error) {
        logger?.error?.("Portal reaction handler failed.", {error});
      }
    });
  }
  if (reactionRemoveHandler) client.on("messageReactionRemove", (reaction, user) => {
    Promise.resolve(reactionRemoveHandler(reaction, user)).catch(error => logger?.warn?.("Reader reaction removal failed.", {error}));
  });

  if (typeof guildMemberAddHandler === "function") {
    client.on(events.guildMemberAdd, (member) => {
      Promise.resolve(guildMemberAddHandler(member)).catch((error) => {
        logger?.error?.("Portal onboarding handler failed.", {error});
      });
    });
  }

  if (typeof guildMemberUpdateHandler === "function") client.on("guildMemberUpdate", (old, member) => {
    Promise.resolve(guildMemberUpdateHandler(member, old?.pending === true && member?.pending === false)).catch(error => logger?.warn?.("Onboarding member update failed.", {error}));
  });

  const registerCommands = async () => {
    const settings = getSettings();
    const guildId = settings?.guildId;
    const guildDefinitions = extractGuildDefinitions(commandMap, settings);
    const globalDefinitions = extractGlobalDefinitions(commandMap, settings);
    try {
      return await syncPortalCommands({
        commandManager: client.application?.commands,
        guildId,
        guildDefinitions,
        globalDefinitions
      });
    } catch (error) {
      const diagnostic = createDiagnosticError("Discord command registration failed", error);
      onRuntimeEvent?.({
        type: "command-sync-error",
        error: diagnostic,
        message: diagnostic.message
      });
      throw diagnostic;
    }
  };

  const login = async () => {
    try {
      await client.login(token);
      await ready;
      const avatarSync = await syncDiscordBotAvatar({
        client,
        identity: botIdentity,
        mode: avatarMode,
        logger
      }).catch((error) => {
        logger?.warn?.("Portal Discord default avatar sync failed.", {error});
        return {
          status: "failed",
          identity: botIdentity?.id || "noona",
          reason: describeError(error)
        };
      });
      onRuntimeEvent?.({
        type: "avatar-sync",
        at: new Date().toISOString(),
        ...avatarSync
      });
      return registerCommands();
    } catch (error) {
      readyReject?.(error);
      const diagnostic = error instanceof Error && /^Discord command registration failed:/i.test(error.message)
        ? error
        : createDiagnosticError("Discord login failed", error);
      diagnostic.portalClient = client;
      onRuntimeEvent?.({
        type: "login-error",
        error: diagnostic,
        message: diagnostic.message
      });
      throw diagnostic;
    }
  };

  const fetchChannel = async (channelId, {cache = false} = {}) => {
    if (!channelId) {
      throw new Error("Discord channel id is required.");
    }
    await ready;
    return client.channels.fetch(channelId, {cache});
  };

  const sendChannelMessage = async (channelId, payload) => {
    const channel = await fetchChannel(channelId);
    return channel.send(typeof payload === "string" ? {content: payload} : payload);
  };

  const sendDirectMessage = async (userId, payload) => {
    if (!userId) {
      throw new Error("Discord user id is required.");
    }
    await ready;
    const user = await client.users.fetch(userId, {cache: false});
    return user.send(typeof payload === "string" ? {content: payload} : payload);
  };

  const destroy = () => {
    if (!readySettled) {
      readyReject(new Error("Discord client was destroyed before it became ready."));
    }
    client.destroy?.();
  };

  const services = {
    client,
    login,
    registerCommands,
    sendChannelMessage,
    async fetchChannelMessage(channelId, messageId) {
      const channel = await fetchChannel(channelId);
      return channel.messages.fetch(messageId);
    },
    async reconcileChannelMessage(channelId, {nonce, attemptedAt, payload, marker}) {
      const channel = await fetchChannel(channelId);
      const start = Date.parse(attemptedAt);
      if (!Number.isFinite(start)) return null;
      const signature = embed => JSON.stringify([embed?.title || "", embed?.url || "", embed?.description || "", embed?.fields || []]);
      const expected = signature(payload.embeds?.[0]);
      const matches = []; let before;
      for (let page = 0; page < 10; page++) {
        const messages = await channel.messages.fetch({limit: 100, ...(before ? {before} : {}), cache: false});
        const rows = [...messages.values()];
        for (const message of rows) {
          if (message.author?.id !== client.user?.id || message.createdTimestamp < start - 1000 || message.createdTimestamp > start + 120000) continue;
          const embed = message.embeds?.[0]?.toJSON?.() || message.embeds?.[0];
          if (String(message.nonce || "") === nonce || (marker ? embed?.footer?.text === marker : signature(embed) === expected)) matches.push(message);
        }
        if (!rows.length || rows.some(m => m.createdTimestamp < start - 1000) || rows.length < 100) return matches.length === 1 ? matches[0] : null;
        before = rows.reduce((oldest, message) => BigInt(message.id) < BigInt(oldest) ? message.id : oldest, rows[0].id);
      }
      return null; // A truncated history never establishes that an ambiguous send was absent.
    },
    sendDirectMessage,
    async reconcileDirectMessage(userId, options) {
      const user = await client.users.fetch(userId), channel = await user.createDM();
      return services.reconcileChannelMessage(channel.id, options);
    },
    async fetchDirectMessage(channelId, messageId) {
      const channel = await fetchChannel(channelId, {cache: true});
      return channel.messages.fetch(messageId);
    },
    waitUntilReady: () => ready,
    requestedIntents,
    requestedPartials,
    guildMemberEventsEnabled: enableGuildMemberEvents,
    destroy
  };
  return services;
};
