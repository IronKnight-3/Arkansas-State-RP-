

// Ticket system — 5 types, dropdown-panel opening, private channels,
// claim-locks-sending with a request-to-speak override, staff-confirmed
// closing, transcripts (DB + log channel + optional DM), post-close
// feedback, and 3-day inactivity auto-close.
//
// Permission model on a ticket channel:
//   - @everyone: no access.
//   - Opener: always allowed to view + send (own member-level overwrite).
//   - Every role at-or-above the type's configured role (see "and above"
//     types below): allowed to view + send WHILE UNCLAIMED, so any
//     eligible staff member can jump in and claim it.
//   - Once claimed: every eligible role gets SendMessages explicitly
//     denied at the role level, and the claimer gets a member-level
//     SendMessages allow — which wins over the role-level deny, per
//     Discord's overwrite resolution order (member overwrites are
//     resolved last). Other staff can still see the channel, just not
//     type, until granted speaking rights.
//   - "Request to Speak": a muted-but-viewing staff member asks; the
//     claimer approves/denies via buttons; approval adds a member-level
//     SendMessages allow for that specific person.
const {
  ContainerBuilder, TextDisplayBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle,
  StringSelectMenuBuilder, ModalBuilder, TextInputBuilder, TextInputStyle,
  ChannelType, PermissionFlagsBits, MessageFlags, AttachmentBuilder, FileBuilder,
  MediaGalleryBuilder, MediaGalleryItemBuilder, SeparatorBuilder, SeparatorSpacingSize
} = require('discord.js');

const { join } = require('path');
const { existsSync } = require('fs');

const Ticket = require('../models/Ticket');
const TicketCounter = require('../models/TicketCounter');
const TicketBlacklist = require('../models/TicketBlacklist');
const Verification = require('../models/Verification');
const { buildRobloxProfileLink } = require('./erlcPunishments');
const { resolveRobloxId } = require('./erlc');

const PANEL_CHANNEL_ID = '1459609015809085492';
const TICKET_LOG_CHANNEL_ID = '1459609025783136393';
const MAX_OPEN_TICKETS_PER_USER = 2;
const AUTO_CLOSE_INACTIVITY_MS = 3 * 24 * 60 * 60 * 1000; // 3 days
const CLOSE_DELAY_MS = 10000; // channel is deleted this long after a confirmed close

// Banners are shipped as local files (assets/banners/), NOT as Discord CDN
// URLs. Discord attachment URLs carry a signed, expiring query string (the
// `ex=` param is a hex timestamp) and 404 within days; theyre also rejected
// outright with error 50035 "Not a well formed URL" if the signature is
// missing. Rather than chase expiries, both PNGs are attached on every panel
// build and referenced as attachment:// refs, so they never go dead.
//
// buildPanelContainer() returns BOTH the container and the attachment list
// still to be handed to channel.send() as `files` — the caller must spread
// them, e.g.:
//
//     const { container, files } = await buildPanelContainer(guild, client);
//     await channel.send({ components: [container], files, flags: MessageFlags.IsComponentsV2 });
//
// If the panel is blank, check assets/banners/ exists on disk and that the
// send call actually passes `files` — attachment:// refs resolve to nothing
// (and Discord 400s) when the files arent in the same request.
// New banner modules, added 2026-11-29. Same names as the CDN versions
// they replace, so nothing that imports them needs to change; drop this
// whole block if you reverted to signed URLs.
const PANEL_TOP_BANNER_FILE = join(__dirname, '..', 'assets', 'banners', 'top-assistance.png');
const PANEL_BOTTOM_BANNER_FILE = join(__dirname, '..', 'assets', 'banners', 'bottom-arkansas.png');
const PANEL_TOP_BANNER_NAME = 'top-assistance.png';
const PANEL_BOTTOM_BANNER_NAME = 'bottom-arkansas.png';
const PANEL_BANNER_SOURCE_CHANNEL_ID = '1459609025254527205';
const PANEL_BANNER_MESSAGE_ID = { top: 'REPLACE_WITH_TOP_BANNER_MESSAGE_ID', bottom: 'REPLACE_WITH_BOTTOM_BANNER_MESSAGE_ID' };
const BANNER_CACHE_TTL_MS = 10 * 60 * 1000;
const bannerCache = new Map();

// Swap point. Delete this one line and buildPanelContainer goes back to the
// shipped attachment files instantly.
const USE_CDN_BANNERS = true;

// Signed Discord CDN URLs, used only when USE_CDN_BANNERS is true. They
// expire (the `ex=` param is a hex timestamp), after which the panel still
// posts but both banners render blank — re-copy the links from Discord and
// replace them here, or drop the flag line to use the shipped files.
const PANEL_TOP_BANNER_URL = 'https://cdn.discordapp.com/attachments/1459609025254527205/1576575038273093712/Arkansas-game-proof.png?ex=6b0d6b6c&is=6b0c19ec&hm=1029d447866b3b196a714039dfa5b8212668a1a6fc643d03df758a4a55ddea19&';
const PANEL_BOTTOM_BANNER_URL = 'https://cdn.discordapp.com/attachments/1459609025254527205/1576582919118655709/Arkansas-footer.png?ex=6b0d72c3&is=6b0c2143&hm=cb41bdd6a8bfbe281e2c4567ea2fc7b3f039b3630223dda25c86ba5814c9545c';

// NOTE: the opening-message content and the panel message content below
// are placeholder Components V2 containers — swap buildOpeningContainer's
// and the panel container's content once the actual JSON is provided. The
// select menu / button wiring around them doesn't need to change.
const TICKET_TYPES = {
  general: {
    label: 'General Support',
    emoji: '<:cmgt:1516048706707914903>',
    description: 'General support for everyday questions',
    categoryId: '1459609024507940971',
    roleId: '1482029595703378031',
    andAbove: true,
    namePrefix: 'general',
    aiFirst: true // AI assistant attempts to answer before staff are pinged — see utils/ticketAi.js
  },
  highrank: {
    label: 'High Rank Support',
    emoji: '<:staff:1535976101682090005>',
    description: 'Report Staff here appeal moderation actions and more.',
    categoryId: '1459609024507940970',
    roleId: '1482033963781325002',
    andAbove: true,
    namePrefix: 'highrank'
  },
  partnership: {
    label: 'Partnership Requests',
    emoji: '<:partnerships:1516048354449031281>',
    description: 'Request to partner with Arkansas State Roleplay.',
    categoryId: '1482034836838420683',
    roleId: '1482026339790754085',
    andAbove: false,
    namePrefix: 'partner'
  },
  management: {
    label: 'Management Support',
    emoji: '<:shield1:1515840442023805089>',
    description: 'Reporting High Ranks, important questions and reporting Bugs',
    categoryId: '1459609024507940967',
    roleId: '1482035269480747250',
    andAbove: true,
    namePrefix: 'management'
  },
  directive: {
    label: 'Directive Support',
    emoji: '<:directive:1516048006699548794>',
    description: 'Highest form of Support you can get, emergencies only.',
    categoryId: '1482032532445986926',
    roleId: '1482023429719724225',
    andAbove: true,
    namePrefix: 'directive'
  }
};

// In-memory set of channel IDs for currently open/claimed tickets, so the
// messageCreate listener can cheaply check "is this a ticket channel"
// without a DB round-trip on every single message in the server. Loaded
// once at startup (see loadActiveTicketChannels) and kept in sync on
// open/close.
const activeTicketChannelIds = new Set();

function isTicketChannel(channelId) {
  return activeTicketChannelIds.has(channelId);
}

