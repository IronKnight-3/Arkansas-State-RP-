// Shift system.
//
// Staff clock in/out (and take breaks) either via /shift in Discord, or by
// typing ":log shift start" / ":log shift pause" / ":log shift end" in
// ER:LC — detected through the PRC CommandLogs API poll (see
// utils/erlcPunishments.js). Every transition posts its own
// entry to the shift log channel, and ending a shift includes a summary of
// ERLC punishments logged during that session.
//
// NOTE on the in-game path: unlike ":kick"/":ban" (native ER:LC commands),
// ":log shift ..." is a convention we invented, the same way ":log warning"
// and ":log bolo" are — meaning ER:LC itself does nothing to restrict who
// can type it. Anyone in the server could type ":log shift start" in chat.
// So the in-game path always verifies the typer's linked Discord account
// actually holds the shift-eligible role before honoring the command;
// unverified/ineligible attempts are logged and silently ignored rather
// than starting a real shift.

const { ContainerBuilder, TextDisplayBuilder, MessageFlags, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const Shift = require('../models/Shift');
const Verification = require('../models/Verification');
const ErlcPunishment = require('../models/ErlcPunishment');
const loa = require('./loa');
const erlc = require('./erlc');
const training = require('./training');

const SHIFT_ELIGIBLE_ROLE_ID = '1459609014865236034'; // required to use /shift or have in-game :log shift commands honored
const ON_DUTY_ROLE_ID = '1459609014873620795';
const ON_BREAK_ROLE_ID = '1459609014873620794';
const SHIFT_ADMIN_ROLE_ID = '1482023429719724225';    // /shift admin gate
const SHIFT_LOG_CHANNEL_ID = '1482052375832297635';
const WEEKLY_QUOTA_MS = 2 * 60 * 60 * 1000;            // 2 hours/week
const TRAINER_WEEKLY_TRAINING_QUOTA = 1;
const TRAINER_ROLE_ID = training.STAFF_TRAINER_ROLE_ID;

function formatDuration(ms) {
  const clamped = Math.max(0, Math.round(ms));
  const totalMinutes = Math.floor(clamped / 60000);
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  if (h === 0) return `${m}m`;
  return `${h}h ${m}m`;
}

/** Monday 00:00 UTC on-or-before `date`. */
function getWeekStart(date = new Date()) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = d.getUTCDay(); // 0 = Sunday
  const diff = (day === 0 ? -6 : 1) - day;
  d.setUTCDate(d.getUTCDate() + diff);
  return d;
}

function getWeekEnd(weekStart) {
  const d = new Date(weekStart);
  d.setUTCDate(d.getUTCDate() + 7);
  return d;
}

function getWeekKey(weekStart) {
  return weekStart.toISOString().slice(0, 10);
}

function computeElapsedOnDutyMs(shift, at = new Date()) {
  const started = shift.startedAt.getTime();
  const now = at.getTime();
  let totalBreak = shift.totalBreakMs || 0;
  if (shift.status === 'break' && shift.breakStartedAt) {
    totalBreak += Math.max(0, now - shift.breakStartedAt.getTime());
  }
  return Math.max(0, (now - started) - totalBreak);
}

async function getActiveShift(guildId, discordId) {
  return Shift.findOne({ guildId, discordId, status: { $in: ['active', 'break'] } });
}

async function resolveRobloxIdForDiscordUser(discordId) {
  const record = await Verification.findOne({ discordId }).catch(() => null);
  return record?.robloxId || null;
}

/**
 * Resolves a Roblox username seen from the in-game webhook back to a
 * verified Discord member — used to check shift eligibility and to manage
 * on-duty/on-break roles for the in-game path.
 */
async function resolveDiscordMemberFromRoblox(guild, robloxId) {
  if (!robloxId) return null;
  const record = await Verification.findOne({ robloxId }).catch(() => null);
  if (!record) return null;
  return guild.members.fetch(record.discordId).catch(() => null);
}

async function setShiftRoles(member, { onDuty, onBreak }) {
  if (!member) return;
  const toAdd = [];
  const toRemove = [];
  if (onDuty) toAdd.push(ON_DUTY_ROLE_ID); else toRemove.push(ON_DUTY_ROLE_ID);
  if (onBreak) toAdd.push(ON_BREAK_ROLE_ID); else toRemove.push(ON_BREAK_ROLE_ID);

  try {
    if (toAdd.length) await member.roles.add(toAdd, 'Shift status change');
    if (toRemove.length) await member.roles.remove(toRemove, 'Shift status change').catch(() => null);
  } catch (err) {
    console.error(`Failed to update shift roles for ${member.id}:`, err.message);
  }
}

