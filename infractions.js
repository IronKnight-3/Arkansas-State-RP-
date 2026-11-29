// Staff Infraction system.
//
// Types (see docs/PROMOTIONS_INFRACTIONS_PLAN.md for the original design):
//
//   warning        Max 2 active warnings per person — a 3rd is refused.
//   strike         Strikes 1-2 are logged. The 3rd automatically issues a
//                  3-day suspension, the 4th a 5-day suspension, and the 5th
//                  an automatic termination.
//   suspension     Staff roles + in-game ER:LC permissions removed for a set
//                  time, then handed back automatically (and the person is
//                  DMed) — see sweepExpiredSuspensions().
//   investigation  Staff roles + in-game permissions removed until further
//                  notice, and a private Management Support ticket is opened
//                  that the investigated person can talk in but not close.
//   termination    Staff roles + in-game permissions removed for good, staff
//                  tracking wiped, optional blacklist (blacklist role + application review
//                  refuses to pass them).
//
// Infractions never expire. Every case can be voided (struck from the record,
// and anything it took away is handed back) by someone with access.
//
// Every case is announced in INFRACTION_CHANNEL_ID, DMed to the person, and
// logged in INFRACTION_LOG_CHANNEL_ID with the (spoilered) evidence picture
// and a Void button.

const {
  ActionRowBuilder, ContainerBuilder, TextDisplayBuilder, SeparatorBuilder, SeparatorSpacingSize,
  MediaGalleryBuilder, MediaGalleryItemBuilder, SectionBuilder, ThumbnailBuilder,
  ButtonBuilder, ButtonStyle, MessageFlags, AttachmentBuilder
} = require('discord.js');

const StaffInfraction = require('../models/StaffInfraction');
const { getRank, computeRevertedRoleIds } = require('./ranks');
const StaffBlacklist = require('../models/StaffBlacklist');
const InfractionCounter = require('../models/InfractionCounter');
const Verification = require('../models/Verification');
const StaffQuotaStreak = require('../models/StaffQuotaStreak');
const LeaveOfAbsence = require('../models/LeaveOfAbsence');
const {
  RANKS_BY_ID, ALL_MANAGED_ROLE_IDS, HIGH_RANK_ROLE_ID, PROMOTABLE_STAFF_ROLE_ID,
  HIGH_RANK_THRESHOLD_INDEX, TEAM_TAGS, getMemberSeniority
} = require('./ranks');
const shifts = require('./shifts');
const loa = require('./loa');
const rankSync = require('./rankSync');
const tickets = require('./tickets');

// ── Configuration ───────────────────────────────────────────────────────────
// Where each infraction is announced (pings the person).
const INFRACTION_CHANNEL_ID = '1459609024805732369';
// Where each infraction is logged (evidence picture + Void button).
const INFRACTION_LOG_CHANNEL_ID = '1459609025783136391';
// Added to people who are blacklisted by a termination.
const BLACKLIST_ROLE_ID = '1459609014840328384';
const MANAGEMENT_TEAM_ROLE_ID = '1482035269480747250';
const TERMINATION_APPROVAL_CHANNEL_ID = '1573316759014871131';

// Banner images. Same approach as the promotion/application cards: the CDN's
// expiring ?ex=/is=/hm= query string is left off.
const TOP_BANNER_URL = 'https://cdn.discordapp.com/attachments/1459609025254527205/1576575056396423309/Arkansas-infraction.png?ex=6b0d6b70&is=6b0c19f0&hm=7205b9316241ee3dabce0495c4a510e96d36b76c4b2c581019081f410967d218&';
const BOTTOM_BANNER_URL = 'https://cdn.discordapp.com/attachments/1459609025254527205/1576582919118655709/Arkansas-footer.png?ex=6b0d72c3&is=6b0c2143&hm=cb41bdd6a8bfbe281e2c4567ea2fc7b3f039b3630223dda25c86ba5814c9545c';

const MAX_ACTIVE_WARNINGS = 2;
const STRIKE_SUSPENSIONS = { 3: 3 * 24 * 60 * 60 * 1000, 4: 5 * 24 * 60 * 60 * 1000 }; // strike count -> suspension length
const STRIKES_FOR_TERMINATION = 5;
const MIN_SUSPENSION_MS = 60 * 60 * 1000;            // 1 hour
const MAX_SUSPENSION_MS = 30 * 24 * 60 * 60 * 1000;  // 30 days

// Every role taken away when someone is suspended / investigated / terminated:
// the whole rank ladder (ranks + team tags), the High Rank badge, the base
// staff role, the on-duty / on-break roles, and the roles application approvals hand
// out for staff. Edit this list if a staff role is missing from it.
const APPLICATION_STAFF_ROLE_IDS = ['1459609014865236030', '1482017095117176873', '1459609014852784441', '1573703357091020811', '1509607296421068890'];
const STAFF_ROLE_IDS = new Set([
  ...ALL_MANAGED_ROLE_IDS,
  HIGH_RANK_ROLE_ID,
  PROMOTABLE_STAFF_ROLE_ID,
  shifts.ON_DUTY_ROLE_ID,
  shifts.ON_BREAK_ROLE_ID,
  ...APPLICATION_STAFF_ROLE_IDS
]);

const TYPES = {
  verbal_warning: { label: 'Verbal Warning' },
  warning:       { label: 'Warning' },
  strike:        { label: 'Strike' },
  suspension:    { label: 'Suspension' },
  investigation: { label: 'Investigation' },
  termination:   { label: 'Termination' },
  demotion:      { label: 'Demotion' }
};
const STRIP_TYPES = ['suspension', 'investigation', 'termination']; // types that take roles away

// ── Small helpers ───────────────────────────────────────────────────────────
const ORDINALS = ['First', 'Second', 'Third', 'Fourth', 'Fifth', 'Sixth', 'Seventh', 'Eighth', 'Ninth', 'Tenth'];
function ordinal(n) { return ORDINALS[n - 1] || `${n}th`; }

function numberLabel(type, n) {
  return `${ordinal(n)} ${TYPES[type]?.label || type}`;
}

