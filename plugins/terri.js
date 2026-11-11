import { bot } from '#lib';
import { Terri, describeMemory, forgetMe, resetTerriMemory } from '#bot';
import { getChatbot, setChatbot } from '#sql';

const word = value => (value ? 'on' : 'off');
const asSwitch = value => (value === 'on' ? true : value === 'off' ? false : null);

const statusText = (settings, prefix) =>
	`*Terri*\n` +
	`The AI of this bot. She answers whenever she is called, nothing has to be switched on: start a message with "Terri", tag the bot, or reply to one of her answers. She runs any command of the bot for whoever asks (with their own permissions), finds the right one by herself, and remembers what she did and what you tell her.\n\n` +
	`Chatbot mode (she also answers without being called): \`\`\`${word(settings.enabled)}\`\`\`\n` +
	`Private chats (dm): \`\`\`${word(settings.dm)}\`\`\` _every message that is not a command_\n` +
	`Groups (gc): \`\`\`${word(settings.gc)}\`\`\` _replies to the bot's messages_\n\n` +
	`_No prefix needed: Terri how are you, Terri menu, Terri play gata, this song called gata, Terri block this one_\n\n` +
	`_${prefix}terri on | off_  chatbot mode\n` +
	`_${prefix}terri gc on | off_\n` +
	`_${prefix}terri dm on | off_\n` +
	`_${prefix}terri memory_  what she remembers about you\n` +
	`_${prefix}terri forget_  she forgets you and this conversation\n` +
	`_${prefix}terri reset_  she forgets everybody`;

const SWITCHES = new Set(['on', 'off', 'gc', 'dm', 'status', 'memory', 'forget', 'reset']);

bot(
	{
		pattern: 'terri|chatbot',
		public: false,
		desc: 'Terri, the AI: terri on/off (chatbot mode), gc|dm on/off, memory, forget, reset',
		type: 'ai'
	},
	async (message, match) => {
		const prefix = Array.from(message.prefix || '.')[0] || '.';
		const [target, value] = (match || '').trim().toLowerCase().split(/\s+/);

		if (!target || target === 'status') return await message.send(statusText(await getChatbot(), prefix));

		// "terri how are you" with the prefix switched off, or ".terri hello": anything that is not a switch is
		// something to say to her
		if (!SWITCHES.has(target)) return await Terri(message, match.trim());

		if (target === 'memory') return await message.send(await describeMemory(message));

		if (target === 'forget') {
			const count = await forgetMe(message);
			return await message.send(
				`_Terri forgot this conversation${count ? ` and the ${count} thing${count === 1 ? '' : 's'} she knew about you` : ''}._`
			);
		}

		if (target === 'reset') {
			await resetTerriMemory();
			return await message.send('_Terri forgot every conversation and everybody._');
		}

		if (target === 'on' || target === 'off') {
			const on = target === 'on';
			const before = await getChatbot();
			if (before.enabled === on) return await message.send(`_Chatbot mode is already ${target}._`);
			await setChatbot('enabled', on);
			return await message.send(
				on
					? `_Chatbot mode is on: Terri also answers without being called (private chats: ${word(before.dm)}, groups: ${word(before.gc)})._`
					: `_Chatbot mode is off. Terri still answers when she is called: "Terri ...", a tag, or a reply to her._`
			);
		}

		// gc | dm
		const on = asSwitch(value);
		if (on === null) return await message.send(`_Use ${prefix}terri ${target} on or ${prefix}terri ${target} off_`);
		const before = await getChatbot();
		const where = target === 'gc' ? 'groups' : 'private chats';
		if (before[target] === on) return await message.send(`_Chatbot mode is already ${word(on)} in ${where}._`);
		await setChatbot(target, on);
		return await message.send(
			`_Chatbot mode is ${word(on)} in ${where}._` +
				(before.enabled ? '' : `\n_It is switched off as a whole, turn it on with ${prefix}terri on_`)
		);
	}
);

// Every message that is not a command lands here, the handler decides whether Terri answers it:
// a message that starts with "Terri", a tag, a reply to her, and in chatbot mode every private message.
bot(
	{
		on: 'text',
		dontAddCommandList: true
	},
	async message => {
		try {
			await Terri(message);
		} catch (err) {
			console.log('[terri]', err?.message || err);
		}
	}
);
