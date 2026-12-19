import {MAX_VISIBLE_RESULTS, REQUEST_SESSION_TTL_MS} from "../constants.mjs";
import {createSessionStore} from "../sessionStore.mjs";
import {
  buildEphemeralContent,
  ensureDiscordIdentity,
  handleSessionButton
} from "../commandHelpers.mjs";
import {normalizeString, sendInteractionReply, truncate} from "../utils.mjs";
import {createBrandNameGetter} from "../branding.mjs";

const option = (name, description, required = false) => ({
  type: 3,
  name,
  description,
  required
});

const normalizeArray = (value) => Array.isArray(value) ? value : [];
const normalizeObject = (value) =>
  value && typeof value === "object" && !Array.isArray(value) ? value : null;

const buildButtonRow = (buttons = []) => ({
  type: 1,
  components: buttons
});

const buildButton = ({customId, label, style = 2, disabled = false}) => ({
  type: 2,
  custom_id: customId,
  label,
  style,
  disabled
});

const normalizeMetadataResult = (entry = {}) => {
  const normalized = normalizeObject(entry) || {};
  return {
    provider: normalizeString(normalized.provider || normalized.providerId),
    providerName: normalizeString(normalized.providerName || normalized.provider),
    providerSeriesId: normalizeString(normalized.providerSeriesId || normalized.id),
    title: normalizeString(normalized.title || normalized.name, "Untitled"),
    summary: normalizeString(normalized.summary),
    aliases: normalizeArray(normalized.aliases),
    coverUrl: normalizeString(normalized.coverUrl),
    releaseLabel: normalizeString(normalized.releaseLabel),
    status: normalizeString(normalized.status),
    type: normalizeString(normalized.type, "manga"),
    work: normalized.work,
    url: normalizeString(normalized.url),
    tags: normalizeArray(normalized.tags)
  };
};

const buildMetadataPickerMessage = ({query, results, sessionId}) => {
  const visible = normalizeArray(results).slice(0, MAX_VISIBLE_RESULTS);
  const lines = visible.map((result, index) => {
    const aliases = result.aliases.length ? ` | ${truncate(result.aliases.join(", "), 42)}` : "";
    const release = result.releaseLabel ? ` | ${result.releaseLabel}` : "";
    return [String(index+1)+". "+truncate(result.title,90),result.type+release+aliases+(result.work?" · "+result.work.stage:"")].join(" · ");
  });
  const buttons = visible.map((result, index) => buildButton({
    customId: `portal:request-meta:${sessionId}:${index}`,
    label: `${index + 1}. ${truncate(result.title, 70)}`,
    style: 1
  }));
  return buildEphemeralContent(
    [
      `Pick the exact edition for "${query}":`,
      ...lines
    ].join("\n"),
    buttons.length ? [buildButtonRow(buttons)] : []
  );
};

const formatRequestResultMessage = (response, fallbackTitle, brandName = "Scriptarr") => {
  const payload = response?.payload || {};
  const title = normalizeString(payload.title, fallbackTitle || "Untitled");
  if (response?.ok) {
    return payload.status === "unavailable"
      ? `Saved **${title}** as **unavailable**. ${brandName} will keep re-checking for a source every 4 hours and DM you if one appears.`
      : `Request saved as **${normalizeString(payload.status, "pending")}** for **${title}**.`;
  }

  if (payload?.code === "REQUEST_ALREADY_IN_LIBRARY") {
    const link = normalizeString(payload.libraryTitle?.linkUrl);
    return link
      ? `**${normalizeString(payload.libraryTitle?.title, title)}** is already in the ${brandName} library.\nOpen it here: ${link}`
      : `${title} is already in the ${brandName} library.`;
  }

  if (payload?.code === "REQUEST_ALREADY_QUEUED") {
    return "**"+title+"** "+(payload.requestId?"was already requested.":"is already in the download queue.")+
      " · "+(payload.stage||"In progress")+(payload.libraryTitle?.linkUrl?"\n[Open title]("+payload.libraryTitle.linkUrl+")":"");
  }

  return payload?.error || "Unable to save that request right now.";
};

const finalizeDiscordRequest = async ({
  interaction,
  sage,
  query,
  notes,
  selectedMetadata,
  selectedDownload = null,
  brandName = "Scriptarr"
}) => {
  const identity = await ensureDiscordIdentity({
    sage,
    interactionOrMessage: interaction
  });
  if (!identity.ok) {
    await sendInteractionReply(interaction, {
      content: identity.payload?.error || "Unable to resolve your Discord identity.",
      ephemeral: true,
      components: []
    });
    return;
  }

  const response = await sage.createDiscordRequest({
    source: "discord",
    requestedBy: interaction.user?.id,
    discordUserId: interaction.user?.id,
    username: interaction.user?.globalName || interaction.user?.username || "Discord Reader",
    avatarUrl: interaction.user?.displayAvatarURL?.() || "",
    query,
    notes,
    title: normalizeString(selectedMetadata?.title, normalizeString(selectedDownload?.titleName)),
    requestType: normalizeString(selectedDownload?.requestType || selectedMetadata?.type, "manga"),
    selectedMetadata,
    ...(selectedDownload ? {selectedDownload} : {})
  });

  await sendInteractionReply(interaction, {
    content: formatRequestResultMessage(response, selectedMetadata?.title || selectedDownload?.titleName, brandName),
    ephemeral: true, allowedMentions:{parse:[]}, embeds:[],
    components: response.payload?.code==="REQUEST_ALREADY_QUEUED" && response.payload.requestId
      ? [buildButtonRow([buildButton({label:"Track request",style:1,customId:"review:track:"+response.payload.requestId})])] : []
  });
};