/**
 * "3d", "12h", "1w", "3 days", "90m" or a bare number (= days) -> milliseconds.
 * Returns { ok: true, ms } or { ok: false, error }.
 */
function parseDuration(input) {
  const match = /^\s*(\d+(?:\.\d+)?)\s*([a-z]*)\s*$/i.exec(String(input || ''));
  if (!match) return { ok: false, error: `"${input}" isn't a valid duration. Try something like \`3d\`, \`12h\` or \`1w\`.` };
  const value = parseFloat(match[1]);
  const unit = (match[2] || 'd').toLowerCase();
  let unitMs;
  if (['m', 'min', 'mins', 'minute', 'minutes'].includes(unit)) unitMs = 60 * 1000;
  else if (['h', 'hr', 'hrs', 'hour', 'hours'].includes(unit)) unitMs = 60 * 60 * 1000;
  else if (['d', 'day', 'days'].includes(unit)) unitMs = 24 * 60 * 60 * 1000;
  else if (['w', 'wk', 'wks', 'week', 'weeks'].includes(unit)) unitMs = 7 * 24 * 60 * 60 * 1000;
  else return { ok: false, error: `"${input}" isn't a valid duration. Try something like \`3d\`, \`12h\` or \`1w\`.` };

  const ms = Math.round(value * unitMs);
  if (ms < MIN_SUSPENSION_MS) return { ok: false, error: 'A suspension must be at least 1 hour long.' };
  if (ms > MAX_SUSPENSION_MS) return { ok: false, error: 'A suspension can be at most 30 days long.' };
  return { ok: true, ms };
}

function formatDuration(ms) {
  const days = Math.floor(ms / 86400000);
  const hours = Math.floor((ms % 86400000) / 3600000);
  const parts = [];
  if (days) parts.push(`${days} day${days === 1 ? '' : 's'}`);
  if (hours) parts.push(`${hours} hour${hours === 1 ? '' : 's'}`);
  return parts.join(' ') || 'under an hour';
}

const unix = date => Math.floor(new Date(date).getTime() / 1000);
const clip = (text, max) => (text && text.length > max ? `${text.slice(0, max - 1)}…` : text);

function seniorityFromRoleIds(roleIds) {
  let best = null;
  for (const id of roleIds) {
    const rank = RANKS_BY_ID.get(id);
    if (rank && (!best || rank.index < best.index)) best = rank;
  }
  return best;
}

// The person's specific title (not a bare team tag) from a set of role IDs.
function titleFromRoleIds(roleIds) {
  const tagIds = new Set(Object.values(TEAM_TAGS));
  let bestTitle = null, bestTag = null;
  for (const id of roleIds) {
    const rank = RANKS_BY_ID.get(id);
    if (!rank) continue;
    if (tagIds.has(id)) { if (!bestTag || rank.index < bestTag.index) bestTag = rank; }
    else if (!bestTitle || rank.index < bestTitle.index) bestTitle = rank;
  }
  return bestTitle || bestTag;
}

// ── Permissions ─────────────────────────────────────────────────────────────
/** High Rank role or higher (Trial Internal Affairs and up), or the guild owner. */
function hasInfractionAccess(member) {
  if (member.id === member.guild.ownerId) return true;
  if (member.roles.cache.has(HIGH_RANK_ROLE_ID)) return true;
  const seniority = getMemberSeniority(member);
  return !!seniority && seniority.index <= HIGH_RANK_THRESHOLD_INDEX;
}

async function getActiveStripRecords(guildId, userId) {
  return StaffInfraction.find({ guildId, userId, status: 'active', type: { $in: STRIP_TYPES } });
}

async function countActive(guildId, userId, type) {
  return StaffInfraction.countDocuments({ guildId, userId, type, status: 'active' });
}

/**
 * Can `issuerMember` infract `targetMember`? The target must be staff (a
 * stripped suspended/investigated person still counts, via the roles saved on
 * their active case), and — same rule as promotions — nobody can infract a
 * person above their own team rank.
 */
async function checkTargetEligibility(guild, issuerMember, targetMember) {
  if (targetMember.user?.bot) return { ok: false, error: 'You can\'t infract a bot.' };
  if (targetMember.id === issuerMember.id) return { ok: false, error: 'You can\'t infract yourself.' };
  if (targetMember.id === guild.ownerId) return { ok: false, error: 'The server owner can\'t be infracted.' };

  const stripRecords = await getActiveStripRecords(guild.id, targetMember.id);
  const effectiveIds = new Set([...targetMember.roles.cache.keys(), ...stripRecords.flatMap(r => r.savedRoleIds || [])]);

  if (![...effectiveIds].some(id => STAFF_ROLE_IDS.has(id))) {
    return { ok: false, error: `${targetMember} isn't a staff member (no staff roles, and no active suspension/investigation).` };
  }

  if (issuerMember.id !== guild.ownerId) {
    const mine = getMemberSeniority(issuerMember);
    const theirs = seniorityFromRoleIds(effectiveIds);
    if (theirs && (!mine || theirs.index < mine.index)) {
      return { ok: false, error: `You can't infract someone above your own team rank (${theirs.name}).` };
    }
  }
  return { ok: true, effectiveIds, stripRecords };
}

/** Per-type rules that can be checked before anything is asked/done. */
async function checkTypeRules(guildId, userId, type, { auto = false, bypassWarningLimit = false } = {}) {
  if (type === 'warning') {
    const active = await countActive(guildId, userId, 'warning');
    if (active >= MAX_ACTIVE_WARNINGS && !bypassWarningLimit) {
      return { ok: false, error: `They already have the maximum of ${MAX_ACTIVE_WARNINGS} active warnings — issue a strike instead (or void a warning first).` };
    }
  }
  if (type === 'verbal_warning') {
    const previous = await StaffInfraction.countDocuments({ guildId, userId, type: 'verbal_warning', status: { $ne: 'voided' } });
    if (previous > 0) return { ok: true, notice: `This staff member already has ${previous} previous verbal warning${previous === 1 ? '' : 's'}. A new verbal warning is still allowed.` };
  }
  if (type === 'investigation') {
    const existing = await StaffInfraction.findOne({ guildId, userId, type: 'investigation', status: 'active' });
    if (existing) return { ok: false, error: `They're already under investigation (Case #${existing.caseNumber}).` };
  }
  if (type === 'suspension' && !auto) {
    const existing = await StaffInfraction.findOne({ guildId, userId, type: 'suspension', status: 'active' });
    if (existing) return { ok: false, error: `They're already suspended (Case #${existing.caseNumber}, ends <t:${unix(existing.endsAt)}:R>).` };
  }
  if (type === 'termination') {
    const existing = await StaffInfraction.findOne({ guildId, userId, type: 'termination', status: 'active' });
    if (existing) return { ok: false, error: `They've already been terminated (Case #${existing.caseNumber}).` };
  }
  return { ok: true };
}

