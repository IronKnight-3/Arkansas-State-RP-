const { SlashCommandBuilder, PermissionFlagsBits, ChannelType, MessageFlags, ContainerBuilder, TextDisplayBuilder } = require('discord.js');
const mongoose = require('mongoose');
const { denyMissingPermission } = require('../utils/permissions');

let Lockdown;
try {
  Lockdown = require('../models/Lockdown');
} catch (e) {
  Lockdown = mongoose.models.Lockdown || mongoose.model('Lockdown', new mongoose.Schema({
    channelId: String,
    overwrites: Array
  }));
}

const EXCLUDED_CATEGORY_ID = '1459609025783136392';

/**
 * Locks or unlocks all text channels (except the excluded category),
 * backing up/restoring permission overwrites via the Lockdown model.
 * Exported so anti-raid detection can trigger this automatically, not
 * just the manual /lockdown command.
 */
async function performLockdown(guild, action) {
  const channels = await guild.channels.fetch();
  let modifiedCount = 0;

  if (action === 'lock') {
    for (const [, channel] of channels) {
      if (channel.type !== ChannelType.GuildText || channel.parentId === EXCLUDED_CATEGORY_ID) continue;

      const currentOverwrites = channel.permissionOverwrites.cache.map(overwrite => ({
        id: overwrite.id,
        type: overwrite.type,
        allow: overwrite.allow.bitfield.toString(),
        deny: overwrite.deny.bitfield.toString()
      }));

      await Lockdown.findOneAndUpdate(
        { channelId: channel.id },
        { channelId: channel.id, overwrites: currentOverwrites },
        { upsert: true, new: true }
      );

      await channel.permissionOverwrites.edit(guild.roles.everyone, { SendMessages: false }).catch(() => null);
      modifiedCount++;
    }
    return { action: 'lock', modifiedCount };
  }

  if (action === 'unlock') {
    for (const [, channel] of channels) {
      if (channel.type !== ChannelType.GuildText || channel.parentId === EXCLUDED_CATEGORY_ID) continue;

      const savedData = await Lockdown.findOne({ channelId: channel.id });

      if (savedData && savedData.overwrites.length > 0) {
        const formattedOverwrites = savedData.overwrites.map(o => ({
          id: o.id,
          type: o.type,
          allow: BigInt(o.allow),
          deny: BigInt(o.deny)
        }));
        await channel.permissionOverwrites.set(formattedOverwrites).catch(() => null);
        await Lockdown.deleteOne({ channelId: channel.id });
      } else {
        await channel.permissionOverwrites.edit(guild.roles.everyone, { SendMessages: null }).catch(() => null);
      }
      modifiedCount++;
    }
    return { action: 'unlock', modifiedCount };
  }

  throw new Error(`Unknown lockdown action: ${action}`);
}

module.exports = {
  performLockdown,

  data: new SlashCommandBuilder()
    .setName('lockdown')
    .setDescription('Locks server channels or safely restores their previous permission state.')
    .addStringOption(option =>
      option.setName('action')
        .setDescription('Lock down channels or Restore/Unlock them')
        .setRequired(true)
        .addChoices(
          { name: 'Lock', value: 'lock' },
          { name: 'Unlock / Restore State', value: 'unlock' }
        )
    ),

  async execute(interaction) {
    if (!interaction.member.permissions.has(PermissionFlagsBits.ManageChannels) && interaction.user.id !== interaction.guild.ownerId) {
      return denyMissingPermission(interaction, 'Manage Channels');
    }

    if (mongoose.connection.readyState !== 1) {
      return interaction.reply({
        content: '<a:xmark:1482372774684000306> Database processing clusters are offline.',
        flags: MessageFlags.Ephemeral
      });
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const action = interaction.options.getString('action');

    try {
      const { modifiedCount } = await performLockdown(interaction.guild, action);

      const container = new ContainerBuilder()
        .addTextDisplayComponents(
          new TextDisplayBuilder().setContent(
            action === 'lock'
              ? `### <:hazard:1516053028258451456> Server Locked Down\nSuccessfully locked \`${modifiedCount}\` text channels and cached original permissions.`
              : `### <a:checkmark:1482036290022015014> Server Unlocked\nSuccessfully restored \`${modifiedCount}\` channels to their previous permission state.`
          )
        );

      return interaction.editReply({ components: [container], flags: MessageFlags.IsComponentsV2 });
    } catch (error) {
      console.error('Lockdown fault:', error);
      return interaction.editReply({ content: `<a:xmark:1482372774684000306> An error occurred: \`${error.message}\`` });
    }
  }
};