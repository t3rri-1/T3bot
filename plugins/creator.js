import { bot, logo } from '#lib';

const CHANNEL = 'https://whatsapp.com/channel/0029Vb57ZHh7IUYcNttXEB3y';

bot(
	{
		pattern: 'creator',
		public: true,
		desc: 'Meet the creator of this bot',
		type: 'help'
	},
	async message => {
		try {
			// the logo with a few lines under it and a button to the channel (Baileys' nativeFlow)
			await message.client.sendMessage(
				message.jid,
				{
					image: logo,
					caption: '*T3rri*\nOwner of T3RRI BOT\n_domestic engineer_',
					footer: 'T3RRI BOT',
					nativeFlow: [{ text: '📢 Follow channel', url: CHANNEL }]
				},
				{ quoted: { key: message.key, message: message.message } }
			);
		} catch {
			// the card did not go through on this phone, the facts still have to reach the person
			return await message.send(`*T3rri*\nOwner of T3RRI BOT\n\n${CHANNEL}`);
		}
	}
);