async function postShiftLog(guild, container) {
  const channel = await guild.channels.fetch(SHIFT_LOG_CHANNEL_ID).catch(err => {
    console.error('Failed to fetch shift log channel:', err);
    return null;
  });
  if (!channel) return null;
  return channel.send({ components: [container], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } })
    .catch(err => { console.error('Failed to post shift log:', err); return null; });
}

function buildTransitionContainer(discordId, action, extraLines = []) {
  const labels = {
    start: { title: 'Shift Started', emoji: '<a:checkmark:1482036290022015014>', color: 0x57F287 },
    break: { title: 'Shift Paused (On Break)', emoji: '<:clock_var_2:1515840425628270653>', color: 0xFEE75C },
    resume: { title: 'Shift Resumed', emoji: '<a:checkmark:1482036290022015014>', color: 0x57F287 },
    end: { title: 'Shift Ended', emoji: '<a:xmark:1482372774684000306>', color: 0xED4245 }
  };
  const info = labels[action];

  const container = new ContainerBuilder()
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(`### ${info.emoji} ${info.title}\n> **Staff Member:** <@${discordId}>`));

  if (extraLines.length) {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(extraLines.join('\n')));
  }
  return container;
}

/**
 * Builds the "what they did on shift" summary — ERLC punishments logged by
 * this person (matched by Roblox ID) during [startedAt, endedAt].
 */
async function buildShiftSummaryLines(guildId, discordId, robloxUsername, startedAt, endedAt) {
  const robloxId = await resolveRobloxIdForDiscordUser(discordId);
  if (!robloxId && !robloxUsername) return ['> **Summary:** *(no linked Roblox account to match actions against)*'];

  const orClauses = [];
  if (robloxId) orClauses.push({ loggedById: robloxId });
  if (robloxUsername) orClauses.push({ loggedByUsername: robloxUsername });

  const records = await ErlcPunishment.find({
    guildId,
    timestamp: { $gte: startedAt, $lte: endedAt },
    $or: orClauses
  }).catch(() => []);

  if (records.length === 0) return ['> **Summary:** No ERLC actions logged during this shift.'];

  const counts = { warning: 0, kick: 0, ban: 0, bolo: 0 };
  for (const r of records) counts[r.type] = (counts[r.type] || 0) + 1;

  const parts = [];
  if (counts.warning) parts.push(`${counts.warning} warning${counts.warning === 1 ? '' : 's'}`);
  if (counts.kick) parts.push(`${counts.kick} kick${counts.kick === 1 ? '' : 's'}`);
  if (counts.ban) parts.push(`${counts.ban} ban${counts.ban === 1 ? '' : 's'}`);
  if (counts.bolo) parts.push(`${counts.bolo} BOLO${counts.bolo === 1 ? '' : 's'} submitted`);

  return [`> **Summary:** ${parts.join(', ')} (${records.length} action${records.length === 1 ? '' : 's'} total).`];
}

/**
 * Starts a shift. Enforces: LOA exemption block, no duplicate active shift,
 * and (always, regardless of caller) that the member holds the
 * shift-eligible role — see the module-level note on why the in-game path
 * can't skip this.
 */
async function startShift(guild, { discordId, source = 'discord', robloxUsername = null }) {
  const member = await guild.members.fetch(discordId).catch(() => null);
  if (!member) return { ok: false, error: 'Could not find you in this server.' };

  if (!member.roles.cache.has(SHIFT_ELIGIBLE_ROLE_ID) && !member.roles.cache.has(TRAINER_ROLE_ID) && member.id !== member.guild.ownerId) {
    return { ok: false, error: 'not_eligible' };
  }

  if (await loa.isOnApprovedLOA(guild.id, discordId)) {
    return { ok: false, error: 'You are currently on an approved Leave of Absence and cannot clock into a shift.' };
  }

  const existing = await getActiveShift(guild.id, discordId);
  if (existing) {
    return { ok: false, error: existing.status === 'break' ? 'You are already on shift (on break).' : 'You are already on an active shift.' };
  }

  const shift = await Shift.create({
    guildId: guild.id, discordId, status: 'active', startedAt: new Date(),
    source, robloxUsername
  });

  await setShiftRoles(member, { onDuty: true, onBreak: false });

  const sent = await postShiftLog(guild, buildTransitionContainer(discordId, 'start', [
    `> **Source:** ${source === 'ingame' ? 'In-game (:log shift start)' : 'Discord'}`
  ]));
  if (sent) {
    shift.logMessageId = sent.id;
    shift.logChannelId = sent.channelId;
    await shift.save();
  }

  return { ok: true, shift };
}