// ── Pending (waiting for the modal) ─────────────────────────────────────────
// /infract takes the evidence picture, then pops a modal for the details. The
// picture can't travel inside a modal ID, so it waits here (in memory) for up
// to 15 minutes.
const pendingInfractions = new Map();
const PENDING_TTL_MS = 15 * 60 * 1000;

function storePending(data) {
  const now = Date.now();
  for (const [key, value] of pendingInfractions) {
    if (now - value.createdAt > PENDING_TTL_MS) pendingInfractions.delete(key);
  }
  const key = `${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  pendingInfractions.set(key, { ...data, createdAt: now });
  return key;
}
const peekPending = key => pendingInfractions.get(key) || null;
const takePending = key => { const v = pendingInfractions.get(key) || null; pendingInfractions.delete(key); return v; };

// ── Case numbers ────────────────────────────────────────────────────────────
async function nextCaseNumber(guildId) {
  const counter = await InfractionCounter.findOneAndUpdate({ guildId }, { $inc: { seq: 1 } }, { upsert: true, new: true });
  return counter.seq;
}

// ── Role stripping / restoring ──────────────────────────────────────────────
async function stripStaffRoles(guild, member, reason) {
  const current = member.roles.cache.filter(role => STAFF_ROLE_IDS.has(role.id));
  if (current.size === 0) return { removed: [], skipped: [], error: null };

  const botPosition = guild.members.me?.roles?.highest?.position ?? 0;
  const removable = current.filter(role => !role.managed && role.position < botPosition);
  const skipped = current.filter(role => !removable.has(role.id)).map(role => role.id);

  let error = null;
  let removed = [...removable.keys()];
  if (removed.length) {
    try {
      await member.roles.remove(removed, reason);
    } catch (err) {
      console.error(`[Infractions] Failed to remove staff roles from ${member.id}:`, err.message);
      error = err.message;
      removed = [];
    }
  }
  return { removed, skipped, error };
}

async function restoreStaffRoles(guild, member, roleIds, reason) {
  const botPosition = guild.members.me?.roles?.highest?.position ?? 0;
  const restorable = [];
  const failed = [];
  for (const id of roleIds) {
    const role = guild.roles.cache.get(id);
    if (!role) { failed.push(id); continue; }
    if (role.managed || role.position >= botPosition) { failed.push(id); continue; }
    restorable.push(id);
  }
  if (restorable.length) {
    try {
      await member.roles.add(restorable, reason);
    } catch (err) {
      console.error(`[Infractions] Failed to restore staff roles for ${member.id}:`, err.message);
      return { restored: [], failed: roleIds, error: err.message };
    }
  }
  return { restored: restorable, failed, error: null };
}

/**
 * Asks rank sync to bring the person's in-game ER:LC permissions in line with
 * their CURRENT Discord roles — so after stripping roles it revokes :mod/:admin,
 * and after restoring roles it grants them back. Needs a linked Roblox account.
 */
async function syncInGame(guild, userId) {
  const verification = await Verification.findOne({ discordId: userId }).catch(() => null);
  if (!verification) return 'no_roblox';
  try {
    const fresh = await guild.members.fetch({ user: userId, force: true });
    await rankSync.syncMember(guild, fresh);
    return 'synced';
  } catch (err) {
    console.error(`[Infractions] In-game sync failed for ${userId}:`, err.message);
    return 'error';
  }
}

const IN_GAME_TEXT = {
  synced: 'ER:LC permissions updated',
  no_roblox: 'No linked Roblox account — ER:LC permissions must be changed manually',
  error: 'ER:LC permission update failed — check manually'
};

async function endActiveShiftAndLoa(guild, userId, endedById, { endLoa = false } = {}) {
  try {
    const active = await shifts.getActiveShift(guild.id, userId);
    if (active) await shifts.endShift(guild, { discordId: userId, forcedBy: endedById });
  } catch (err) {
    console.error('[Infractions] Failed to end active shift:', err.message);
  }
  if (endLoa) {
    try {
      const record = await LeaveOfAbsence.findOne({ guildId: guild.id, discordId: userId, status: 'approved', endsAt: { $gt: new Date() } });
      if (record) await loa.endEarly(guild, record._id, userId);
    } catch (err) {
      console.error('[Infractions] Failed to end active LOA:', err.message);
    }
  }
}

// ── Blacklist ───────────────────────────────────────────────────────────────
async function getActiveBlacklist(guildId, discordId) {
  return StaffBlacklist.findOne({ guildId, discordId, active: true });
}

async function addBlacklist(guild, userId, { reason, issuedById, caseNumber }) {
  await StaffBlacklist.create({ guildId: guild.id, discordId: userId, caseNumber, reason, issuedById });
  const member = await guild.members.fetch(userId).catch(() => null);
  if (member) {
    await member.roles.add(BLACKLIST_ROLE_ID, `Staff blacklist (Case #${caseNumber})`).catch(err => {
      console.error('[Infractions] Failed to add blacklist role:', err.message);
    });
  }
}

async function removeBlacklist(guild, userId, removedById) {
  const entries = await StaffBlacklist.find({ guildId: guild.id, discordId: userId, active: true });
  for (const entry of entries) {
    entry.active = false;
    entry.removedAt = new Date();
    entry.removedById = removedById;
    await entry.save();
  }
  const member = await guild.members.fetch(userId).catch(() => null);
  if (member) {
    await member.roles.remove(BLACKLIST_ROLE_ID, 'Staff blacklist removed').catch(() => null);
  }
}