async function loadActiveTicketChannels(guildId) {
  const open = await Ticket.find({ guildId, status: { $in: ['open', 'claimed'] } }, 'channelId');
  activeTicketChannelIds.clear();
  for (const t of open) activeTicketChannelIds.add(t.channelId);
  console.log(`[Tickets] Loaded ${activeTicketChannelIds.size} active ticket channel(s) into memory.`);
}

async function bumpActivity(guildId, channelId) {
  if (!isTicketChannel(channelId)) return;
  await Ticket.updateOne(
    { guildId, channelId, status: { $in: ['open', 'claimed'] } },
    { $set: { lastActivityAt: new Date() } }
  ).catch(err => console.error('[Tickets] Failed to bump activity timestamp:', err.message));
}

function slugify(str) {
  return (str || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'user';
}

function buildChannelName(prefix, username, number) {
  return `${prefix}-${slugify(username)}-${String(number).padStart(4, '0')}`;
}

async function getNextTicketNumber(guildId) {
  const counter = await TicketCounter.findOneAndUpdate(
    { guildId },
    { $inc: { seq: 1 } },
    { upsert: true, new: true }
  );
  return counter.seq;
}

/** Every role ID that should have staff access for this ticket type — just the one role for non-hierarchical types, or every role at-or-above its position otherwise. */
function getEligibleRoleIds(guild, typeKey) {
  const type = TICKET_TYPES[typeKey];
  if (!type) return [];
  if (!type.andAbove) return [type.roleId];

  const baseRole = guild.roles.cache.get(type.roleId);
  if (!baseRole) return [type.roleId];

  return guild.roles.cache
    .filter(r => r.id !== guild.id && r.position >= baseRole.position)
    .map(r => r.id);
}

function hasTicketAccess(member, typeKey) {
  if (member.id === member.guild.ownerId) return true;
  const type = TICKET_TYPES[typeKey];
  if (!type) return false;
  if (!type.andAbove) return member.roles.cache.has(type.roleId);

  const role = member.guild.roles.cache.get(type.roleId);
  if (!role) return false;
  return member.roles.highest.position >= role.position;
}

function parseEmojiTag(tag) {
  const match = (tag || '').match(/^<(a)?:([a-zA-Z0-9_]+):(\d+)>$/);
  if (!match) return undefined;
  return { animated: !!match[1], name: match[2], id: match[3] };
}

function buildTicketSelectMenu() {
  return new StringSelectMenuBuilder()
    .setCustomId('ticket_panel_select')
    .setPlaceholder('Select a ticket type...')
    .addOptions(Object.entries(TICKET_TYPES).map(([key, type]) => ({
      label: type.label,
      description: type.description,
      value: key,
      emoji: parseEmojiTag(type.emoji)
    })));
}

/**
 * The two banner attachments, built fresh on every panel send. Empty in
 * CDN mode (the URLs point at Discord directly, nothing to attach).
 */
function buildPanelBannerFiles() {
  return [
    new AttachmentBuilder(PANEL_TOP_BANNER_FILE, { name: PANEL_TOP_BANNER_NAME }),
    new AttachmentBuilder(PANEL_BOTTOM_BANNER_FILE, { name: PANEL_BOTTOM_BANNER_NAME })
  ];
}

/**
 * The support hub panel — built to match the JSON layout provided: top
 * banner, welcome text, a divider, a support-info breakdown of all 5
 * ticket types, the type-select dropdown, a divider, guidelines, a
 * divider, and a bottom banner. The dropdown itself is always rebuilt via
 * buildTicketSelectMenu() (real customId + real options) rather than
 * whatever placeholder select was in the source JSON.
 *
 * `client` is accepted for call-site compatibility but no longer used —
 * banners come from disk now, so nothing needs fetching.
 *
 * Returns { container, files }: the caller MUST pass `files` to
 * channel.send() alongside the container, or the attachment:// refs
 * resolve to nothing and Discord rejects the message.
 */
async function buildPanelContainer(guild) {
  const { getTemplate } = require('./guildConfig');
  const { applyTemplateVars } = require('./templates');
  const t = (await getTemplate(guild?.id, 'ticketPanel')) || {};
  const v = text => applyTemplateVars(text, guild);

  // NOTE: the ticketPanel template's `topBannerUrl` (if set) still wins
  // over the shipped file, exactly as before — a stale value there is the
  // first thing to check if a /ticket panel run ignores the new banner.
  let topBannerUrl;
  let bottomBannerUrl;
  let bannerFiles;

  if (USE_CDN_BANNERS) {
    // The template's topBannerUrl still wins for the top slot in both
    // modes; the bottom slot is never overridable.
    topBannerUrl = t.topBannerUrl || await resolveBannerUrl('top', PANEL_TOP_BANNER_URL);
    bottomBannerUrl = await resolveBannerUrl('bottom', PANEL_BOTTOM_BANNER_URL);
    bannerFiles = [];
  } else {
    topBannerUrl = t.topBannerUrl || `attachment://${PANEL_TOP_BANNER_NAME}`;
    bottomBannerUrl = `attachment://${PANEL_BOTTOM_BANNER_NAME}`;
    bannerFiles = buildPanelBannerFiles();
  }

  const container = new ContainerBuilder()
    .addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems(new MediaGalleryItemBuilder().setURL(topBannerUrl))
    )
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(
      `${v(t.heading)}\n\n${v(t.welcomeText)}`
    ))
    .addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true))
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(
      `### Support Info: \n\n` +
      `> ${'<:divider_White:1482034782891147435>'.repeat(15)}\n` +
      v(t.supportInfoText)
    ))
    .addActionRowComponents(new ActionRowBuilder().addComponents(buildTicketSelectMenu()))
    .addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true))
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(
      `### Support Guidelines: \n${v(t.guidelinesText)}`
    ))
    .addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true))
    .addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems(new MediaGalleryItemBuilder().setURL(bottomBannerUrl))
    );

  return { container, files: bannerFiles };
}

if (!USE_CDN_BANNERS) {
  for (const file of [PANEL_TOP_BANNER_FILE, PANEL_BOTTOM_BANNER_FILE]) {
    if (!existsSync(file)) console.error(`[Tickets] Missing banner file: ${file} — the panel will fail to send.`);
  }
}

function buildOpenModal(typeKey) {
  const type = TICKET_TYPES[typeKey];
  const modal = new ModalBuilder().setCustomId(`ticket_openmodal_${typeKey}`).setTitle(type.label.slice(0, 45));

  if (typeKey === 'partnership') {
    const adInput = new TextInputBuilder()
      .setCustomId('advertisement')
      .setLabel("Your server's advertisement")
      .setStyle(TextInputStyle.Paragraph)
      .setRequired(true)
      .setMaxLength(1000);
    const countInput = new TextInputBuilder()
      .setCustomId('memberCount')
      .setLabel("Your server's member count")
      .setStyle(TextInputStyle.Short)
      .setRequired(true)
      .setMaxLength(20);
    modal.addComponents(
      new ActionRowBuilder().addComponents(adInput),
      new ActionRowBuilder().addComponents(countInput)
    );
  } else {
    const descInput = new TextInputBuilder()
      .setCustomId('description')
      .setLabel('Briefly describe your issue')
      .setStyle(TextInputStyle.Paragraph)
      .setRequired(true)
      .setMaxLength(1000);
    modal.addComponents(new ActionRowBuilder().addComponents(descInput));
  }

  return modal;
}

function buildStatusLine(ticket) {
  if (ticket.status === 'claimed') return `<a:checkmark:1482036290022015014> **Claimed by <@${ticket.claimedBy}>**`;
  const type = TICKET_TYPES[ticket.typeKey];
  return `${type?.emoji || ''} **Awaiting claim**`;
}