async function pauseShift(guild, discordId) {
  const shift = await getActiveShift(guild.id, discordId);
  if (!shift) return { ok: false, error: 'You are not currently on shift.' };
  if (shift.status === 'break') return { ok: false, error: 'You are already on break.' };

  shift.status = 'break';
  shift.breakStartedAt = new Date();
  await shift.save();

  const member = await guild.members.fetch(discordId).catch(() => null);
  await setShiftRoles(member, { onDuty: false, onBreak: true });

  await postShiftLog(guild, buildTransitionContainer(discordId, 'break', [
    `> **On duty so far:** ${formatDuration(computeElapsedOnDutyMs(shift))}`
  ]));

  return { ok: true, shift };
}

async function resumeShift(guild, discordId) {
  const shift = await getActiveShift(guild.id, discordId);
  if (!shift) return { ok: false, error: 'You are not currently on shift.' };
  if (shift.status !== 'break') return { ok: false, error: 'You are not on break.' };

  const now = new Date();
  shift.totalBreakMs = (shift.totalBreakMs || 0) + Math.max(0, now.getTime() - shift.breakStartedAt.getTime());
  shift.breakStartedAt = null;
  shift.status = 'active';
  await shift.save();

  const member = await guild.members.fetch(discordId).catch(() => null);
  await setShiftRoles(member, { onDuty: true, onBreak: false });

  await postShiftLog(guild, buildTransitionContainer(discordId, 'resume', [
    `> **On duty so far:** ${formatDuration(computeElapsedOnDutyMs(shift))}`
  ]));

  return { ok: true, shift };
}

async function endShift(guild, { discordId, source = 'discord', forcedBy = null, autoReason = null }) {
  const shift = await getActiveShift(guild.id, discordId);
  if (!shift) return { ok: false, error: 'You are not currently on shift.' };

  const now = new Date();
  if (shift.status === 'break') {
    shift.totalBreakMs = (shift.totalBreakMs || 0) + Math.max(0, now.getTime() - shift.breakStartedAt.getTime());
    shift.breakStartedAt = null;
  }

  shift.status = 'ended';
  shift.endedAt = now;
  shift.durationMs = computeElapsedOnDutyMs(shift, now);
  if (forcedBy) {
    shift.source = 'admin_force_end';
    shift.adjustedBy = forcedBy;
  }
  await shift.save();

  const member = await guild.members.fetch(discordId).catch(() => null);
  await setShiftRoles(member, { onDuty: false, onBreak: false });

  const summaryLines = await buildShiftSummaryLines(guild.id, discordId, shift.robloxUsername, shift.startedAt, shift.endedAt);

  const durationNote = forcedBy
    ? ` (force-ended by <@${forcedBy}>)`
    : autoReason
      ? ` (${autoReason})`
      : '';

  await postShiftLog(guild, buildTransitionContainer(discordId, 'end', [
    `> **Duration:** ${formatDuration(shift.durationMs)}${durationNote}`,
    ...summaryLines
  ]));

  return { ok: true, shift };
}

const OFFLINE_STRIKE_THRESHOLD = 3; // ~45s across 15s polls before treating "not seen" as "actually left"

/**
 * Call this after every successful ER:LC player-list poll. Auto-ends any
 * open shift for someone who's no longer showing up in-game — this is
 * about leaving the ER:LC *game* server, not Discord, so it only fires off
 * the same online-players list the punishment poller already maintains.
 *
 * Uses a strike counter rather than ending on the very first miss, since a
 * single failed/empty poll shouldn't end someone's shift out from under
 * them — see OFFLINE_STRIKE_THRESHOLD.
 */