// ── Message building ────────────────────────────────────────────────────────
function bannerGallery(url) {
  return new MediaGalleryBuilder().addItems(new MediaGalleryItemBuilder().setURL(url));
}
const smallDivider = () => new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true);

/** The public announcement + the DM — the "basic infractions" layout. */
function buildAnnouncementContainer(doc, targetUser) {
  const voided = doc.status === 'voided';
  const statusLabel = {
    active: 'Active Infraction',
    completed: 'Suspension Completed',
    lifted: 'Infraction Lifted',
    voided: 'Infraction Voided'
  }[doc.status] || 'Infraction Status';
  const lines = [
    `## Staff Infraction${voided ? ' — VOIDED' : ''}`,
    voided
      ? `This staff infraction for <@${doc.userId}> has been voided and no longer counts toward their active record.`
      : doc.status === 'lifted'
        ? `This infraction for <@${doc.userId}> has been lifted. Review the case details below.`
        : doc.status === 'completed'
          ? `This suspension for <@${doc.userId}> has been completed. Review the case details below.`
          : `This notice records a staff infraction issued to <@${doc.userId}> in the **WDCRP Staff Team**. Review the case details below.`,
    '',
    '### Case Details',
    `> **Issued by:** <@${doc.issuedById}>`,
    `> **Type:** ${TYPES[doc.type].label}`,
    // The "First / Second ..." count only makes sense for warnings and strikes.
    ...(['warning', 'strike'].includes(doc.type) ? [`> **Infraction:** ${numberLabel(doc.type, doc.typeNumber)}`] : []),
    `> **Case ID:** #${doc.caseNumber}`,
    `> **Reason:** ${doc.reason}`
  ];

  if (doc.type === 'suspension' && doc.endsAt) {
    lines.push(`> **Suspension ends:** <t:${unix(doc.endsAt)}:F> (<t:${unix(doc.endsAt)}:R>)`);
  }
  if (doc.type === 'verbal_warning' && doc.typeNumber > 1) {
    lines.push(`> **Record:** This is ${numberLabel(doc.type, doc.typeNumber)}. Verbal warnings are repeatable and remain on the staff record.`);
  }
  if (doc.type === 'termination') {
    lines.push(`> **Old rank:** ${doc.oldRankId ? `<@&${doc.oldRankId}>` : 'None'}`, `> **Staff blacklist:** ${doc.blacklisted ? 'Yes' : 'No'}`);
  }
  if (doc.type === 'demotion') {
    lines.push(`> **Old rank:** ${doc.oldRankId ? `<@&${doc.oldRankId}>` : doc.oldRankName || 'None'}`, `> **New rank:** ${doc.newRankId ? `<@&${doc.newRankId}>` : doc.newRankName || 'None'}`);
  }
  if (doc.type === 'investigation') {
    lines.push('', `> **Investigator:** <@${doc.issuedById}>`,
      '> Your staff permissions are suspended while this investigation is active. Please use the automatically opened ticket to discuss the case.');
  }
  if (voided) {
    lines.push('', `> **Voided by:** <@${doc.endedById}>${doc.endReason ? `\n> **Void reason:** ${doc.endReason}` : ''}`);
  }

  const caseButton = new ButtonBuilder()
    .setCustomId(`infraction_case_${doc.caseNumber}`)
    .setStyle(ButtonStyle.Secondary)
    .setLabel(`Case ID: #${doc.caseNumber}`)
    .setDisabled(true);
  const statusButton = new ButtonBuilder()
    .setCustomId(`infraction_status_${doc.caseNumber}`)
    .setStyle(voided ? ButtonStyle.Danger : doc.status === 'completed' ? ButtonStyle.Success : ButtonStyle.Secondary)
    .setLabel(statusLabel)
    .setDisabled(true);

  return new ContainerBuilder()
    .addMediaGalleryComponents(bannerGallery(TOP_BANNER_URL))
    .addSeparatorComponents(smallDivider())
    .addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(clip(lines.join('\n'), 3900)))
        .setThumbnailAccessory(new ThumbnailBuilder().setURL(targetUser.displayAvatarURL({ extension: 'png', size: 256 })))
    )
    .addActionRowComponents(new ActionRowBuilder().addComponents(caseButton, statusButton))
    .addSeparatorComponents(smallDivider())
    .addMediaGalleryComponents(bannerGallery(BOTTOM_BANNER_URL));
}

const STATUS_TEXT = { active: 'Active', completed: 'Completed', lifted: 'Lifted early', voided: 'Voided' };