/**
 * The message posted inside a new ticket channel — built to match the
 * provided JSON: title + "CC:" mention line (this is what actually pings
 * the opener and support role — see allowedMentions on the send call in
 * openTicket), a thank-you line, an Information section (Roblox account,
 * opener, and the modal answer(s)), a static guidelines block, a live
 * status line, and the control buttons — all nested inside this one
 * container rather than as separate top-level components, so claim/unclaim
 * can update everything in place via refreshOpeningMessage() without ever
 * posting a second message.
 */
function buildOpeningContainer(ticket, member, type, robloxLine) {
  const inquiryLines = ticket.ticketPurpose
    ? `> - <:folder:1509564562322751719> Purpose: ${ticket.ticketPurpose}`
    : ticket.restrictedOpener
    ? `> - <:folder:1509564562322751719> Investigation: ${ticket.modalAnswers.description}`
    : ticket.typeKey === 'partnership'
    ? `> - <:folder:1509564562322751719> Advertisement: ${ticket.modalAnswers.advertisement}\n> - Member Count: ${ticket.modalAnswers.memberCount}`
    : `> - <:folder:1509564562322751719> Inquiry: ${ticket.modalAnswers.description}`;

  // AI-first types (General Support) hold off pinging the support role
  // here — the AI gets first crack at it (see utils/ticketAi.js), and the
  // role only gets pinged if that doesn't resolve things. Everything else
  // pings immediately like normal.
  const ccLine = type.aiFirst
    ? `-# CC: <@${member.id}>\n\n`
    : `-# CC: <@${member.id}> | <@&${type.roleId}>\n\n`;

  const container = new ContainerBuilder()
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(
      `## ${type.label}\n` +
      ccLine +
      (ticket.ticketPurpose
        ? `> <@${member.id}>, this private application support ticket is shared with the reviewer. Only staff can close it.`
        : ticket.restrictedOpener
        ? `> A staff investigation (Case #${ticket.infractionCase}) has been opened for <@${member.id}>. Please discuss anything regarding it here and remain respectful. Only staff can close this ticket.`
        : `> Thank you <@${member.id}> for reaching out to our support team! Please be patient while our staff is responding.`)
    ))
    .addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true))
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(
      `### Information:\n` +
      `> - <:roblox:1509564878560690356> Roblox account: ${robloxLine}\n` +
      `> - <:members:1509563971190001764> Opened by: <@${member.id}>\n` +
      inquiryLines
    ))
    .addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true))
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(
      `**Ticket guidelines:**\n-# Violating these guidelines will lead to your ticket being closed.\n- Do not ping Staff\n- Be patient\n- Remain active within the ticket`
    ))
    .addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true))
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(buildStatusLine(ticket)));

  for (const row of buildControlRows(ticket)) {
    container.addActionRowComponents(row);
  }

  return container;
}

/**
 * The control row for the ticket's current state. Unclaimed: Claim /
 * Close / Close request. Claimed: Unclaim (same slot, same emoji, swapped
 * label) / Request to Speak / Close / Close request. "Close request" is a
 * staff action — it opens the same scheduled-close flow as
 * /ticket closerequest, not something the opener triggers.
 */
function buildControlRows(ticket) {
  const rows = [];

  if (ticket.status === 'open') {
    rows.push(new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`ticket_claim_${ticket._id}`).setLabel('Claim').setStyle(ButtonStyle.Success).setEmoji({ id: '1515840442023805089', name: 'shield1' }),
      new ButtonBuilder().setCustomId(`ticket_close_${ticket._id}`).setLabel('Close').setStyle(ButtonStyle.Danger).setEmoji({ id: '1515840428996562946', name: 'document' }),
      new ButtonBuilder().setCustomId(`ticket_reqclose_${ticket._id}`).setLabel('Close request').setStyle(ButtonStyle.Secondary).setEmoji({ id: '1509564562322751719', name: 'folder' })
    ));
  } else if (ticket.status === 'claimed') {
    rows.push(new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`ticket_unclaim_${ticket._id}`).setLabel('Unclaim').setStyle(ButtonStyle.Secondary).setEmoji({ id: '1515840442023805089', name: 'shield1' }),
      new ButtonBuilder().setCustomId(`ticket_speak_${ticket._id}`).setLabel('Request to Speak').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId(`ticket_close_${ticket._id}`).setLabel('Close').setStyle(ButtonStyle.Danger).setEmoji({ id: '1515840428996562946', name: 'document' }),
      new ButtonBuilder().setCustomId(`ticket_reqclose_${ticket._id}`).setLabel('Close request').setStyle(ButtonStyle.Secondary).setEmoji({ id: '1509564562322751719', name: 'folder' })
    ));
  }

  return rows;
}

/**
 * Edits the original opening message in place — swaps out the trailing
 * status TextDisplay + action row(s) for fresh ones matching current
 * ticket state. Works from the message's raw component JSON (rather than
 * rebuilding buildOpeningContainer from scratch) so claim/unclaim doesn't
 * need to re-fetch the opener's member object or re-resolve their Roblox
 * account on every click.
 */
async function refreshOpeningMessage(guild, ticket) {
  try {
    if (!ticket.openingMessageId) {
      console.error(`[Tickets] refreshOpeningMessage: ticket #${ticket.ticketNumber} has no openingMessageId saved — cannot update it. This means the original channel.send() in openTicket either failed or never persisted the message ID.`);
      return;
    }

    const channel = await guild.channels.fetch(ticket.channelId).catch(err => {
      console.error(`[Tickets] refreshOpeningMessage: failed to fetch channel ${ticket.channelId} for ticket #${ticket.ticketNumber}:`, err.message);
      return null;
    });
    if (!channel) return;

    const message = await channel.messages.fetch(ticket.openingMessageId).catch(err => {
      console.error(`[Tickets] refreshOpeningMessage: failed to fetch message ${ticket.openingMessageId} for ticket #${ticket.ticketNumber}:`, err.message);
      return null;
    });
    if (!message) return;

    const containerComponent = message.components?.[0];
    if (!containerComponent || containerComponent.type !== 17) {
      console.error(`[Tickets] refreshOpeningMessage: opening message for ticket #${ticket.ticketNumber} doesn't have a Container as its first component (got type ${containerComponent?.type ?? 'undefined'}) — cannot update it.`);
      return;
    }

    // message.components holds discord.js Component *class instances*, not
    // plain objects — their own enumerable properties are `.data`/
    // `.components`, not the flat API shape (type, accent_color, ...). Call
    // .toJSON() first (which recurses into every child) to get real plain
    // JSON to manipulate; spreading the instance directly would silently
    // produce a malformed component missing its own `type` field.
    const raw = containerComponent.toJSON();
    const children = [...(raw.components || [])];
    while (children.length && children[children.length - 1].type === 1) children.pop(); // drop old action row(s)
    if (children.length && children[children.length - 1].type === 10) children.pop(); // drop old status line

    children.push({ type: 10, content: buildStatusLine(ticket) });
    const freshRows = buildControlRows(ticket).map(r => r.toJSON());

    const updatedContainer = { ...raw, components: [...children, ...freshRows] };
    await message.edit({ components: [updatedContainer], flags: MessageFlags.IsComponentsV2 }).catch(err => {
      console.error(`[Tickets] refreshOpeningMessage: message.edit() failed for ticket #${ticket.ticketNumber}:`, err);
    });
  } catch (err) {
    console.error(`[Tickets] refreshOpeningMessage: unexpected fault for ticket #${ticket.ticketNumber}:`, err);
  }
}