async function checkForOfflineShiftEnds(guild, onlinePlayers) {
  const openShifts = await Shift.find({ guildId: guild.id, status: { $in: ['active', 'break'] } });
  if (openShifts.length === 0) return;

  for (const shift of openShifts) {
    let robloxUsername = shift.robloxUsername;
    let robloxId = null;
    if (!robloxUsername) {
      // Discord-originated shift — resolve their linked Roblox account so
      // we have something to match against the player list.
      robloxId = await resolveRobloxIdForDiscordUser(shift.discordId);
    }

    if (!robloxUsername && !robloxId) {
      // No linked Roblox account at all — we have no way to tell if
      // they're still in-game, so leave this shift alone entirely rather
      // than guessing.
      continue;
    }

    const isOnline = onlinePlayers.some(p => {
      const [pName, pId] = (p.Player || '').split(':');
      if (robloxId && pId === robloxId) return true;
      if (robloxUsername && pName?.toLowerCase() === robloxUsername.toLowerCase()) return true;
      return false;
    });

    if (isOnline) {
      if (shift.offlineStrikes) {
        shift.offlineStrikes = 0;
        await shift.save().catch(err => console.error(`Failed to reset offlineStrikes for shift ${shift._id}:`, err));
      }
      continue;
    }

    shift.offlineStrikes = (shift.offlineStrikes || 0) + 1;
    if (shift.offlineStrikes < OFFLINE_STRIKE_THRESHOLD) {
      await shift.save().catch(err => console.error(`Failed to record offlineStrikes for shift ${shift._id}:`, err));
      continue;
    }

    console.log(`[Shift] Auto-ending shift for ${shift.discordId} — not seen in ER:LC for ${OFFLINE_STRIKE_THRESHOLD} consecutive polls.`);
    await endShift(guild, { discordId: shift.discordId, autoReason: 'left the ER:LC server' }).catch(err => {
      console.error(`Auto-end shift fault for ${shift.discordId}:`, err);
    });
  }
}

/** Sum of on-duty ms for a user across [weekStart, weekEnd), including live elapsed time from an ongoing shift. */
async function getWeeklyTotalMs(guildId, discordId, weekStart, weekEnd) {
  const shifts = await Shift.find({ guildId, discordId, startedAt: { $gte: weekStart, $lt: weekEnd } });
  let total = 0;
  for (const s of shifts) {
    total += s.status === 'ended' ? s.durationMs : computeElapsedOnDutyMs(s);
  }
  return total;
}

async function getWeeklyTrainingCount(guildId, discordId, weekStart, weekEnd) {
  return training.getWeeklyTrainingCount(guildId, discordId, weekStart, weekEnd);
}

/** Manual admin time adjustment — recorded as a completed Shift doc so it folds into weekly totals automatically. */
async function adjustTime(guild, { discordId, deltaMs, adjustedBy, reason }) {
  const now = new Date();
  const shift = await Shift.create({
    guildId: guild.id, discordId, status: 'ended',
    startedAt: now, endedAt: now, durationMs: deltaMs,
    source: deltaMs >= 0 ? 'admin_add' : 'admin_remove',
    adjustedBy, adjustedReason: reason || null
  });
  return { ok: true, shift };
}

const LOG_SHIFT_REGEX = /^:log\s+shift\s+(start|end|pause|time)\s*$/i;

async function sendShiftPm(guild, username, message) {
  const target = String(username || '').trim();
  if (!target) return false;
  try {
    await erlc.sendCommand(guild.id, `:pm ${target} ${String(message).replace(/[\r\n]+/g, ' ').slice(0, 175)}`);
    return true;
  } catch (err) {
    console.error(`[Shift PM] Could not message ${target}:`, err.message);
    return false;
  }
}

/**
 * Recognizes and dispatches ":log shift start/pause/end/time" from the
 * PRC CommandLogs poll. Returns true if the command text matched at
 * all (regardless of whether the action actually succeeded — e.g. an
 * ineligible or unverified account still counts as "matched" so the
 * webhook listener doesn't also try other parsers against it).
 */