/** The log — the "infraction logs" layout, with the spoilered evidence + Void button. */
function buildLogContainer(doc, { announcementUrl = null } = {}) {
  const lines = [
    '## Staff Infraction log',
    '',
    'This is a Staff infraction log, here you can review basic information about the case.',
    '',
    '> Information:',
    `Case Number: ${doc.caseNumber}`,
    `Type: ${TYPES[doc.type].label} (${numberLabel(doc.type, doc.typeNumber)})`,
    `Status: ${STATUS_TEXT[doc.status] || doc.status}`,
    `Issued by: <@${doc.issuedById}>${doc.autoGenerated ? ' *(automatic)*' : ''}`,
    `Issued to: <@${doc.userId}>`,
    `Reason for infraction: ${doc.reason}`
  ];
  if (announcementUrl) lines.push(`Infraction message: [Jump to infraction](${announcementUrl})`);

  if (doc.type === 'suspension' && doc.endsAt) lines.push(`Suspended until: <t:${unix(doc.endsAt)}:R> (${formatDuration(doc.durationMs)})`);
  if (doc.type === 'verbal_warning' && doc.typeNumber > 1) lines.push(`Record: ${numberLabel(doc.type, doc.typeNumber)}; verbal warnings are repeatable and remain on the staff record.`);
  if (doc.type === 'termination') lines.push(`Old rank: ${doc.oldRankId ? `<@&${doc.oldRankId}>` : 'None'}`, `Blacklisted: ${doc.blacklisted ? 'Yes' : 'No'}`);
  if (doc.type === 'demotion') lines.push(`Old rank: ${doc.oldRankId ? `<@&${doc.oldRankId}>` : doc.oldRankName || 'None'}`, `New rank: ${doc.newRankId ? `<@&${doc.newRankId}>` : doc.newRankName || 'None'}`);
  if (doc.type === 'investigation' && doc.ticketChannelId) lines.push(`Investigation ticket: <#${doc.ticketChannelId}>`);
  if (doc.triggeredByCase) lines.push(`Triggered by: Case #${doc.triggeredByCase}`);
  if (STRIP_TYPES.includes(doc.type)) {
    if (doc.inGameStatus) lines.push(`In-game: ${IN_GAME_TEXT[doc.inGameStatus] || doc.inGameStatus}`);
    if (doc.skippedRoleIds?.length) lines.push(`⚠ Couldn't remove: ${doc.skippedRoleIds.map(id => `<@&${id}>`).join(' ')} (move the bot's role higher)`);
  }
  if (doc.dmDelivered === false) lines.push('DM: could not be delivered (their DMs are closed)');
  if (doc.status === 'voided') lines.push(`Voided by <@${doc.endedById}>${doc.endReason ? `: ${doc.endReason}` : ''}`);
  if (doc.status === 'lifted') lines.push(`Lifted by <@${doc.endedById}>${doc.endReason ? `: ${doc.endReason}` : ''}`);

  lines.push('', '**Evidence:**');
  if (!doc.evidenceRef) lines.push('*No picture — this case was issued automatically.*');

  // Void = strike it from the record. Lift = end it early but keep it on the
  // record (only suspensions and investigations that are still active can be
  // lifted — same rule as /infraction lift).
  const voidButton = new ButtonBuilder()
    .setCustomId(`infraction_void_${doc.caseNumber}`)
    .setStyle(ButtonStyle.Secondary)
    .setLabel(doc.status === 'voided' ? 'Voided' : 'Void infraction')
    .setDisabled(doc.status === 'voided');

  const canLift = ['suspension', 'investigation'].includes(doc.type) && doc.status === 'active';
  const liftButton = new ButtonBuilder()
    .setCustomId(`infraction_lift_${doc.caseNumber}`)
    .setStyle(ButtonStyle.Secondary)
    .setLabel(doc.status === 'lifted' ? 'Lifted' : 'Lift infraction')
    .setDisabled(!canLift);

  const container = new ContainerBuilder()
    .addMediaGalleryComponents(bannerGallery(TOP_BANNER_URL))
    .addSeparatorComponents(smallDivider())
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(clip(lines.join('\n'), 3900)));

  if (doc.evidenceRef) {
    container.addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems(new MediaGalleryItemBuilder().setURL(doc.evidenceRef).setSpoiler(true))
    );
  }

  container.addActionRowComponents(new ActionRowBuilder().addComponents(voidButton, liftButton));

  return container
    .addSeparatorComponents(smallDivider())
    .addMediaGalleryComponents(bannerGallery(BOTTOM_BANNER_URL));
}

const v2 = { flags: MessageFlags.IsComponentsV2 };
const messageUrl = (guildId, channelId, messageId) => `https://discord.com/channels/${guildId}/${channelId}/${messageId}`;

function simpleContainer(text) {
  return new ContainerBuilder().addTextDisplayComponents(new TextDisplayBuilder().setContent(text));
}

async function dmUser(client, userId, container) {
  try {
    const user = await client.users.fetch(userId);
    await user.send({ components: [container], ...v2, allowedMentions: { parse: [] } });
    return true;
  } catch {
    return false;
  }
}

/** Re-draws the announcement + log messages of a case after its status changed. */
async function refreshCaseMessages(guild, doc) {
  const targetUser = await guild.client.users.fetch(doc.userId).catch(() => null);

  if (targetUser && doc.announcementChannelId && doc.announcementMessageId) {
    const channel = await guild.channels.fetch(doc.announcementChannelId).catch(() => null);
    const message = channel ? await channel.messages.fetch(doc.announcementMessageId).catch(() => null) : null;
    if (message) await message.edit({ components: [buildAnnouncementContainer(doc, targetUser)], ...v2 }).catch(err => console.error('[Infractions] announcement edit failed:', err.message));
  }

  if (doc.logChannelId && doc.logMessageId) {
    const channel = await guild.channels.fetch(doc.logChannelId).catch(() => null);
    const message = channel ? await channel.messages.fetch(doc.logMessageId).catch(() => null) : null;
    const announcementUrl = doc.announcementChannelId && doc.announcementMessageId
      ? messageUrl(guild.id, doc.announcementChannelId, doc.announcementMessageId) : null;
    if (message) await message.edit({ components: [buildLogContainer(doc, { announcementUrl })], ...v2, allowedMentions: { parse: [] } }).catch(err => console.error('[Infractions] log edit failed:', err.message));
  }
}

async function postLogNote(guild, text) {
  const channel = await guild.channels.fetch(INFRACTION_LOG_CHANNEL_ID).catch(() => null);
  if (channel) await channel.send({ components: [simpleContainer(text)], ...v2, allowedMentions: { parse: [] } }).catch(() => null);
}

// ── Issuing ─────────────────────────────────────────────────────────────────
/**
 * Downloads the evidence picture so it can be re-uploaded into the log message
 * (Discord's own attachment links expire). Falls back to the original link.
 */
async function prepareEvidence(caseNumber, evidence) {
  if (!evidence?.url) return { file: null, ref: null };
  const ext = (/\.(png|jpe?g|gif|webp)(?:\?|$)/i.exec(evidence.name || evidence.url)?.[1] || 'png').toLowerCase();
  const name = `evidence-case-${caseNumber}.${ext}`;
  try {
    const response = await fetch(evidence.url);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const buffer = Buffer.from(await response.arrayBuffer());
    return { file: new AttachmentBuilder(buffer, { name }), ref: `attachment://${name}` };
  } catch (err) {
    console.error('[Infractions] Could not download evidence, linking it directly instead:', err.message);
    return { file: null, ref: evidence.url };
  }
}

/**
 * Issues an infraction: records it, applies whatever it takes away, announces
 * it, DMs the person and writes the log. Automatic strike escalations are
 * issued from here too.
 *
 * @returns {Promise<{ok: true, doc, followUps: object[], warnings: string[]} | {ok: false, error: string}>}
 */