/**
 * Banner resolver, CDN mode only. The constants above are absolute signed
 * URLs, so there is nothing to look up — this just hands the right one
 * back. Deliberately takes no `guild` and no `client`: two earlier
 * revisions shuffled the arity and broke every call site, so the
 * signature is pinned at (which, fallback) and nothing else.
 */
async function resolveBannerUrl(which, fallback) {
  return which === 'top' ? PANEL_TOP_BANNER_URL : fallback;
}

async function buildBaseOverwrites(guild, typeKey, openerId) {
  const eligibleRoleIds = getEligibleRoleIds(guild, typeKey);
  const overwrites = [
    { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
    { id: openerId, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.AttachFiles] }
  ];

  // Explicit overwrite for the bot itself — claim/unclaim/close all rely
  // on the bot being able to fetch and edit its own opening message,
  // which shouldn't be left to depend on whatever the bot's role happens
  // to have at the guild level.
  if (guild.members.me) {
    overwrites.push({
      id: guild.members.me.id,
      allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.ManageMessages, PermissionFlagsBits.AttachFiles]
    });
  }

  for (const roleId of eligibleRoleIds) {
    overwrites.push({ id: roleId, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.AttachFiles] });
  }

  return overwrites;
}

async function logTicketEvent(guild, eventLabel, ticket, actor, { useStoredChannelName = false } = {}) {
  const channel = await guild.channels.fetch(TICKET_LOG_CHANNEL_ID).catch(err => {
    console.error('[Tickets] Failed to fetch ticket log channel:', err.message);
    return null;
  });
  if (!channel) return;

  // `actor` is sometimes a full GuildMember (already has .user.tag) and
  // sometimes just a plain { id } — resolve to a real name either way
  // rather than falling back to mention syntax.
  const actorName = actor.user?.tag || (await guild.members.fetch(actor.id).catch(() => null))?.user?.tag || actor.id;

  const type = TICKET_TYPES[ticket.typeKey];
  // Ratings arrive via a DM button the opener can click whenever — often
  // long after the ticket's channel has already been deleted on close —
  // so a <#id> mention would just render as a dead/unknown-channel link.
  // Use the name captured at creation time instead for those. Every other
  // event (opened/claimed/unclaimed/escalated) happens while the channel
  // still exists, so a live clickable mention is more useful there.
  const channelLabel = useStoredChannelName
    ? (ticket.channelName ? `#${ticket.channelName}` : `channel ${ticket.channelId}`)
    : `<#${ticket.channelId}>`;
  const container = new ContainerBuilder()
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(
      `${type?.emoji || ''} Ticket **#${ticket.ticketNumber}** ${eventLabel} by ${actorName} — ${channelLabel}`
    ));

  await channel.send({ components: [container], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } })
    .catch(err => console.error('[Tickets] Failed to post ticket event log:', err.message));
}

async function openTicket(guild, member, typeKey, modalAnswers, options = {}) {
  // options (used by the staff investigation system):
  //   bypassLimits     - skip the ticket blacklist and max-open-tickets checks
  //   restrictedOpener - opener cannot close/control the ticket
  //   extraViewerIds   - additional users who can see and talk in the channel
  //   infractionCase   - the infraction case number this ticket belongs to
  //   ticketPurpose    - custom context for a restricted ticket (e.g. applications)
  const type = TICKET_TYPES[typeKey];
  if (!type) return { ok: false, error: 'Unknown ticket type.' };

  const blacklistEntry = options.bypassLimits ? null : await TicketBlacklist.findOne({ guildId: guild.id, discordId: member.id }).catch(() => null);
  if (blacklistEntry) {
    return { ok: false, error: `You are blacklisted from the ticket system.${blacklistEntry.reason ? ` Reason: ${blacklistEntry.reason}` : ''}` };
  }

  const openCount = options.bypassLimits ? 0 : await Ticket.countDocuments({ guildId: guild.id, openerId: member.id, status: { $in: ['open', 'claimed'] } });
  if (openCount >= MAX_OPEN_TICKETS_PER_USER) {
    return { ok: false, error: `You already have ${openCount} open ticket(s) — the max is ${MAX_OPEN_TICKETS_PER_USER}. Close one before opening another.` };
  }

  const category = guild.channels.cache.get(type.categoryId);
  if (!category) {
    console.error(`[Tickets] Category ${type.categoryId} for type "${typeKey}" not found.`);
    return { ok: false, error: 'That ticket category could not be found — contact an administrator.' };
  }

  const ticketNumber = await getNextTicketNumber(guild.id);
  const channelName = buildChannelName(type.namePrefix, member.user.username, ticketNumber);
  const overwrites = await buildBaseOverwrites(guild, typeKey, member.id);
  for (const viewerId of options.extraViewerIds || []) {
    if (viewerId === member.id || overwrites.some(o => o.id === viewerId)) continue;
    overwrites.push({
      id: viewerId,
      allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory]
    });
  }

  let channel;
  try {
    channel = await guild.channels.create({
      name: channelName,
      type: ChannelType.GuildText,
      parent: type.categoryId,
      permissionOverwrites: overwrites,
      topic: `Ticket #${ticketNumber} — ${type.label} — opened by ${member.user.tag}`
    });
  } catch (err) {
    console.error(`[Tickets] Failed to create channel for ticket #${ticketNumber}:`, err);
    return { ok: false, error: 'Failed to create the ticket channel — contact an administrator.' };
  }

  const ticket = await Ticket.create({
    guildId: guild.id, ticketNumber, typeKey, channelId: channel.id, channelName,
    openerId: member.id, openerUsername: member.user.username,
    modalAnswers,
    restrictedOpener: !!options.restrictedOpener,
    ticketPurpose: options.ticketPurpose || null,
    infractionCase: options.infractionCase ?? null,
    extraViewerIds: options.extraViewerIds || []
  });
  activeTicketChannelIds.add(channel.id);

  const verification = await Verification.findOne({ discordId: member.id }).catch(() => null);
  let robloxLine = '*Not linked*';
  if (verification) {
    const resolved = await resolveRobloxId(verification.robloxId).catch(() => null);
    const displayName = resolved?.name || verification.robloxId;
    robloxLine = `[${displayName}](${buildRobloxProfileLink(verification.robloxId)})`;
  }

  const openingContainer = buildOpeningContainer(ticket, member, type, robloxLine);

  if (type.aiFirst) {
    ticket.aiResolutionPending = true;
    await ticket.save();
  }

  // The ping lives in the container's own "-# CC:" line (see
  // buildOpeningContainer) — subtext formatting doesn't suppress mention
  // notifications, so a separate top-level ping component isn't needed
  // here and would just double-ping. AI-first types omit the role from
  // that line entirely (see buildOpeningContainer), so it's correctly
  // left out of allowedMentions too. The buttons live inside this same
  // container (see buildOpeningContainer) — claim/unclaim edit this exact
  // message in place via refreshOpeningMessage rather than posting new ones.
  const sent = await channel.send({
    components: [openingContainer],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: type.aiFirst ? { users: [member.id] } : { roles: [type.roleId], users: [member.id] }
  }).catch(err => {
    console.error('[Tickets] Failed to post opening message:', err.message);
    return null;
  });

  if (sent) {
    ticket.openingMessageId = sent.id;
    await ticket.save();
  }

  await logTicketEvent(guild, 'opened', ticket, member);

  return { ok: true, ticket, channel };
}

