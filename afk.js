const { SlashCommandBuilder, MessageFlags, ContainerBuilder, TextDisplayBuilder } = require('discord.js');
const mongoose = require('mongoose');
const Afk = require('../models/Afk');

const settings = {
  offlineEmoji: '<:_offline:1516101632419561643>'
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('afk')
    .setDescription('Set an AFK status that notifies users who mention you.')
    .addStringOption(option =>
      option.setName('reason')
        .setDescription('Why are you going away? (Optional)')
        .setRequired(false)),

  async execute(interaction) {
    if (mongoose.connection.readyState !== 1) {
      return interaction.reply({
        content: settings.offlineEmoji + 'Unable to set AFK parameters. Try again shortly.'
      });
    }

    const rawReason = interaction.options.getString('reason') || 'AFK';

    // ── Block @everyone, @here, and Role Pings ──
    if (/@everyone|@here|<@&\d+>/.test(rawReason)) {
      return interaction.reply({
        content: '<a:xmark:1482372774684000306> Your AFK reason cannot contain `@everyone`, `@here`, or role mentions.'
      });
    }

    const reason = rawReason;
    await interaction.deferReply();

    // ── Build the ComponentsV2 Container ──
    const afkContainer = new ContainerBuilder()
       // Sleek dark theme color
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          `# <:check_mark:1515840419848786012> AFK Active\n` +
          `> <:arrow_right:1515840416107466853> **Reason:** ${reason}\n\n` +
          `-# *Typing in any channel will remove this status.*`
        )
      );

    // ── Database Updates & Reply ──
    if (await Afk.findOne({ userId: interaction.user.id })) {
      await Afk.findOneAndUpdate(
        { userId: interaction.user.id },
        { 
          guildId: interaction.guild.id, 
          reason: reason, 
          timestamp: new Date() 
        },
        { new: true }
      );

      return interaction.editReply({ 
        components: [afkContainer],
        flags: [MessageFlags.IsComponentsV2, MessageFlags.SuppressEmbeds]
      });
    }
    
    await Afk.findOneAndUpdate(
      { userId: interaction.user.id },
      { 
        guildId: interaction.guild.id, 
        reason: reason, 
        timestamp: new Date() 
      },
      { upsert: true, new: true }
    );

    return interaction.editReply({ 
      components: [afkContainer],
      flags: [MessageFlags.IsComponentsV2, MessageFlags.SuppressEmbeds]
    });
  }
};