async function issueInfraction(guild, opts) {
  const {
    issuerId, targetId, type, reason, durationMs = null, blacklist = false,
    evidence = null, autoGenerated = false, triggeredByCase = null, newRankId = null,
    bypassWarningLimit = false, approvalGranted = false
  } = opts;

  const warnings = [];
  const target = await guild.members.fetch({ user: targetId, force: true }).catch(() => null);
  if (!target) return { ok: false, error: 'That person is no longer in the server.' };

  const rules = await checkTypeRules(guild.id, targetId, type, { auto: autoGenerated, bypassWarningLimit });
  if (!rules.ok) return rules;
  if (rules.notice) warnings.push(rules.notice);

  // The bot must never apply a termination without Management approval.
  // Human-issued terminations are routed through /infract's approval flow,
  // except when the issuer is Management (or the guild owner).
  if (type === 'termination' && !approvalGranted) {
    if (!autoGenerated) {
      return { ok: false, error: 'Termination requires Management approval before it can be applied.' };
    }
    const approval = await require('./infractionApprovals').submitAutomaticTerminationRequest(guild, {
      target,
      issuerId,
      reason,
      blacklist,
      triggeredByCase
    });
    if (!approval.ok) return approval;
    const notice = approval.request.messageId
      ? `Termination approval requested from Management for strike Case #${triggeredByCase}.`
      : `Termination approval for strike Case #${triggeredByCase} is queued and will be posted when the approval channel is available.`;
    return { ok: true, pendingApproval: true, approvalRequest: approval.request, followUps: [], warnings: [notice] };
  }

  const caseNumber = await nextCaseNumber(guild.id);
  const typeNumber = (await StaffInfraction.countDocuments({ guildId: guild.id, userId: targetId, type, status: { $ne: 'voided' } })) + 1;

  const stripRecords = await getActiveStripRecords(guild.id, targetId);
  if (type === 'demotion' && stripRecords.length) {
    return { ok: false, error: 'They have an active suspension or investigation. End it before changing their rank.' };
  }
  const effectiveIds = new Set([...target.roles.cache.keys(), ...stripRecords.flatMap(r => r.savedRoleIds || [])]);
  const oldRank = titleFromRoleIds(effectiveIds);
  const newRank = type === 'demotion' ? getRank(newRankId) : null;
  if (type === 'demotion') {
    if (!newRank || Object.values(TEAM_TAGS).includes(newRank.id)) return { ok: false, error: 'Choose a valid staff rank for the demotion.' };
    if (!oldRank) return { ok: false, error: 'That staff member has no current rank to demote.' };
    if (newRank.index <= oldRank.index) return { ok: false, error: `The new rank must be below their current rank (${oldRank.name}).` };
  }

  const doc = await StaffInfraction.create({
    guildId: guild.id, caseNumber, userId: targetId, issuedById: issuerId,
    type, typeNumber, reason,
    durationMs: type === 'suspension' ? durationMs : null,
    endsAt: type === 'suspension' ? new Date(Date.now() + durationMs) : null,
    blacklisted: type === 'termination' ? !!blacklist : false,
    oldRankId: oldRank?.id || null, oldRankName: oldRank?.name || null,
    newRankId: newRank?.id || null, newRankName: newRank?.name || null,
    autoGenerated, triggeredByCase
  });

  if (type === 'demotion') {
    const finalRoleIds = computeRevertedRoleIds(target, newRank);
    try {
      await target.roles.set([...finalRoleIds], `Staff demotion — Case #${caseNumber}`);
      doc.inGameStatus = await syncInGame(guild, targetId);
      if (doc.inGameStatus !== 'synced') warnings.push(IN_GAME_TEXT[doc.inGameStatus]);
    } catch (err) {
      await doc.deleteOne().catch(() => null);
      return { ok: false, error: `Discord rejected the rank change: ${err.message}` };
    }
  }

  // ── What the case takes away ──
  if (STRIP_TYPES.includes(type)) {
    await endActiveShiftAndLoa(guild, targetId, issuerId, { endLoa: type === 'termination' });

    const stripped = await stripStaffRoles(guild, target, `Staff ${type} — Case #${caseNumber}`);
    doc.savedRoleIds = stripped.removed;
    doc.skippedRoleIds = stripped.skipped;
    if (stripped.error) warnings.push(`Couldn't remove staff roles: ${stripped.error}`);
    if (stripped.skipped.length) warnings.push(`The bot can't remove ${stripped.skipped.length} role(s) — move its role above them.`);

    doc.inGameStatus = await syncInGame(guild, targetId);
    if (doc.inGameStatus !== 'synced') warnings.push(IN_GAME_TEXT[doc.inGameStatus]);
  }

  if (type === 'termination') {
    await StaffQuotaStreak.deleteMany({ guildId: guild.id, discordId: targetId }).catch(() => null);
    if (blacklist) await addBlacklist(guild, targetId, { reason, issuedById: issuerId, caseNumber });
  }

  if (type === 'investigation') {
    const ticketResult = await tickets.openTicket(
      guild, target, 'management',
      { description: `Staff investigation opened by <@${issuerId}> — ${reason}` },
      {
        bypassLimits: true, restrictedOpener: true, infractionCase: caseNumber,
        extraViewerIds: issuerId === guild.client.user.id ? [] : [issuerId]
      }
    ).catch(err => ({ ok: false, error: err.message }));
    if (ticketResult.ok) {
      doc.ticketId = String(ticketResult.ticket._id);
      doc.ticketChannelId = ticketResult.channel.id;
    } else {
      warnings.push(`The investigation ticket couldn't be opened: ${ticketResult.error}`);
    }
  }

  await doc.save();

  // ── Announce, DM, log ──
  const announceChannel = await guild.channels.fetch(INFRACTION_CHANNEL_ID).catch(() => null);
  const announcement = buildAnnouncementContainer(doc, target.user);
  if (announceChannel) {
    const sent = await announceChannel.send({ components: [announcement], ...v2, allowedMentions: { users: [targetId] } })
      .catch(err => { console.error('[Infractions] announcement failed:', err.message); return null; });
    if (sent) { doc.announcementChannelId = announceChannel.id; doc.announcementMessageId = sent.id; }
  }
  if (!doc.announcementMessageId) warnings.push(`The announcement couldn't be posted in <#${INFRACTION_CHANNEL_ID}>.`);

  doc.dmDelivered = await dmUser(guild.client, targetId, announcement);

  const prepared = await prepareEvidence(caseNumber, evidence);
  doc.evidenceRef = prepared.ref;

  const logChannel = await guild.channels.fetch(INFRACTION_LOG_CHANNEL_ID).catch(() => null);
  if (logChannel) {
    const announcementUrl = doc.announcementMessageId ? messageUrl(guild.id, doc.announcementChannelId, doc.announcementMessageId) : null;
    const sent = await logChannel.send({
      components: [buildLogContainer(doc, { announcementUrl })], ...v2,
      files: prepared.file ? [prepared.file] : [], allowedMentions: { parse: [] }
    }).catch(err => { console.error('[Infractions] log failed:', err.message); return null; });
    if (sent) { doc.logChannelId = logChannel.id; doc.logMessageId = sent.id; }
  }
  if (!doc.logMessageId) warnings.push(`The log entry couldn't be posted in <#${INFRACTION_LOG_CHANNEL_ID}>.`);

  await doc.save();

  // ── Automatic strike escalation ──
  const followUps = [];
  if (type === 'strike') {
    const botId = guild.client.user.id;
    const strikeCount = doc.typeNumber;
    let escalation = null;
    if (STRIKE_SUSPENSIONS[strikeCount]) {
      escalation = {
        type: 'suspension', durationMs: STRIKE_SUSPENSIONS[strikeCount],
        reason: `Automatic suspension — reached ${strikeCount} active strikes (Case #${caseNumber}).`
      };
    } else if (strikeCount >= STRIKES_FOR_TERMINATION) {
      escalation = {
        type: 'termination', blacklist: false,
        reason: `Automatic termination — reached ${strikeCount} active strikes (Case #${caseNumber}).`
      };
    }
    if (escalation) {
      const result = await issueInfraction(guild, {
        issuerId: botId, targetId, autoGenerated: true, triggeredByCase: caseNumber, ...escalation
      });
      if (result.ok) {
        if (result.doc) followUps.push(result.doc);
        if (result.followUps?.length) followUps.push(...result.followUps);
        warnings.push(...result.warnings);
      } else {
        warnings.push(`Automatic ${escalation.type} could not be issued: ${result.error}`);
      }
    }
  }

  return { ok: true, doc, followUps, warnings };
}