async function claimTicket(guild, ticketId, staffId) {
  const ticket = await Ticket.findById(ticketId);
  if (!ticket) return { ok: false, error: 'Ticket not found.' };
  if (ticket.status === 'closed') return { ok: false, error: 'This ticket is already closed.' };
  if (ticket.status === 'claimed') return { ok: false, error: `Already claimed by <@${ticket.claimedBy}>.` };

  ticket.status = 'claimed';
  ticket.claimedBy = staffId;
  ticket.claimedAt = new Date();
  await ticket.save();

  const channel = await guild.channels.fetch(ticket.channelId).catch(() => null);
  if (channel) {
    // One atomic overwrite-set call instead of one sequential API call per
    // eligible role. The old code looped channel.permissionOverwrites.edit()
    // once per role — for an "and above" type that can be dozens of roles,
    // each a separate rate-limited PATCH request. discord.js queues and
    // waits out rate limits rather than erroring, so this produced zero
    // console output while taking minutes to finish.
    const eligibleRoleIds = getEligibleRoleIds(guild, ticket.typeKey);
    const baseOverwrites = await buildBaseOverwrites(guild, ticket.typeKey, ticket.openerId);
    const claimedOverwrites = baseOverwrites.map(o => {
      if (eligibleRoleIds.includes(o.id)) {
        return { id: o.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.AttachFiles], deny: [PermissionFlagsBits.SendMessages] };
      }
      return o;
    });
    claimedOverwrites.push({ id: staffId, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.AttachFiles] });

    await channel.permissionOverwrites.set(claimedOverwrites).catch(err =>
      console.error(`[Tickets] Failed to set claimed overwrites for ticket #${ticket.ticketNumber}:`, err.message));

    // A real channel message everyone in the ticket can see — separate
    // from the ephemeral confirmation the claimer gets and from the
    // in-place status-line update on the opening embed.
    const claimedAtUnix = Math.floor(ticket.claimedAt.getTime() / 1000);
    const claimAnnouncement = new ContainerBuilder()
      .addTextDisplayComponents(new TextDisplayBuilder().setContent(
        `<a:checkmark:1482036290022015014> **<@${staffId}> claimed this ticket**\n-# <t:${claimedAtUnix}:F> (<t:${claimedAtUnix}:R>)`
      ));
    await channel.send({ components: [claimAnnouncement], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } })
      .catch(err => console.error(`[Tickets] Failed to post claim announcement for ticket #${ticket.ticketNumber}:`, err.message));
  }

  await logTicketEvent(guild, 'claimed', ticket, { id: staffId });
  await refreshOpeningMessage(guild, ticket);
  return { ok: true, ticket };
}

/**
 * Reverses a claim — restores role-level send access for the type's
 * eligible roles, drops the now-redundant member-level overwrites for the
 * previous claimer and anyone granted speaking rights, clears
 * grantedSpeakers, and puts the ticket back to 'open' so anyone eligible
 * can claim it again.
 */
async function unclaimTicket(guild, ticketId, staffId) {
  const ticket = await Ticket.findById(ticketId);
  if (!ticket) return { ok: false, error: 'Ticket not found.' };
  if (ticket.status !== 'claimed') return { ok: false, error: 'This ticket is not currently claimed.' };

  const unclaimedAt = new Date();

  ticket.status = 'open';
  ticket.claimedBy = null;
  ticket.claimedAt = null;
  ticket.grantedSpeakers = [];
  await ticket.save();

  const channel = await guild.channels.fetch(ticket.channelId).catch(() => null);
  if (channel) {
    // One atomic set() call, same as claimTicket — this also naturally
    // clears the previous claimer's and any granted speakers' member-level
    // overwrites, since .set() fully replaces the overwrite list rather
    // than patching it (they're simply not included in the fresh array).
    const overwrites = await buildBaseOverwrites(guild, ticket.typeKey, ticket.openerId);
    await channel.permissionOverwrites.set(overwrites).catch(err =>
      console.error(`[Tickets] Failed to set unclaimed overwrites for ticket #${ticket.ticketNumber}:`, err.message));

    // Same real, non-ephemeral channel message pattern as the claim
    // announcement — no accent color (no sidebar), everyone in the ticket sees it.
    const unclaimedAtUnix = Math.floor(unclaimedAt.getTime() / 1000);
    const unclaimAnnouncement = new ContainerBuilder()
      .addTextDisplayComponents(new TextDisplayBuilder().setContent(
        `<a:xmark:1482372774684000306> **<@${staffId}> unclaimed this ticket**\n-# <t:${unclaimedAtUnix}:F> (<t:${unclaimedAtUnix}:R>)`
      ));
    await channel.send({ components: [unclaimAnnouncement], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } })
      .catch(err => console.error(`[Tickets] Failed to post unclaim announcement for ticket #${ticket.ticketNumber}:`, err.message));
  }

  await logTicketEvent(guild, 'unclaimed', ticket, { id: staffId });
  await refreshOpeningMessage(guild, ticket);
  return { ok: true, ticket };
}

async function requestToSpeak(guild, ticketId, requesterId) {
  const ticket = await Ticket.findById(ticketId);
  if (!ticket) return { ok: false, error: 'Ticket not found.' };
  if (ticket.status !== 'claimed') return { ok: false, error: 'This ticket has not been claimed yet.' };
  if (ticket.claimedBy === requesterId) return { ok: false, error: 'You already have full access — you claimed this ticket.' };
  if (ticket.grantedSpeakers.includes(requesterId)) return { ok: false, error: 'You already have permission to speak in this ticket.' };

  const channel = await guild.channels.fetch(ticket.channelId).catch(() => null);
  if (!channel) return { ok: false, error: 'Ticket channel not found.' };

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`ticket_speakaccept_${ticket._id}_${requesterId}`).setLabel('Allow').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`ticket_speakdeny_${ticket._id}_${requesterId}`).setLabel('Deny').setStyle(ButtonStyle.Danger)
  );
  const container = new ContainerBuilder()
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(
      `<:document:1515840428996562946> <@${requesterId}> is requesting permission to speak in this ticket.\n-# <@${ticket.claimedBy}>, allow or deny below.`
    ))
    .addActionRowComponents(row);

  await channel.send({
    components: [new TextDisplayBuilder().setContent(`<@${ticket.claimedBy}>`), container],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { users: [ticket.claimedBy] }
  }).catch(err => console.error('[Tickets] Failed to post speak request:', err.message));

  return { ok: true };
}

async function resolveSpeakRequest(guild, ticketId, requesterId, approve) {
  const ticket = await Ticket.findById(ticketId);
  if (!ticket) return { ok: false, error: 'Ticket not found.' };

  if (approve) {
    if (!ticket.grantedSpeakers.includes(requesterId)) {
      ticket.grantedSpeakers.push(requesterId);
      await ticket.save();
    }
    const channel = await guild.channels.fetch(ticket.channelId).catch(() => null);
    if (channel) {
      await channel.permissionOverwrites.edit(requesterId, { ViewChannel: true, SendMessages: true, ReadMessageHistory: true }).catch(err =>
        console.error(`[Tickets] Failed granting speak permission to ${requesterId}:`, err.message));
    }
  }

  return { ok: true, ticket };
}

async function generateTranscript(channel, ticket) {
  const allMessages = [];
  let lastId = null;

  for (let i = 0; i < 20; i++) { // safety cap: up to 2000 messages
    const batch = await channel.messages.fetch({ limit: 100, ...(lastId ? { before: lastId } : {}) }).catch(() => null);
    if (!batch || batch.size === 0) break;
    allMessages.push(...batch.values());
    lastId = batch.last().id;
    if (batch.size < 100) break;
  }
  allMessages.reverse(); // oldest first

  const type = TICKET_TYPES[ticket.typeKey];
  const lines = [
    `Ticket #${ticket.ticketNumber} — ${type?.label || ticket.typeKey}`,
    `Opened by: ${ticket.openerUsername} (${ticket.openerId})`,
    `Opened at: ${ticket.createdAt.toISOString()}`,
    `Closed at: ${new Date().toISOString()}`,
    '-'.repeat(60), ''
  ];
  for (const msg of allMessages) {
    lines.push(`[${msg.createdAt.toISOString()}] ${msg.author?.tag || 'Unknown'}: ${msg.content || '(no text content)'}`);
    for (const att of msg.attachments.values()) lines.push(`  [attachment: ${att.url}]`);
  }
  return lines.join('\n');
}

