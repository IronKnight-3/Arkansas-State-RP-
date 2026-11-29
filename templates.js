// Defines which text/embed content is customizable through /config
// template-edit, per template key. Each template has up to 5 fields
// (Discord's hard limit on TextInputs per modal), each with a default
// matching whatever was hardcoded before this system existed — so a
// server that never touches /config gets byte-for-byte the same output
// as before.
//
// To add a new customizable embed elsewhere in the bot: add an entry
// here, then read it via getTemplate(guildId, key) at render time instead
// of using the hardcoded string directly (see utils/tickets.js's
// buildPanelContainer for the reference implementation).
//
// Supported variable tokens (see applyTemplateVars) usable in any field:
//   {server} — guild name
//   {owner}  — @mention of the guild owner

const TEMPLATE_DEFINITIONS = {
  ticketPanel: {
    label: 'Ticket Panel',
    description: 'The support panel message posted by /ticket setup.',
    fields: [
      {
        key: 'heading',
        label: 'Heading',
        style: 'Short',
        maxLength: 100,
        default: '## <:Arkansas_Logo:1576645425304183095>>  Washington DC Roleplay Support Hub'
      },
      {
        key: 'welcomeText',
        label: 'Welcome Text',
        style: 'Paragraph',
        maxLength: 500,
        default: '> Welcome to the ***WDCRP*** support Hub where you can get support by our Staff Team!  \nBelow you will find our Ticket types and guidelines for it.'
      },
      {
        key: 'supportInfoText',
        label: 'Support Info Text',
        style: 'Paragraph',
        maxLength: 800,
        default:
          '<:dot_Blue:1516055559219187732>  **General Support:** \n-# For basic everyday questions and reporting Users.\n' +
          '<:dot_Blue:1516055559219187732> **Partnership Support:**\n-# For requesting partnerships with ***WDCRP***.\n' +
          '<:dot_Blue:1516055559219187732> **High Rank Support:**\n-# For reporting Staff members and appealing moderation action.\n' +
          '<:dot_Blue:1516055559219187732> **Management Support:**\n-# For reporting High Rank members, marketplace claims and important inquirys.\n' +
          '<:dot_Blue:1516055559219187732> **Directive Support:**\n-# Highest form of support you can get, emergencies only.'
      },
      {
        key: 'guidelinesText',
        label: 'Guidelines Text',
        style: 'Paragraph',
        maxLength: 500,
        default: '> To ensure fast support we have guidelines for our Tickets, not following those will get you blacklisted from our ticket system.\n* -  Stay Respectfull\n* - Awnser all questions truthfully\n* - Remain active within the ticket\n'
      },
      {
        key: 'topBannerUrl',
        label: 'Top Banner Image URL',
        style: 'Short',
        maxLength: 300,
        default: 'https://cdn.discordapp.com/attachments/1459609025254527205/1516045816618291200/assistance.png?ex=6a79b9b1&is=6a786831&hm=74a3c543981c37d7de36a99ac1886dab97408c81b80ef8f0046b6a66c34df2cf'
      }
    ]
  }
  // Add more template keys here as more embeds get made editable —
  // e.g. bottomBannerUrl could move into a second "ticketPanelBanners"
  // template if a 6th field is ever needed (5-field modal limit means
  // it doesn't fit alongside the 5 above).
};

/** Replaces the small set of supported {token} placeholders in a string. */
function applyTemplateVars(text, guild) {
  if (!text) return text;
  return text
    .replaceAll('{server}', guild?.name || 'this server')
    .replaceAll('{owner}', guild?.ownerId ? `<@${guild.ownerId}>` : 'the server owner');
}

module.exports = { TEMPLATE_DEFINITIONS, applyTemplateVars };
