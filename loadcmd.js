const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const { REST, Routes } = require('discord.js');
const fs = require('fs');

const commands = [];
const commandsPath = path.join(__dirname, 'commands');
const commandFiles = fs.readdirSync(commandsPath).filter(f => f.endsWith('.js'));

console.log('Scanning commands directory...');

for (const file of commandFiles) {
  const filePath = path.join(commandsPath, file);
  const command = require(filePath);
  
  if (!command?.data?.name) {
    console.warn(`Skipping ${file} — no "data.name" found`);
    continue;
  }
  
  commands.push(command.data.toJSON());
  console.log(`Loaded for registration: /${command.data.name}`);
}

// Fallback configuration matching your environment variables
const token = process.env.DISCORD_TOKEN || process.env.TOKEN;
const clientId = process.env.CLIENT_ID || process.env.APP_ID;

if (!token || !clientId) {
  console.error('Missing configuration: Ensure TOKEN/DISCORD_TOKEN and CLIENT_ID/APP_ID are set in your .env file.');
  process.exit(1);
}

const rest = new REST({ version: '10' }).setToken(token);

(async () => {
  try {
    console.log(`Registering ${commands.length} slash command(s)...`);

    // Always registers globally now — see deploy-commands.js for why the
    // old GUILD_ID branch here was causing every command to show up
    // twice in the picker.
    await rest.put(
      Routes.applicationCommands(clientId),
      { body: commands },
    );
    console.log('Slash commands registered globally! (Note: Global sync can take up to an hour to populate everywhere)');
  } catch (error) {
    console.error('Failed to register commands:', error);
    process.exit(1);
  }
})();