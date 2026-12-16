/**
 * Apply guild and per-command role gates using the live brokered Portal
 * Discord settings.
 */

const normalizeString = (value) => typeof value === "string" ? value.trim() : "";

const resolveGuildId = (interaction) =>
  interaction?.guildId
  ?? interaction?.guild?.id
  ?? interaction?.member?.guild?.id
  ?? null;

const hasRoleInCollection = (collection, roleId) => {
  if (!collection || !roleId) {
    return false;
  }
  if (typeof collection.has === "function") {
    try {
      return collection.has(roleId);
    } catch {
      return false;
    }
  }
  if (typeof collection.get === "function") {
    try {
      return collection.get(roleId) != null;
    } catch {
      return false;
    }
  }
  if (Array.isArray(collection)) {
    return collection.includes(roleId);
  }
  if (collection instanceof Set || collection instanceof Map) {
    return collection.has(roleId);
  }
  if (typeof collection === "object") {
    return Object.hasOwn(collection, roleId);
  }
  return false;
};

const memberHasRole = (member, roleId) => {
  if (!roleId) {
    return true;
  }
  if (!member) {
    return false;
  }
  const sources = [];
  if (member.roles) {
    sources.push(member.roles);
    if (member.roles.cache) {
      sources.push(member.roles.cache);
    }
  }
  if (Array.isArray(member?._roles)) {
    sources.push(member._roles);
  }
  sources.push(member);
  return sources.some((source) => hasRoleInCollection(source, roleId));
};

const resolveUserId = (interaction) =>
  interaction?.user?.id
  ?? interaction?.member?.user?.id
  ?? null;

/**
 * Create Portal's settings-backed Discord role manager.
 *
 * @param {{getSettings: () => {guildId?: string, superuserId?: string, commands?: Record<string, {enabled?: boolean, roleId?: string}>}}} options
 * @returns {{checkAccess: (interaction: any, commandName: string, command?: any) => {allowed: boolean, message?: string, reason?: string}}}
 */
export const createRoleManager = ({getSettings, getCommandSettings, staffOnly = false}) => ({
  checkAccess(interaction, commandName, command = {}) {
    const settings = typeof getSettings === "function" ? (getSettings() || {}) : {};
    const commandSettings = typeof getCommandSettings === "function"
      ? (getCommandSettings(settings, commandName) || {})
      : settings?.commands?.[commandName] || {};
    if (commandSettings.enabled === false) {
      return {
        allowed: false,
        reason: "disabled",
        message: "This command is currently disabled."
      };
    }

    const isDirectMessage = !resolveGuildId(interaction);
    if (command?.access?.dmOnly && !isDirectMessage) {
      return {
        allowed: false,
        reason: "dm",
        message: "This command only works in a direct message with the configured Discord bot."
      };
    }

    if (command?.access?.ownerOnly) {
      const requiredOwnerId = normalizeString(settings?.superuserId);
      if (!requiredOwnerId || resolveUserId(interaction) !== requiredOwnerId) {
        return {
          allowed: false,
          reason: "owner",
          message: "This command is restricted to the configured Scriptarr owner."
        };
      }
    }

    if (command?.access?.dmOnly) {
      return {
        allowed: true,
        requiredGuildId: "",
        requiredRoleId: ""
      };
    }

    const requiredGuildId = normalizeString(settings?.guildId);
    if (requiredGuildId && resolveGuildId(interaction) !== requiredGuildId) {
      return {
        allowed: false,
        reason: "guild",
        message: "This command can only be used inside the configured Discord server."
      };
    }

    const reviewFlag = commandName === "strike" && interaction.options?.getSubcommand?.(false) === "flag"
      && (settings.appa?.moderation?.staffRoleIds || []).some(id => memberHasRole(interaction.member, id));
    if (staffOnly && !reviewFlag && resolveUserId(interaction) !== settings.superuserId && !(settings.appa?.adminRoleIds || []).some(id => memberHasRole(interaction.member, id))) return {allowed: false, reason: "role", message: "Appa is restricted to Pax-Kun staff."};
    const staffCommands = ["ding", "status", "discord", "ingest"];
    const staffRoleIds = settings.appa?.adminRoleIds || [];
    if (staffRoleIds.length && staffCommands.includes(commandName)) {
      const allowed = resolveUserId(interaction) === settings.superuserId || staffRoleIds.some(id => memberHasRole(interaction.member, id));
      return allowed ? {allowed: true} : {allowed: false, reason: "role", message: "Appa is restricted to Pax-Kun staff."};
    }
    const triviaAction = commandName === "trivia" ? interaction.options?.getSubcommand?.(false) : "";
    if (["start", "stop"].includes(triviaAction) && !staffRoleIds.some(id => memberHasRole(interaction.member, id)) && resolveUserId(interaction) !== settings.superuserId
      && (!settings.trivia?.adminRoleId || !memberHasRole(interaction.member, settings.trivia.adminRoleId))) {
      return {allowed: false, reason: "role", message: "Only the owner or trivia administrators can start or stop rounds."};
    }
    const requiredRoleId = ["help", "trivia"].includes(commandName) ? "" : normalizeString(commandSettings.roleId);
    if (requiredRoleId && !memberHasRole(interaction?.member, requiredRoleId)) {
      return {
        allowed: false,
        reason: "role",
        message: "You do not have permission to use this command."
      };
    }

    return {
      allowed: true,
      requiredGuildId,
      requiredRoleId
    };
  }
});

export default createRoleManager;