async function handleInGameShiftCommand(guild, { loggedByUsername, loggedById, commandText }) {
  const match = (commandText || '').trim().match(LOG_SHIFT_REGEX);
  if (!match) return false;

  const action = match[1].toLowerCase();
  const member = await resolveDiscordMemberFromRoblox(guild, loggedById);

  if (!member) {
    console.log(`[Shift CommandLogs] "${commandText}" from ${loggedByUsername}:${loggedById} ignored — no verified/linked Discord account.`);
    await sendShiftPm(guild, loggedByUsername,
      'Link your Roblox account to Discord before using shift commands.');
    return true;
  }

  if (action === 'time') {
    const current = await getActiveShift(guild.id, member.id);
    if (!current) {
      await sendShiftPm(guild, loggedByUsername, 'You are currently off duty.');
    } else {
      const breakNote = current.status === 'break' ? ' You are currently on break.' : '';
      await sendShiftPm(guild, loggedByUsername,
        `Your current on-duty time is ${formatDuration(computeElapsedOnDutyMs(current))}.${breakNote}`);
    }
    return true;
  }

  let result;
  let transition = action;
  if (action === 'start') {
    // No dedicated in-game "resume" command was specified — if they're
    // currently on break, treat ":log shift start" as resuming rather than
    // rejecting it as "already on shift".
    const existing = await getActiveShift(guild.id, member.id);
    result = existing?.status === 'break'
      ? await resumeShift(guild, member.id)
      : await startShift(guild, { discordId: member.id, source: 'ingame', robloxUsername: loggedByUsername });
    if (existing?.status === 'break') transition = 'resume';
  } else if (action === 'pause') {
    result = await pauseShift(guild, member.id);
  } else {
    result = await endShift(guild, { discordId: member.id, source: 'ingame' });
  }

  if (!result.ok) {
    const reason = result.error === 'not_eligible'
      ? 'You do not have the required role to use shift commands.'
      : result.error || 'The shift command could not be completed.';
    console.log(`[Shift CommandLogs] "${commandText}" from ${loggedByUsername} did not apply: ${reason}`);
    await sendShiftPm(guild, loggedByUsername, reason);
    return true;
  }

  const elapsed = formatDuration(computeElapsedOnDutyMs(result.shift));
  const confirmations = {
    start: `Your shift has started. On-duty time: ${elapsed}.`,
    resume: `Your shift has resumed. On-duty time: ${elapsed}.`,
    pause: `Your shift is paused. On-duty time: ${elapsed}.`,
    end: `Your shift has ended. Total on-duty time: ${formatDuration(result.shift.durationMs)}.`
  };
  await sendShiftPm(guild, loggedByUsername, confirmations[transition]);
  return true;
}

/**
 * Builds the /shift manage control panel — current status, this week's
 * progress toward quota, and buttons wired to the same start/break/resume/
 * end functions above. Used both for the initial /shift manage reply and
 * to refresh the panel in place after a button press.
 */
async function buildManagePanel(guild, discordId) {
  const shift = await getActiveShift(guild.id, discordId);
  const weekStart = getWeekStart();
  const weekEnd = getWeekEnd(weekStart);
  const weeklyMs = await getWeeklyTotalMs(guild.id, discordId, weekStart, weekEnd);
  const member = await guild.members.fetch(discordId).catch(() => null);
  const isTrainer = member?.roles.cache.has(TRAINER_ROLE_ID) || false;
  const trainingCount = isTrainer ? await getWeeklyTrainingCount(guild.id, discordId, weekStart, weekEnd) : 0;
  const pct = Math.min(100, Math.round((weeklyMs / WEEKLY_QUOTA_MS) * 100));
  const onLOA = await loa.isOnApprovedLOA(guild.id, discordId);

  let statusLine;
  if (onLOA) statusLine = `${loa.LOA_EMOJI} On Approved LOA`;
  else if (!shift) statusLine = 'Off Duty';
  else if (shift.status === 'break') statusLine = `<:clock_var_2:1515840425628270653> On Break (${formatDuration(computeElapsedOnDutyMs(shift))} on duty so far)`;
  else statusLine = `<a:checkmark:1482036290022015014> On Duty (${formatDuration(computeElapsedOnDutyMs(shift))} so far)`;

  const container = new ContainerBuilder()
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(
      `### <:shield1:1515840442023805089> Shift Manager\n` +
      `> **Status:** ${statusLine}\n` +
      `> **Shift quota:** ${formatDuration(weeklyMs)} / ${formatDuration(WEEKLY_QUOTA_MS)} (${pct}%)` +
      (isTrainer ? `\n> **Training quota:** ${Math.min(trainingCount, TRAINER_WEEKLY_TRAINING_QUOTA)}/${TRAINER_WEEKLY_TRAINING_QUOTA} completed training this week` : '') +
      (onLOA ? `\n-# Exempt from quota while on LOA — shift actions are disabled.` : '')
    ))
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`shift_manage_start_${discordId}`).setLabel('Go On-Duty').setStyle(ButtonStyle.Success).setDisabled(onLOA || !!shift),
        new ButtonBuilder().setCustomId(`shift_manage_break_${discordId}`).setLabel('Go On Break').setStyle(ButtonStyle.Secondary).setDisabled(onLOA || !shift || shift.status === 'break'),
        new ButtonBuilder().setCustomId(`shift_manage_resume_${discordId}`).setLabel('Resume').setStyle(ButtonStyle.Success).setDisabled(onLOA || !shift || shift.status !== 'break'),
        new ButtonBuilder().setCustomId(`shift_manage_end_${discordId}`).setLabel('End Shift').setStyle(ButtonStyle.Danger).setDisabled(onLOA || !shift)
      )
    );

  return { components: [container] };
}