async function postTranscriptToLog(guild, ticket, transcript) {
  const channel = await guild.channels.fetch(TICKET_LOG_CHANNEL_ID).catch(err => {
    console.error('[Tickets] Failed to fetch ticket log channel:', err.message);
    return null;
  });
  if (!channel) return;

  const type = TICKET_TYPES[ticket.typeKey];
  const attachment = new AttachmentBuilder(Buffer.from(transcript, 'utf-8'), { name: `ticket-${ticket.ticketNumber}-transcript.txt` });

  const [openerMember, claimerMember] = await Promise.all([
    guild.members.fetch(ticket.openerId).catch(() => null),
    ticket.claimedBy ? guild.members.fetch(ticket.claimedBy).catch(() => null) : Promise.resolve(null)
  ]);
  const openerName = openerMember?.user?.tag || ticket.openerUsername || ticket.openerId;
  const claimerName = claimerMember?.user?.tag || (ticket.claimedBy ? ticket.claimedBy : null);

  let closedByName;
  if (ticket.closedBy === 'auto') closedByName = '*Automatically (inactivity)*';
  else if (ticket.closedBy === 'ai') closedByName = '*AI Assistant (confirmed resolved by opener)*';
  else {
    const closerMember = await guild.members.fetch(ticket.closedBy).catch(() => null);
    closedByName = closerMember?.user?.tag || ticket.closedBy;
  }

  const container = new ContainerBuilder()
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(
      `### <:document:1515840428996562946> Ticket #${ticket.ticketNumber} Closed\n` +
      `> **Type:** ${type?.emoji || ''} ${type?.label || ticket.typeKey}\n` +
      `> **Opened By:** ${openerName}\n` +
      `> **Claimed By:** ${claimerName || '*Unclaimed*'}\n` +
      `> **Closed By:** ${closedByName}` +
      (ticket.closeReason ? `\n> **Reason:** ${ticket.closeReason}` : '')
    ));

  await channel.send({
    components: [container, new FileBuilder().setURL(`attachment://${attachment.name}`)],
    flags: MessageFlags.IsComponentsV2,
    files: [attachment],
    allowedMentions: { parse: [] }
  }).catch(err => console.error('[Tickets] Failed to post transcript to log channel:', err.message));
}

async function dmTranscriptOffer(client, ticket) {
  const user = await client.users.fetch(ticket.openerId).catch(() => null);
  if (!user) return;

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`ticket_gettranscript_${ticket._id}`).setLabel('Send Me The Transcript').setStyle(ButtonStyle.Secondary)
  );
  const container = new ContainerBuilder().addTextDisplayComponents(
    new TextDisplayBuilder().setContent(`<:document:1515840428996562946> Your ticket #${ticket.ticketNumber} has been closed. Want a copy of the transcript?`)
  ).addActionRowComponents(row);

  await user.send({ components: [container], flags: MessageFlags.IsComponentsV2 })
    .catch(err => console.error(`[Tickets] Failed to DM transcript offer to ${ticket.openerId}:`, err.message));
}

async function sendTranscriptFile(client, ticketId, userId) {
  const ticket = await Ticket.findById(ticketId);
  if (!ticket || ticket.openerId !== userId) return { ok: false, error: 'That transcript is not available to you.' };
  if (!ticket.transcript) return { ok: false, error: 'No transcript was saved for this ticket.' };

  const user = await client.users.fetch(userId).catch(() => null);
  if (!user) return { ok: false, error: 'Could not reach you via DM.' };

  const attachment = new AttachmentBuilder(Buffer.from(ticket.transcript, 'utf-8'), { name: `ticket-${ticket.ticketNumber}-transcript.txt` });

  try {
    await user.send({ content: `Transcript for ticket #${ticket.ticketNumber}:`, files: [attachment] });
  } catch (err) {
    console.error(`[Tickets] Failed to DM transcript file to ${userId}:`, err.message);
    return { ok: false, error: 'Failed to send the file — check that your DMs are open.' };
  }

  ticket.transcriptDMed = true;
  await ticket.save();
  return { ok: true };
}

async function dmFeedbackPrompt(client, ticket) {
  const user = await client.users.fetch(ticket.openerId).catch(() => null);
  if (!user) return;

  const row = new ActionRowBuilder().addComponents(
    ...[1, 2, 3, 4, 5].map(n =>
      new ButtonBuilder().setCustomId(`ticket_rate_${ticket._id}_${n}`).setLabel(String(n)).setStyle(ButtonStyle.Secondary))
  );
  const container = new ContainerBuilder().addTextDisplayComponents(
    new TextDisplayBuilder().setContent(`<:staff:1535976101682090005> How was your support experience for ticket #${ticket.ticketNumber}? Rate 1 (poor) to 5 (excellent).`)
  ).addActionRowComponents(row);

  await user.send({ components: [container], flags: MessageFlags.IsComponentsV2 })
    .catch(err => console.error(`[Tickets] Failed to DM feedback prompt to ${ticket.openerId}:`, err.message));
}

async function rateTicket(client, ticketId, userId, rating) {
  const ticket = await Ticket.findById(ticketId);
  if (!ticket || ticket.openerId !== userId) return { ok: false, error: 'That ticket rating is not available to you.' };
  if (ticket.rating !== null) return { ok: false, error: 'You already rated this ticket.' };

  ticket.rating = rating;
  ticket.ratedAt = new Date();
  await ticket.save();

  // Ratings come in from a DM button click, so there's no interaction.guild
  // to work with here — fetch it explicitly from the stored guildId.
  const guild = await client.guilds.fetch(ticket.guildId).catch(err => {
    console.error(`[Tickets] rateTicket: failed to fetch guild ${ticket.guildId} to log rating for ticket #${ticket.ticketNumber}:`, err.message);
    return null;
  });
  if (guild) {
    await logTicketEvent(guild, `rated ${rating}/5`, ticket, { id: userId }, { useStoredChannelName: true });
  }

  return { ok: true, ticket };
}

async function closeTicket(client, guild, ticketId, closedBy, reason = null) {
  const ticket = await Ticket.findById(ticketId);
  if (!ticket) return { ok: false, error: 'Ticket not found.' };
  if (ticket.status === 'closed') return { ok: false, error: 'This ticket is already closed.' };

  const channel = await guild.channels.fetch(ticket.channelId).catch(() => null);

  // Show the "working on it" state right away, before the heavier work
  // below (transcript generation, posting to the log channel, DMs) — so
  // whoever's watching the channel sees an immediate response instead of
  // wondering if the close command did anything.
  let statusMessage = null;
  if (channel) {
    statusMessage = await channel.send({
      components: [new ContainerBuilder().addTextDisplayComponents(
        new TextDisplayBuilder().setContent('<a:loading:1515849182207017020> **Archiving Ticket**')
      )],
      flags: MessageFlags.IsComponentsV2
    }).catch(() => null);
  }

  const transcript = channel
    ? await generateTranscript(channel, ticket)
    : '(channel was already gone — no transcript could be generated)';

  ticket.status = 'closed';
  ticket.closedAt = new Date();
  ticket.closedBy = closedBy;
  ticket.closeReason = reason;
  ticket.transcript = transcript;
  await ticket.save();
  activeTicketChannelIds.delete(ticket.channelId);

  await postTranscriptToLog(guild, ticket, transcript);
  await dmTranscriptOffer(client, ticket);
  await dmFeedbackPrompt(client, ticket);

  if (channel) {
    const successPayload = {
      components: [new ContainerBuilder().addTextDisplayComponents(
        new TextDisplayBuilder().setContent('<a:checkmark:1482036290022015014> **Ticket closing...**')
      )],
      flags: MessageFlags.IsComponentsV2
    };
    if (statusMessage) {
      await statusMessage.edit(successPayload).catch(() => null);
    } else {
      await channel.send(successPayload).catch(() => null);
    }

    setTimeout(() => {
      channel.delete('Ticket closed').catch(err => console.error(`[Tickets] Failed to delete ticket channel ${channel.id}:`, err.message));
    }, CLOSE_DELAY_MS);
  }

  return { ok: true, ticket };
}

