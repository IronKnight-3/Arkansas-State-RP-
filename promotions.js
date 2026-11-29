const {
  ContainerBuilder, TextDisplayBuilder, SeparatorBuilder, SeparatorSpacingSize,
  MediaGalleryBuilder, MediaGalleryItemBuilder, MessageFlags
} = require('discord.js');
const Promotion = require('../models/Promotion');
const { getMemberRank, getRank, computeFinalRoleIds, computeRevertedRoleIds } = require('./ranks');

// Where every promotion — manual or automatic — gets announced, regardless
// of which channel /promote was run from (or that there was no channel at
// all, for automatic ones).
const PROMOTION_CHANNEL_ID = '1459609024805732368';

const DOT = '<:dot_Blue:1516055559219187732>';
const CHECK = '<a:checkmark:1482036290022015014>';
const XMARK = '<a:xmark:1482372774684000306>';

function rankMention(rank) {
  return rank ? `<@&${rank.id}>` : 'None';
}

/**
 * Builds the promotion announcement exactly per the provided Components V2
 * layout: banner -> separator -> info text -> separator -> banner. No
 * top-level `content` field alongside IsComponentsV2 — that combination
 * crashes, and once a message carries the V2 flag every future edit to it
 * needs the flag too (see the recurring-bug note in utils/permissions.js's
 * sibling files).
 */
function buildPromotionAnnouncement({ promoterId, targetId, oldRank, newRank, reason, notes }) {
  const timestampUnix = Math.floor(Date.now() / 1000);
  const text =
    `## <:cheers:1515840421727834214>  Staff Promotion\n` +
    `-# CC: <@${promoterId}> | <@${targetId}>\n` +
    `-# <t:${timestampUnix}:F>\n` +
    `> We\u00b4d like to congratulate <@${targetId}> on being promoted to <@&${newRank.id}> \n` +
    `### Promotion Information:\n` +
    `${DOT} **Promoted:** <@${targetId}>\n` +
    `${DOT} **Promoted by:** <@${promoterId}>\n\n` +
    `> ${DOT} **Old Rank:** ${rankMention(oldRank)}\n` +
    `> ${DOT} **New Rank:** <@&${newRank.id}>\n\n` +
    `- **Reason:** \`${reason}\`\n` +
    `-# Notes: ${notes || 'None provided'}`;

  return new ContainerBuilder()
    .addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems(
        new MediaGalleryItemBuilder().setURL('https://cdn.discordapp.com/attachments/1459609025254527205/1576574952528675008/Arkansas-promotions.png?ex=6b0d6b58&is=6b0c19d8&hm=fa6f00310ee13940ec7a77a1c9ff483f11bd319c95271ba87751dd6edb5aad5f&')
      )
    )
    .addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true))
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(text))
    .addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true))
    .addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems(
        new MediaGalleryItemBuilder().setURL('https://cdn.discordapp.com/attachments/1459609025254527205/1576582919118655709/Arkansas-footer.png?ex=6b0d72c3&is=6b0c2143&hm=cb41bdd6a8bfbe281e2c4567ea2fc7b3f039b3630223dda25c86ba5814c9545c')
      )
    );
}

/**
 * Makes sure the bot's own top role sits above every role in `roleIds`
 * before touching anything — shared by both applying and voiding a
 * promotion, since voiding can need to remove roles just as senior as
 * applying needs to add them.
 */
async function assertRoleHierarchy(guild, roleIds) {
  const botMember = await guild.members.fetch(guild.client.user.id);
  for (const id of roleIds) {
    const role = guild.roles.cache.get(id);
    if (!role) return `A required role (\`${id}\`) no longer exists in this server.`;
    if (role.position >= botMember.roles.highest.position) {
      return `I can't manage ${role} — it sits higher than my own highest role.`;
    }
  }
  return null;
}

/**
 * Applies a promotion end-to-end: role diff + role.set(), the announcement
 * post, a DM to the person promoted, and a Promotion log entry (so both
 * the manual 7-day cooldown check and streak/audit history see it — and so
 * /promotion history and /promotion void have something to work with).
 * Shared by commands/promote.js (manual) and utils/autoPromotion.js
 * (automatic quota-based) so both promotion paths behave identically once
 * a target rank has been decided on — everything rank-specific (who's
 * allowed to promote whom, the cooldown warning, "promotion only goes up"
 * checks) stays in the caller.
 *
 * @param {import('discord.js').Guild} guild
 * @param {import('discord.js').GuildMember} targetMember
 * @param {object} newRank - a RANKS entry from utils/ranks.js
 * @param {object} opts
 * @param {string} opts.promotedById - Discord user ID credited as promoter
 *   (the bot's own client.user.id for automatic promotions)
 * @param {string} opts.reason
 * @param {string} [opts.notes]
 * @param {boolean} [opts.cooldownOverridden]
 * @returns {Promise<{ok: true, oldRank: object|null, announced: boolean, dmSent: boolean} | {ok: false, error: string}>}
 */
