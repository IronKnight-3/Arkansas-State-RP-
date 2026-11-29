const { SlashCommandBuilder, MessageFlags, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { ContainerBuilder, TextDisplayBuilder } = require('@discordjs/builders');
const ModCase = require('../models/ModCase');
const { requireConfiguredRole } = require('../utils/permissions');
const { getChannelId, getGuildConfig } = require('../utils/guildConfig');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('ban')
        .setDescription('Ban a member permanently from the server.')
        .addUserOption(option => option.setName('target').setDescription('The user to ban').setRequired(true))
        .addStringOption(option => option.setName('reason').setDescription('Reason for the ban').setRequired(true)),

    async execute(interaction) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        // Per-guild configurable (see /config) — replaces the old hardcoded
        // AUTHORIZED_ROLES list. Owner bypass is built into requireConfiguredRole.
        if (!(await requireConfiguredRole(interaction, 'highModRoles'))) return;

        const targetUser = interaction.options.getUser('target');
        const reason = interaction.options.getString('reason');
        const caseId = `BAN-${Math.random().toString(36).substring(2, 7).toUpperCase()}`;

        try {
            await interaction.guild.members.ban(targetUser.id, { reason });
        } catch (err) {
            return interaction.followUp({ content: `<a:xmark:1482372774684000306> Discord could not ban this user: ${err.message}`, flags: MessageFlags.Ephemeral });
        }

        let caseRecorded = true;
        try {
            await ModCase.create({ userId: targetUser.id, caseId, moderatorId: interaction.user.id, action: 'ban', reason, timestamp: new Date() });
        } catch (err) {
            caseRecorded = false;
            console.error('DB Error saving ban case:', err);
        }

        const config = await getGuildConfig(interaction.guild.id);
        const appealUrl = config.settings?.banAppealUrl;

        // Link buttons require a real URL — only add the button if one's
        // configured, rather than sending a broken link.
        const appealButtonRow = appealUrl
            ? new ActionRowBuilder().addComponents(
                new ButtonBuilder()
                    .setLabel('Submit Appeal')
                    .setStyle(ButtonStyle.Link)
                    .setURL(appealUrl)
              )
            : null;

        const dmContainer = new ContainerBuilder()
            .addTextDisplayComponents(
                new TextDisplayBuilder().setContent(
                    `# <:hazard:1516053028258451456> Permanent Server Ban Applied\n` +
                    `You have been banned from **${interaction.guild.name}**.\n\n` +
                    `* **<:folder:1509564562322751719> Case ID:** \`${caseId}\`\n` +
                    `* **<:document:1515840428996562946> Reason:** ${reason}\n\n` +
                    `This access termination is active across our network. You may register an appeal directly with administration below.`
                )
            );
        if (appealButtonRow) dmContainer.addActionRowComponents(appealButtonRow);

        let dmSent = false;
        try {
            await targetUser.send({ 
                components: [dmContainer.toJSON()], 
                flags: MessageFlags.IsComponentsV2 
            });
            dmSent = true;
        } catch (e) {}

        const modLogId = await getChannelId(interaction.guild.id, 'modLog');
        const logChannel = modLogId ? await interaction.guild.channels.fetch(modLogId).catch(() => null) : null;
        if (logChannel) {
            const moderationLogLayout = new ContainerBuilder()
                .addTextDisplayComponents(
                    new TextDisplayBuilder().setContent(
                        `### <:hazard:1516053028258451456> Mod Log: User Banned\n` +
                        `* **<:members:1509563971190001764> Target User:** <@${targetUser.id}> (\`${targetUser.id}\`)\n` +
                        `* **<:staff:1535976101682090005> Moderator:** <@${interaction.user.id}>\n` +
                        `* **<:folder:1509564562322751719> Case ID:** \`${caseId}\`\n` +
                        `* **<:document:1515840428996562946> Reason:** ${reason}\n` +
                        `* **<:arrow_right:1515840416107466853> Date:** <t:${Math.floor(Date.now() / 1000)}:F>`
                    )
                );
            await logChannel.send({ components: [moderationLogLayout], flags: MessageFlags.IsComponentsV2 }).catch(err => console.error('Ban log send failed:', err.message));
        }

        const staffConfirmation = new ContainerBuilder()
            .addTextDisplayComponents(
                new TextDisplayBuilder().setContent(
                    `### <a:checkmark:1482036290022015014> Ban Action Finalized\n` +
                    `* **User:** **${targetUser.username}** (\`${targetUser.id}\`)\n` +
                    `* **Case ID:** \`${caseId}\`\n` +
                    (caseRecorded ? '' : '* **Warning:** The action succeeded, but its database case could not be saved.\n') +
                    `* **DM Delivered with Appeal:** ${dmSent ? '<a:checkmark:1482036290022015014> Yes' : '<a:xmark:1482372774684000306> No'}`
                )
            );

        return await interaction.followUp({ components: [staffConfirmation], flags: MessageFlags.IsComponentsV2 });
    }
};