// ── Ending / voiding ────────────────────────────────────────────────────────
/**
 * Ends a role-stripping case (suspension / investigation / termination) and
 * hands the roles back — unless another active case still holds the person's
 * staff powers, in which case the saved roles are passed along to that one.
 */
async function releaseStripRecord(guild, doc, { newStatus, endedById, reason }) {
  doc.status = newStatus;
  doc.endedById = endedById;
  doc.endedAt = new Date();
  doc.endReason = reason || null;

  if (doc.type === 'termination' && doc.blacklisted && newStatus === 'voided') {
    await removeBlacklist(guild, doc.userId, endedById);
  }
  if (doc.type === 'investigation') await unrestrictInvestigationTicket(guild, doc, endedById, newStatus);

  const savedRoleIds = doc.savedRoleIds || [];
  await doc.save();

  const remaining = await getActiveStripRecords(guild.id, doc.userId);
  if (remaining.length) {
    const next = remaining[0];
    next.savedRoleIds = [...new Set([...(next.savedRoleIds || []), ...savedRoleIds])];
    await next.save();
    return { restored: false, handedOverTo: next.caseNumber };
  }

  const member = await guild.members.fetch(doc.userId).catch(() => null);
  if (!member) return { restored: false, notInServer: true };

  const result = savedRoleIds.length
    ? await restoreStaffRoles(guild, member, savedRoleIds, `Staff ${doc.type} ended — Case #${doc.caseNumber}`)
    : { restored: [], failed: [], error: null };
  const inGame = await syncInGame(guild, doc.userId);
  return { restored: true, ...result, inGame };
}

async function releaseDemotion(guild, doc, voidedById, reason) {
  const member = await guild.members.fetch(doc.userId).catch(() => null);
  let restored = [];
  if (member) {
    const previousRoles = new Set(member.roles.cache.keys());
    const oldRank = doc.oldRankId ? getRank(doc.oldRankId) : null;
    try {
      const restoredRoleIds = computeRevertedRoleIds(member, oldRank);
      await member.roles.set([...restoredRoleIds], `Demotion Case #${doc.caseNumber} voided by ${voidedById}`);
      restored = [...restoredRoleIds].filter(id => !previousRoles.has(id));
    } catch (err) {
      return { ok: false, error: `Discord rejected restoring the previous rank: ${err.message}` };
    }
  }

  doc.status = 'voided';
  doc.endedById = voidedById;
  doc.endedAt = new Date();
  doc.endReason = reason || null;
  await doc.save();
  if (!member) return { ok: true, release: { restored: false, notInServer: true } };
  const inGame = await syncInGame(guild, doc.userId);
  return { ok: true, release: { restored: true, restored, inGame } };
}

async function unrestrictInvestigationTicket(guild, doc, endedById, newStatus) {
  if (!doc.ticketId) return;
  try {
    const Ticket = require('../models/Ticket');
    const ticket = await Ticket.findById(doc.ticketId);
    if (!ticket) return;
    ticket.restrictedOpener = false;
    await ticket.save();
    const channel = await guild.channels.fetch(ticket.channelId).catch(() => null);
    if (channel && ticket.status !== 'closed') {
      await channel.send({
        components: [simpleContainer(`### Investigation ${newStatus === 'voided' ? 'voided' : 'concluded'}\nCase #${doc.caseNumber} was ${newStatus === 'voided' ? 'voided' : 'lifted'} by <@${endedById}>. Staff can close this ticket whenever they're ready.`)],
        ...v2, allowedMentions: { parse: [] }
      }).catch(() => null);
    }
  } catch (err) {
    console.error('[Infractions] Failed to update investigation ticket:', err.message);
  }
}