export const createRequestCommand = ({sage, getBrandName}) => {
  const metadataStore = createSessionStore({ttlMs: REQUEST_SESSION_TTL_MS});
  const brandName = createBrandNameGetter(getBrandName);

  return {
    definition: {
      name: "request",
      description: "Search metadata, pick the exact title, and create a moderated Scriptarr request.",
      options: [
        option("query", "Series title to request.", true),
        option("notes", "Optional request notes.", false)
      ]
    },
    async execute(interaction, fields) {
      if (!interaction.deferred) await interaction.deferReply?.({flags: 64});
      const query = normalizeString(fields?.query ?? interaction.options?.getString?.("query"));
      const notes = normalizeString(fields?.notes ?? interaction.options?.getString?.("notes"));
      if (!query) {
        await sendInteractionReply(interaction, {
          content: "Provide a title to request.",
          ephemeral: true
        });
        return;
      }

      const response = await sage.searchRequestMetadata(query);
      if (!response.ok) {
        await sendInteractionReply(interaction, {
          content: response.payload?.error || "Metadata search is unavailable right now.",
          ephemeral: true
        });
        return;
      }

      const library=normalizeArray(response.payload?.library).slice(0,3).map(t=>"• ["+truncate(t.title,65)+"]("+t.linkUrl+") · "+t.mediaType).join("\n");
      const existing=library?"**Already in the library**\n"+library+"\n\n":"";
      const results = normalizeArray(response.payload?.results || response.payload).map(normalizeMetadataResult)
        .filter((entry) => entry.provider && entry.providerSeriesId && entry.title);
      if (!results.length) {
        await sendInteractionReply(interaction, {
          content: existing || `No metadata matches were found for "${query}".`,
          ephemeral: true
        });
        return;
      }

      const sessionId = metadataStore.create({
        discordUserId: interaction.user?.id,
        query,
        notes,
        results
      });
      const picker=buildMetadataPickerMessage({query:truncate(query,140),results,sessionId});
      await sendInteractionReply(interaction,{...picker,content:(existing+picker.content).slice(0,1990),allowedMentions:{parse:[]}});
    },
    async handleComponent(interaction) {
      if(await handleSessionButton({interaction,prefix:"portal:request-confirm:",store:metadataStore,
        onSelect:async({session,choice})=>{
          if(session.consumed)return;
          session.consumed=true;
          await interaction.deferUpdate?.();
          if(choice.cancel)return sendInteractionReply(interaction,{ephemeral:true,content:"Cancelled. Nothing was submitted.",embeds:[],components:[]});
          await finalizeDiscordRequest({interaction,sage,query:session.query,notes:session.notes,selectedMetadata:choice,brandName:brandName()});
        }}))return true;
      const metadataHandled = await handleSessionButton({
        interaction,
        prefix: "portal:request-meta:",
        store: metadataStore,
        onSelect: async ({interaction: component, session, choice}) => {
          const selectedMetadata = normalizeMetadataResult(choice);
          if(choice.work){
            const payload={content:formatRequestResultMessage({ok:false,payload:choice.work},choice.title,brandName()),allowedMentions:{parse:[]},
              components:choice.work.requestId?[buildButtonRow([buildButton({customId:"review:track:"+choice.work.requestId,label:"Track request",style:1})])]:[]};
            if(component.update)await component.update(payload);
            else await sendInteractionReply(component,{...payload,ephemeral:true});
            return;
          }
          const id=metadataStore.create({...session,results:[selectedMetadata,{cancel:true}]});
          const embed={title:truncate(selectedMetadata.title,200),color:0xf7b34d,
            description:[selectedMetadata.type,selectedMetadata.releaseLabel].filter(Boolean).join(" · ")+"\nStaff will review this edition before it downloads."};
          if(/^https:\/\//.test(selectedMetadata.coverUrl))embed.thumbnail={url:selectedMetadata.coverUrl};
          const payload={content:"Request this edition?",embeds:[embed],allowedMentions:{parse:[]},components:[buildButtonRow([
            buildButton({label:"Confirm request",style:3,customId:"portal:request-confirm:"+id+":0"}),
            buildButton({label:"Cancel",customId:"portal:request-confirm:"+id+":1"})])]};
          if(component.update)await component.update(payload);
          else await sendInteractionReply(component,{...payload,ephemeral:true});
        }
      });
      if (metadataHandled) {
        return true;
      }

      return false;
    }
  };
};

export default createRequestCommand;