async function isBlacklisted(guildId, discordId) {
  const entry = await TicketBlacklist.findOne({ guildId, discordId });
  return !!entry;
}

async function addToBlacklist(guildId, discordId, reason, blacklistedBy) {
  const existing = await TicketBlacklist.findOne({ guildId, discordId });
  if (existing) return { ok: false, error: 'That user is already blacklisted.' };

  await TicketBlacklist.create({ guildId, discordId, reason: reason || null, blacklistedBy });
  return { ok: true };
}

async function removeFromBlacklist(guildId, discordId) {
  const result = await TicketBlacklist.deleteOne({ guildId, discordId });
  if (result.deletedCount === 0) return { ok: false, error: 'That user is not on the blacklist.' };
  return { ok: true };
}

async function listBlacklist(guildId) {
  return TicketBlacklist.find({ guildId }).sort({ blacklistedAt: -1 });
}

/** Finds the open/claimed ticket tied to a given channel — used by all the channel-context /ticket staff subcommands. */
async function getTicketForChannel(guildId, channelId) {
  return Ticket.findOne({ guildId, channelId, status: { $in: ['open', 'claimed'] } });
}

/**
 * Moves a ticket to a different type — new category, fresh permission
 * overwrites for the new type's eligible roles, and resets claim state
 * back to unclaimed so the new support team starts fresh (the old
 * claimer's role tier may not even have access to the new type).
 */
async function escalateTicket(guild, ticket, newTypeKey, escalatedBy, reason) {
  const oldType = TICKET_TYPES[ticket.typeKey];
  const newType = TICKET_TYPES[newTypeKey];
  if (!newType) return { ok: false, error: 'Unknown ticket type.' };
  if (newTypeKey === ticket.typeKey) return { ok: false, error: 'This ticket is already that type.' };

  const category = guild.channels.cache.get(newType.categoryId);
  if (!category) {
    console.error(`[Tickets] Escalation target category ${newType.categoryId} for type "${newTypeKey}" not found.`);
    return { ok: false, error: 'That target ticket category could not be found — contact an administrator.' };
  }

  const channel = await guild.channels.fetch(ticket.channelId).catch(() => null);
  if (!channel) return { ok: false, error: 'Ticket channel not found.' };

  const newOverwrites = await buildBaseOverwrites(guild, newTypeKey, ticket.openerId);

  try {
    await channel.setParent(newType.categoryId, { lockPermissions: false });
    await channel.permissionOverwrites.set(newOverwrites);
    await channel.setName(buildChannelName(newType.namePrefix, ticket.openerUsername, ticket.ticketNumber));
  } catch (err) {
    console.error(`[Tickets] Failed to move/rename channel during escalation of ticket #${ticket.ticketNumber}:`, err.message);
    return { ok: false, error: 'Failed to move the channel — check console and the bot\'s category permissions.' };
  }

  ticket.typeKey = newTypeKey;
  ticket.status = 'open';
  ticket.claimedBy = null;
  ticket.claimedAt = null;
  ticket.grantedSpeakers = [];
  await ticket.save();

  const container = new ContainerBuilder()
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(
      `-# <@${ticket.openerId}> <@&${newType.roleId}>\n\n` +
      `### ${newType.emoji} Ticket Escalated\n` +
      `> **From:** ${oldType?.label || ticket.typeKey}\n` +
      `> **To:** ${newType.label}\n` +
      `> **By:** <@${escalatedBy}>` +
      (reason ? `\n> **Reason:** ${reason}` : '')
    ));
  for (const row of buildControlRows(ticket)) {
    container.addActionRowComponents(row);
  }

  await channel.send({
    components: [container],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { users: [ticket.openerId], roles: [newType.roleId] }
  }).catch(err => console.error('[Tickets] Failed to post escalation notice:', err.message));

  await logTicketEvent(guild, `escalated from ${oldType?.label || ticket.typeKey} to ${newType.label}`, ticket, { id: escalatedBy });

  return { ok: true, ticket };
}

async function addUserToTicket(guild, ticket, targetUserId, addedBy) {
  const channel = await guild.channels.fetch(ticket.channelId).catch(() => null);
  if (!channel) return { ok: false, error: 'Ticket channel not found.' };

  try {
    await channel.permissionOverwrites.edit(targetUserId, {
      ViewChannel: true, SendMessages: true, ReadMessageHistory: true, AttachFiles: true
    });
  } catch (err) {
    console.error(`[Tickets] Failed to add ${targetUserId} to ticket #${ticket.ticketNumber}:`, err.message);
    return { ok: false, error: 'Failed to update channel permissions — check console.' };
  }

  const container = new ContainerBuilder().addTextDisplayComponents(
    new TextDisplayBuilder().setContent(`<a:checkmark:1482036290022015014> <@${targetUserId}> was added to this ticket by <@${addedBy}>.`)
  );
  await channel.send({ components: [container], flags: MessageFlags.IsComponentsV2, allowedMentions: { users: [targetUserId] } })
    .catch(err => console.error('[Tickets] Failed to post add-user notice:', err.message));

  return { ok: true };
}

async function removeUserFromTicket(guild, ticket, targetUserId, removedBy) {
  if (targetUserId === ticket.openerId) {
    return { ok: false, error: 'You can\'t remove the ticket opener — close the ticket instead.' };
  }

  const channel = await guild.channels.fetch(ticket.channelId).catch(() => null);
  if (!channel) return { ok: false, error: 'Ticket channel not found.' };

  try {
    await channel.permissionOverwrites.delete(targetUserId);
  } catch (err) {
    console.error(`[Tickets] Failed to remove ${targetUserId} from ticket #${ticket.ticketNumber}:`, err.message);
    return { ok: false, error: 'Failed to update channel permissions — check console.' };
  }

  if (ticket.grantedSpeakers.includes(targetUserId)) {
    ticket.grantedSpeakers = ticket.grantedSpeakers.filter(id => id !== targetUserId);
    await ticket.save();
  }

  const container = new ContainerBuilder().addTextDisplayComponents(
    new TextDisplayBuilder().setContent(`<a:xmark:1482372774684000306> <@${targetUserId}> was removed from this ticket by <@${removedBy}>.`)
  );
  await channel.send({ components: [container], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } })
    .catch(err => console.error('[Tickets] Failed to post remove-user notice:', err.message));

  return { ok: true };
}

/**
 * Staff-initiated scheduled close (/ticket closerequest) — distinct from
 * the opener's button-based "Request Close" flow (which needs a separate
 * staff confirmation click). This one is staff announcing "closing this in
 * N minutes for X reason" with a Cancel button, and actually auto-closes
 * once the delay elapses (see sweepScheduledCloses).
 */
