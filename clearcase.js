const { SlashCommandBuilder, PermissionFlagsBits, MessageFlags } = require('discord.js');
const { ContainerBuilder, TextDisplayBuilder } = require('@discordjs/builders');
const ModCase = require('../models/ModCase');
const { requireConfiguredRole } = require('../utils/permissions');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('clearcase')
        .setDescription('Remove a case from the database and alert the user.')
        .addStringOption(option => option.setName('id').setDescription('The Case ID to clear').setRequired(true)),

    async execute(interaction) {
        if (!(await requireConfiguredRole(interaction, 'moderationRoles'))) return;

        const id = interaction.options.getString('id').toUpperCase();
        const targetCase = await ModCase.findOne({ caseId: id });

        if (!targetCase) {
            const failNotify = new ContainerBuilder()
                .addTextDisplayComponents(new TextDisplayBuilder().setContent(`### <:hazard:1516053028258451456> Error\nNo case found matching ID \`${id}\`.`));
            return interaction.reply({ components: [failNotify], flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral });
        }

        try {
            const targetUser = await interaction.client.users.fetch(targetCase.userId).catch(() => null);
            if (targetUser) {
                const dmLayout = new ContainerBuilder()
                    .addTextDisplayComponents(
                        new TextDisplayBuilder().setContent(`### <:confetti:1515840427251597332> Record Structural Update\nAn infraction record on your profile from **${interaction.guild.name}** containing **Case ID:** \`${id}\` has been formally wiped and purged.`)
                    );
                await targetUser.send({ components: [dmLayout], flags: MessageFlags.IsComponentsV2 });
            }
        } catch (dmError) {
            console.log(`Couldn't DM user ${targetCase.userId}`);
        }

        await ModCase.deleteOne({ caseId: id });

        const successNotify = new ContainerBuilder()
            .addTextDisplayComponents(
                new TextDisplayBuilder().setContent(`### <a:checkmark:1482036290022015014> Case Cleared & User Notified\nSuccessfully wiped Case ID \`${id}\` from history log registries.`)
            );

        await interaction.reply({ components: [successNotify], flags: MessageFlags.IsComponentsV2 });
    }
};