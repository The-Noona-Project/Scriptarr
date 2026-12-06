import assert from "node:assert/strict";
import test from "node:test";

import {
  buildDiscordCommandRows,
  normalizeDiscordSettings
} from "../apps/admin-next/lib/adminDiscord.js";

test("discord settings helper preserves notification channel and command role rules", () => {
  const settings = normalizeDiscordSettings({
    guildId: " guild ",
    notifications: {
      releaseChannelId: " release-channel ",
      updateChannelId: " updates-channel ",
      readerActionsEnabled: true,
      notificationRoleChannelId: " roles-channel ",
      notificationRoleMessageId: " panel ",
      notificationRoleIdsByLibraryType: {OEL: "oel-role"},
      notificationRolesEnabledAt: "2026-11-29T00:00:00Z",
      releaseChannelIdsByLibraryType: {
        Manga: " manga-channel ",
        webtoon: "",
        "Man Hwa": " manhwa-channel "
      }
    },
    noonaChat: {
      enabled: true,
      allowedChannelIds: [" general ", "", "trivia"],
      memoryEnabled: false,
      publicReplies: false,
      proposalMode: "off"
    },
    commands: {
      request: {enabled: false, roleId: "role-1"},
      downloadall: {enabled: true, roleId: "ignored"}
    }
  });

  assert.equal(settings.guildId, "guild");
  assert.equal(settings.notifications.releaseChannelId, "release-channel");
  assert.equal(settings.notifications.updateChannelId, "updates-channel");
  assert.equal(settings.notifications.readerActionsEnabled, true);
  assert.equal(settings.notifications.notificationRoleChannelId, "roles-channel");
  assert.equal(settings.notifications.notificationRoleMessageId, "panel");
  assert.deepEqual(settings.notifications.notificationRoleIdsByLibraryType, {oel: "oel-role"});
  assert.equal(settings.notifications.notificationRolesEnabledAt, "2026-11-29T00:00:00Z");
  assert.deepEqual(settings.notifications.releaseChannelIdsByLibraryType, {
    manga: "manga-channel",
    "man-hwa": "manhwa-channel"
  });
  assert.equal(settings.noonaChat.enabled, true);
  assert.deepEqual(settings.noonaChat.allowedChannelIds, ["general", "trivia"]);
  assert.equal(settings.noonaChat.memoryEnabled, false);
  assert.equal(settings.noonaChat.publicReplies, true);
  assert.equal(settings.noonaChat.proposalMode, "off");
  assert.equal(settings.commands.request.enabled, false);
  assert.equal(settings.commands.downloadall.roleId, "");
});

test("discord command rows merge runtime inventory with draft settings", () => {
  const settings = normalizeDiscordSettings({
    commands: {
      request: {enabled: true, roleId: "role-1"},
      chat: {enabled: true, roleId: "legacy-chat-role"}
    }
  });
  const rows = buildDiscordCommandRows(settings, [{id: "request", description: "Requests"}], [{
    name: "request",
    label: "/request",
    registered: true,
    status: "Registered",
    roleManaged: true
  }, {
    name: "chat",
    label: "/chat",
    registered: true,
    status: "Registered",
    roleManaged: true
  }]);
  const request = rows.find((row) => row.id === "request");
  const chat = rows.find((row) => row.id === "chat");

  assert.equal(request.registered, true);
  assert.equal(request.roleId, "role-1");
  assert.equal(request.description, "Requests");
  assert.equal(chat.roleManaged, false);
  assert.equal(chat.roleId, "");
});

test("discord settings helper preserves Appa command gates and split ownership", () => {
  const settings = normalizeDiscordSettings({
    appa: {
      enabled: true,
      adminMentionChannelIds: [" admins ", "", "ops"],
      reviewEnabled: false,
      correctionMode: "off",
      commands: {
        status: {enabled: false, roleId: "role-appa-status"},
        trivia: {enabled: true, roleId: "role-appa-trivia"},
        downloadall: {enabled: true, roleId: "ignored"}
      }
    },
    commands: {
      trivia: {enabled: false, roleId: "role-noona-trivia"}
    }
  });
  const rows = buildDiscordCommandRows(settings, [{
    id: "trivia",
    name: "trivia",
    label: "/trivia",
    splitOwner: "both",
    roleManaged: true,
    appaRoleId: "runtime-appa-role"
  }, {
    id: "status",
    name: "status",
    label: "/status",
    splitOwner: "appa",
    roleManaged: true
  }], []);
  const trivia = rows.find((row) => row.id === "trivia");
  const status = rows.find((row) => row.id === "status");

  assert.equal(settings.appa.enabled, true);
  assert.deepEqual(settings.appa.adminMentionChannelIds, ["admins", "ops"]);
  assert.equal(settings.appa.reviewEnabled, false);
  assert.equal(settings.appa.commands.downloadall.roleId, "");
  assert.equal(trivia.owner, "both");
  assert.equal(trivia.enabled, false);
  assert.equal(trivia.appaEnabled, true);
  assert.equal(trivia.roleId, "role-noona-trivia");
  assert.equal(trivia.appaRoleId, "role-appa-trivia");
  assert.equal(status.owner, "appa");
  assert.equal(status.appaEnabled, false);
  assert.equal(status.appaRoleId, "role-appa-status");
});


test("Discord drafts retain Reader activation and separate trivia roles/modes", () => {
  const settings = normalizeDiscordSettings({onboarding: {autoReaderRoleEnabled: true, readerRoleId: "reader", readerRoleEnabledAt: "2026-12-01T00:00:00Z"}, trivia: {modes: ["cover", "choice"], alertRoleId: "alerts", adminRoleId: "admins"}});
  assert.equal(settings.onboarding.autoReaderRoleEnabled, true);
  assert.equal(settings.onboarding.readerRoleEnabledAt, "2026-12-01T00:00:00Z");
  assert.deepEqual(settings.trivia.modes, ["cover", "choice"]);
  assert.equal(settings.trivia.adminRoleId, "admins"); assert.equal(settings.trivia.alertRoleId, "alerts");
  assert.equal(settings.trivia.roundDurationMinutes, 3); assert.deepEqual(settings.trivia.hintMinutes, [1, 2]);
  assert.equal(settings.trivia.leaderboardAfterRound, false);
});