async function scheduleCloseRequest(guild, ticket, staffId, reason, delayMinutes) {
  const channel = await guild.channels.fetch(ticket.channelId).catch(() => null);
  if (!channel) return { ok: false, error: 'Ticket channel not found.' };

  const closeAt = new Date(Date.now() + delayMinutes * 60000);
  ticket.scheduledCloseAt = closeAt;
  ticket.scheduledCloseReason = reason || null;
  ticket.scheduledCloseBy = staffId;
  await ticket.save();

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`ticket_closeapprove_${ticket._id}`).setLabel('Approve & Close Now').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`ticket_closedeny_${ticket._id}`).setLabel('Deny').setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId(`ticket_cancelclose_${ticket._id}`).setLabel('Cancel (Staff)').setStyle(ButtonStyle.Secondary)
  );
  const container = new ContainerBuilder()
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(
      `<@${ticket.openerId}>\n\n` +
      `<:clock_var_2:1515840425628270653> <@${staffId}> has requested this ticket close <t:${Math.floor(closeAt.getTime() / 1000)}:R>.` +
      (reason ? `\n> **Reason:** ${reason}` : '') +
      `\n-# <@${ticket.openerId}>, you can approve this now or deny it below. If you don't respond, it closes automatically at the time above. Staff can also cancel it.`
    ))
    .addActionRowComponents(row);

  await channel.send({
    components: [container],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { users: [ticket.openerId] }
  }).catch(err => console.error('[Tickets] Failed to post scheduled close notice:', err.message));

  return { ok: true, closeAt };
}

async function cancelScheduledClose(ticket, cancelledBy) {
  if (!ticket.scheduledCloseAt) return { ok: false, error: 'This ticket has no scheduled close to cancel.' };

  ticket.scheduledCloseAt = null;
  ticket.scheduledCloseReason = null;
  ticket.scheduledCloseBy = null;
  await ticket.save();

  return { ok: true };
}

async function sweepScheduledCloses(client, guild) {
  const due = await Ticket.find({
    guildId: guild.id,
    status: { $in: ['open', 'claimed'] },
    scheduledCloseAt: { $ne: null, $lte: new Date() }
  });

  for (const ticket of due) {
    console.log(`[Tickets] Closing ticket #${ticket.ticketNumber} — scheduled close time reached.`);
    await closeTicket(client, guild, ticket._id, ticket.scheduledCloseBy || 'auto', ticket.scheduledCloseReason || 'Scheduled close.')
      .catch(err => console.error(`[Tickets] Scheduled-close fault for ticket #${ticket.ticketNumber}:`, err));
  }
}

/**
 * Permanently deletes every Ticket record and resets the ticket counter
 * for this guild. Does NOT touch actual Discord channels — any currently
 * open ticket channels are left exactly as they are, just no longer
 * tracked (their buttons will start failing with "Ticket not found" since
 * the underlying record is gone). Does NOT touch the blacklist, which is
 * treated as a separate, persistent access-control list rather than
 * "ticket data".
 */
async function wipeAllTicketData(guildId) {
  const deleteResult = await Ticket.deleteMany({ guildId });
  await TicketCounter.deleteOne({ guildId });
  activeTicketChannelIds.clear();
  return { deletedTickets: deleteResult.deletedCount };
}

async function sweepInactiveTickets(client, guild) {
  const cutoff = new Date(Date.now() - AUTO_CLOSE_INACTIVITY_MS);
  const stale = await Ticket.find({ guildId: guild.id, status: { $in: ['open', 'claimed'] }, restrictedOpener: { $ne: true }, inactivityOverride: { $ne: true }, lastActivityAt: { $lt: cutoff } });

  for (const ticket of stale) {
    console.log(`[Tickets] Auto-closing ticket #${ticket.ticketNumber} — inactive since ${ticket.lastActivityAt.toISOString()}.`);
    await closeTicket(client, guild, ticket._id, 'auto', `Automatically closed after ${Math.round(AUTO_CLOSE_INACTIVITY_MS / 86400000)} days of inactivity.`)
      .catch(err => console.error(`[Tickets] Auto-close fault for ticket #${ticket.ticketNumber}:`, err));
  }
}

/**
 * Turns the 3-day inactivity auto-close off (or back on) for one ticket and
 * tells the channel. Switching it back ON restarts the inactivity timer, so
 * a ticket that sat idle while overridden isn't closed the instant the
 * override is lifted.
 */
async function setInactivityOverride(guild, ticket, enabled, byUserId) {
  ticket.inactivityOverride = enabled;
  ticket.inactivityOverrideBy = enabled ? byUserId : null;
  ticket.inactivityOverrideAt = enabled ? new Date() : null;
  if (!enabled) ticket.lastActivityAt = new Date();
  await ticket.save();

  const channel = await guild.channels.fetch(ticket.channelId).catch(() => null);
  if (channel) {
    const text = enabled
      ? `### Auto-close disabled\n> <@${byUserId}> turned off the automatic inactivity close for this ticket. It will stay open until staff close it.`
      : `### Auto-close re-enabled\n> <@${byUserId}> turned the automatic inactivity close back on. The ${Math.round(AUTO_CLOSE_INACTIVITY_MS / 86400000)}-day inactivity timer has been restarted.`;
    await channel.send({
      components: [new ContainerBuilder().addTextDisplayComponents(new TextDisplayBuilder().setContent(text))],
      flags: MessageFlags.IsComponentsV2,
      allowedMentions: { parse: [] }
    }).catch(() => null);
  }
  return { ok: true, enabled };
}

/**
 * Kept so existing /ticket refreshbanner wiring keeps working. There is no
 * cache to clear or signature to re-fetch any more — the banners are read
 * from disk on every build — so this just confirms the files are present
 * and reports anything missing, which is the only way a banner can now fail.
 */
async function refreshBannerCache() {
  const missing = [
    [PANEL_TOP_BANNER_NAME, PANEL_TOP_BANNER_FILE],
    [PANEL_BOTTOM_BANNER_NAME, PANEL_BOTTOM_BANNER_FILE]
  ].filter(([, file]) => !existsSync(file));

  if (missing.length) {
    return { ok: false, error: `Banner file(s) missing: ${missing.map(([name]) => name).join(', ')} — re-upload the assets/banners/ folder.` };
  }
  return { ok: true, url: `attachment://${PANEL_TOP_BANNER_NAME}` };
}

module.exports = {
  TICKET_TYPES,
  PANEL_CHANNEL_ID,
  TICKET_LOG_CHANNEL_ID,
  MAX_OPEN_TICKETS_PER_USER,
  AUTO_CLOSE_INACTIVITY_MS,
  hasTicketAccess,
  getEligibleRoleIds,
  buildTicketSelectMenu,
  buildPanelContainer,
  PANEL_TOP_BANNER_URL,
  PANEL_BOTTOM_BANNER_URL,
  buildPanelBannerFiles,
  buildOpenModal,
  openTicket,
  claimTicket,
  unclaimTicket,
  requestToSpeak,
  resolveSpeakRequest,
  closeTicket,
  getTicketForChannel,
  escalateTicket,
  isBlacklisted,
  addToBlacklist,
  removeFromBlacklist,
  listBlacklist,
  scheduleCloseRequest,
  cancelScheduledClose,
  sweepScheduledCloses,
  wipeAllTicketData,
  addUserToTicket,
  removeUserFromTicket,
  sendTranscriptFile,
  rateTicket,
  sweepInactiveTickets,
  setInactivityOverride,
  refreshBannerCache,
  isTicketChannel,
  loadActiveTicketChannels,
  bumpActivity
};