/**
 * Builds the /shift admin panel for a specific staff member — their
 * current status/quota progress (same as buildManagePanel, but for
 * whoever's being managed rather than the viewer), plus buttons to add or
 * remove time (each opens a modal for minutes + reason) and force-end
 * their shift. Routed centrally through index.js's shift_admin_ /
 * shift_admin_modal_ handlers rather than a local collector, matching how
 * buildManagePanel's own buttons are wired — so, unlike a time-limited
 * panel, this one stays usable for as long as the admin needs it.
 */
async function buildAdminPanel(guild, targetId, invokerId) {
  const shift = await getActiveShift(guild.id, targetId);
  const weekStart = getWeekStart();
  const weekEnd = getWeekEnd(weekStart);
  const weeklyMs = await getWeeklyTotalMs(guild.id, targetId, weekStart, weekEnd);
  const member = await guild.members.fetch(targetId).catch(() => null);
  const isTrainer = member?.roles.cache.has(TRAINER_ROLE_ID) || false;
  const trainingCount = isTrainer ? await getWeeklyTrainingCount(guild.id, targetId, weekStart, weekEnd) : 0;
  const pct = Math.min(100, Math.round((weeklyMs / WEEKLY_QUOTA_MS) * 100));

  let statusLine;
  if (!shift) statusLine = 'Off Duty';
  else if (shift.status === 'break') statusLine = `<:clock_var_2:1515840425628270653> On Break (${formatDuration(computeElapsedOnDutyMs(shift))} on duty so far)`;
  else statusLine = `<a:checkmark:1482036290022015014> On Duty (${formatDuration(computeElapsedOnDutyMs(shift))} so far)`;

  const container = new ContainerBuilder()
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(
      `### <:shield1:1515840442023805089> Shift Admin — <@${targetId}>\n` +
      `> **Status:** ${statusLine}\n` +
      `> **Shift quota:** ${formatDuration(weeklyMs)} / ${formatDuration(WEEKLY_QUOTA_MS)} (${pct}%)` +
      (isTrainer ? `\n> **Training quota:** ${Math.min(trainingCount, TRAINER_WEEKLY_TRAINING_QUOTA)}/${TRAINER_WEEKLY_TRAINING_QUOTA} completed training this week` : '')
    ))
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`shift_admin_add_${targetId}_${invokerId}`).setLabel('Add Time').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`shift_admin_remove_${targetId}_${invokerId}`).setLabel('Remove Time').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`shift_admin_forceend_${targetId}_${invokerId}`).setLabel('Force End Shift').setStyle(ButtonStyle.Danger).setDisabled(!shift)
      )
    );

  return { components: [container] };
}

module.exports = {
  startShift,
  pauseShift,
  resumeShift,
  endShift,
  adjustTime,
  handleInGameShiftCommand,
  checkForOfflineShiftEnds,
  buildManagePanel,
  buildAdminPanel,
  getActiveShift,
  getWeeklyTotalMs,
  getWeeklyTrainingCount,
  computeElapsedOnDutyMs,
  resolveDiscordMemberFromRoblox,
  formatDuration,
  getWeekStart,
  getWeekEnd,
  getWeekKey,
  SHIFT_ELIGIBLE_ROLE_ID,
  ON_DUTY_ROLE_ID,
  ON_BREAK_ROLE_ID,
  SHIFT_ADMIN_ROLE_ID,
  SHIFT_LOG_CHANNEL_ID,
  WEEKLY_QUOTA_MS,
  TRAINER_ROLE_ID,
  TRAINER_WEEKLY_TRAINING_QUOTA
};