function releaseSummary(release) {
  if (release.handedOverTo) return `Their staff roles stay removed because Case #${release.handedOverTo} is still active.`;
  if (release.notInServer) return 'They\'re no longer in the server, so no roles could be restored.';
  const parts = [];
  if (release.restored) parts.push(`${release.restored.length ?? 0} staff role(s) restored`);
  if (release.failed?.length) parts.push(`${release.failed.length} role(s) couldn't be restored`);
  if (release.inGame) parts.push(IN_GAME_TEXT[release.inGame]);
  return parts.join(' · ');
}

/** Voids any case: strikes it from the record and gives back anything it took. */
async function voidInfraction(guild, caseNumber, voidedById, reason) {
  const doc = await StaffInfraction.findOne({ guildId: guild.id, caseNumber });
  if (!doc) return { ok: false, error: `Case #${caseNumber} doesn't exist.` };
  if (doc.status === 'voided') return { ok: false, error: `Case #${caseNumber} is already voided.` };
  if (doc.userId === voidedById) return { ok: false, error: 'You can\'t void an infraction issued to yourself.' };

  let release = null;
  if (STRIP_TYPES.includes(doc.type) && doc.status === 'active') {
    release = await releaseStripRecord(guild, doc, { newStatus: 'voided', endedById: voidedById, reason });
  } else if (doc.type === 'demotion' && doc.status === 'active') {
    const result = await releaseDemotion(guild, doc, voidedById, reason);
    if (!result.ok) return result;
    release = result.release;
  } else {
    // Warning / strike, or a suspension/investigation that already ended.
    const wasBlacklistTermination = doc.type === 'termination' && doc.blacklisted;
    doc.status = 'voided';
    doc.endedById = voidedById;
    doc.endedAt = new Date();
    doc.endReason = reason || null;
    await doc.save();
    if (wasBlacklistTermination) await removeBlacklist(guild, doc.userId, voidedById);
  }

  await refreshCaseMessages(guild, doc);
  await postLogNote(guild, `### Case #${doc.caseNumber} voided\nVoided by <@${voidedById}> — ${reason || 'no reason given'}\nInfraction: ${TYPES[doc.type].label} for <@${doc.userId}>`);

  const dmText = release?.restored
    ? `### Infraction voided\nYour ${TYPES[doc.type].label.toLowerCase()} (Case #${doc.caseNumber}) was voided. Your staff roles and permissions have been restored.`
    : `### Infraction voided\nYour ${TYPES[doc.type].label.toLowerCase()} (Case #${doc.caseNumber}) was voided and removed from your record.`;
  await dmUser(guild.client, doc.userId, simpleContainer(dmText));

  return { ok: true, doc, release };
}

/** Ends an active suspension or investigation early (without voiding it). */
async function liftInfraction(guild, caseNumber, liftedById, reason) {
  const doc = await StaffInfraction.findOne({ guildId: guild.id, caseNumber });
  if (!doc) return { ok: false, error: `Case #${caseNumber} doesn't exist.` };
  if (!['suspension', 'investigation'].includes(doc.type)) return { ok: false, error: 'Only suspensions and investigations can be lifted. Use void for anything else.' };
  if (doc.status !== 'active') return { ok: false, error: `Case #${caseNumber} isn't active (it's ${doc.status}).` };

  const release = await releaseStripRecord(guild, doc, { newStatus: 'lifted', endedById: liftedById, reason });
  await refreshCaseMessages(guild, doc);
  await postLogNote(guild, `### Case #${doc.caseNumber} lifted\nThe ${doc.type} for <@${doc.userId}> was lifted by <@${liftedById}> — ${reason || 'no reason given'}`);

  await dmUser(guild.client, doc.userId, simpleContainer(
    `### Your ${doc.type} has been lifted\nYour ${doc.type} (Case #${doc.caseNumber}) was lifted early.${release.restored ? ' Your staff roles and permissions have been restored.' : ''}`
  ));
  return { ok: true, doc, release };
}

/** Called every minute: ends suspensions whose time is up. */
async function sweepExpiredSuspensions(client, guild) {
  const due = await StaffInfraction.find({ guildId: guild.id, type: 'suspension', status: 'active', endsAt: { $lte: new Date() } });
  for (const doc of due) {
    try {
      const release = await releaseStripRecord(guild, doc, { newStatus: 'completed', endedById: client.user.id, reason: 'Suspension ended.' });
      await refreshCaseMessages(guild, doc);
      await dmUser(client, doc.userId, simpleContainer(
        `### Your suspension has ended\nYour suspension (Case #${doc.caseNumber}) is over.${release.restored ? ' Your staff roles and ER:LC permissions have been restored — welcome back.' : ''}`
      ));
      await postLogNote(guild, `### Case #${doc.caseNumber} completed\nThe suspension for <@${doc.userId}> has ended. ${releaseSummary(release)}`);
      console.log(`[Infractions] Suspension Case #${doc.caseNumber} ended for ${doc.userId}.`);
    } catch (err) {
      console.error(`[Infractions] Failed to end suspension Case #${doc.caseNumber}:`, err);
    }
  }
}

module.exports = {
  INFRACTION_CHANNEL_ID, INFRACTION_LOG_CHANNEL_ID, BLACKLIST_ROLE_ID,
  MANAGEMENT_TEAM_ROLE_ID, TERMINATION_APPROVAL_CHANNEL_ID,
  MAX_ACTIVE_WARNINGS, STRIKE_SUSPENSIONS, STRIKES_FOR_TERMINATION, STAFF_ROLE_IDS, TYPES, STRIP_TYPES,
  ordinal, numberLabel, parseDuration, formatDuration, clip, unix,
  hasInfractionAccess, checkTargetEligibility, checkTypeRules, countActive, getActiveStripRecords,
  storePending, peekPending, takePending,
  getActiveBlacklist, issueInfraction, voidInfraction, liftInfraction, sweepExpiredSuspensions,
  buildAnnouncementContainer, buildLogContainer, releaseSummary, simpleContainer, messageUrl
};