async function applyPromotion(guild, targetMember, newRank, opts) {
  const { promotedById, reason, notes = null, cooldownOverridden = false } = opts;
  const currentRank = getMemberRank(targetMember);
  const { finalRoleIds, idsToAdd } = computeFinalRoleIds(targetMember, newRank);

  const hierarchyError = await assertRoleHierarchy(guild, idsToAdd);
  if (hierarchyError) return { ok: false, error: hierarchyError };

  try {
    await targetMember.roles.set([...finalRoleIds], reason ? reason.slice(0, 512) : `Promoted to ${newRank.name}`);
  } catch (err) {
    return { ok: false, error: `Discord rejected the role update: ${err.message}` };
  }

  const announcement = buildPromotionAnnouncement({
    promoterId: promotedById,
    targetId: targetMember.id,
    oldRank: currentRank,
    newRank,
    reason,
    notes
  });

  let announced = false;
  let announcementMessageId = null;
  const channel = await guild.channels.fetch(PROMOTION_CHANNEL_ID).catch(() => null);
  if (channel) {
    await channel.send({ components: [announcement], flags: MessageFlags.IsComponentsV2 })
      .then(msg => { announced = true; announcementMessageId = msg.id; })
      .catch(err => console.error('Failed to send promotion announcement:', err));
  }

  // Best-effort DM of the same embed to whoever got promoted. DMs closed
  // is common and not worth failing the whole promotion over.
  let dmSent = false;
  await targetMember.send({ components: [announcement], flags: MessageFlags.IsComponentsV2 })
    .then(() => { dmSent = true; })
    .catch(() => {}); // closed DMs, blocked bot, etc. — silently fine

  await Promotion.create({
    guildId: guild.id,
    discordId: targetMember.id,
    oldRankId: currentRank?.id || null,
    oldRankName: currentRank?.name || null,
    newRankId: newRank.id,
    newRankName: newRank.name,
    promotedById,
    reason,
    notes,
    cooldownOverridden,
    announcementMessageId
  });

  return { ok: true, oldRank: currentRank, announced, dmSent };
}

/**
 * Reverses a promotion: rolls the member's roles back to whatever they
 * were immediately before it (including dropping the High Rank badge if
 * the reverted-to rank no longer qualifies for it — see
 * computeRevertedRoleIds), deletes the original announcement if it can
 * find it, posts a short voided notice in its place, DMs the affected
 * member, and removes the Promotion record entirely so cooldown checks
 * and /promotion history stop seeing it.
 *
 * If the member has since left the server, roles obviously can't be
 * touched — the record is still deleted, but the caller is told so it can
 * explain that to whoever ran /promotion void.
 *
 * @param {import('discord.js').Guild} guild
 * @param {object} promotionDoc - a Promotion mongoose document (the one being voided)
 * @param {object} opts
 * @param {string} opts.voidedById
 * @param {string} [opts.reason]
 * @returns {Promise<{ok: true, memberLeft: boolean, dmSent: boolean} | {ok: false, error: string}>}
 */
async function voidPromotion(guild, promotionDoc, opts) {
  const { voidedById, reason = null } = opts;
  const oldRank = promotionDoc.oldRankId ? getRank(promotionDoc.oldRankId) : null;

  const targetMember = await guild.members.fetch(promotionDoc.discordId).catch(() => null);
  let dmSent = false;

  if (targetMember) {
    const revertedRoleIds = computeRevertedRoleIds(targetMember, oldRank);
    // We need hierarchy room for both whatever comes off AND whatever (if
    // anything) gets re-added.
    const currentIds = new Set(targetMember.roles.cache.keys());
    const touchedIds = new Set([...currentIds].filter(id => !revertedRoleIds.has(id))
      .concat([...revertedRoleIds].filter(id => !currentIds.has(id))));

    const hierarchyError = await assertRoleHierarchy(guild, touchedIds);
    if (hierarchyError) return { ok: false, error: hierarchyError };

    try {
      await targetMember.roles.set([...revertedRoleIds], `Promotion to ${promotionDoc.newRankName} voided by ${voidedById}${reason ? `: ${reason}` : ''}`);
    } catch (err) {
      return { ok: false, error: `Discord rejected the role update: ${err.message}` };
    }

    await targetMember.send({
      components: [new ContainerBuilder().addTextDisplayComponents(new TextDisplayBuilder().setContent(
        `### ${XMARK} Promotion Voided\n` +
        `Your promotion to **${promotionDoc.newRankName}** has been voided.\n` +
        `${DOT} **Reverted to:** ${rankMention(oldRank)}\n` +
        `${DOT} **Reason:** ${reason || 'No reason provided'}`
      ))],
      flags: MessageFlags.IsComponentsV2
    }).then(() => { dmSent = true; }).catch(() => {});
  }

  const channel = await guild.channels.fetch(PROMOTION_CHANNEL_ID).catch(() => null);
  if (channel) {
    if (promotionDoc.announcementMessageId) {
      await channel.messages.delete(promotionDoc.announcementMessageId).catch(() => {}); // may already be gone — fine
    }
    await channel.send({
      components: [new ContainerBuilder().addTextDisplayComponents(new TextDisplayBuilder().setContent(
        `### ${CHECK} Promotion Voided\n` +
        `<@${voidedById}> voided <@${promotionDoc.discordId}>'s promotion to **${promotionDoc.newRankName}**` +
        `${oldRank ? ` — reverted to ${rankMention(oldRank)}` : ' — reverted to no rank'}.\n` +
        `-# Reason: ${reason || 'No reason provided'}`
      ))],
      flags: MessageFlags.IsComponentsV2,
      allowedMentions: { parse: [] }
    }).catch(err => console.error('Failed to post promotion-voided notice:', err));
  }

  await Promotion.deleteOne({ _id: promotionDoc._id });

  return { ok: true, memberLeft: !targetMember, dmSent };
}

module.exports = { PROMOTION_CHANNEL_ID, buildPromotionAnnouncement, applyPromotion, voidPromotion };
