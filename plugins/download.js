import { A2UI, bot, firstPicture, sendA2UIWidget } from '#lib';
import {
	cleanTikTokLink,
	extractUrl,
	getTikTok,
	instagramDownloader,
	isfacebook,
	isInsta,
	isReddit,
	isRumble,
	isUrl,
	toTwitter
} from '#utils';
import { getBuffer, getJson } from '#utils';

const API = `https://api.nexoracle.com`;
const KEY = `free_key@maher_apis`;

bot(
	{
		pattern: 'apk',
		public: true,
		desc: 'Downloads Apk files',
		type: 'download'
	},
	async (message, match) => {
		if (!match) return message.send('_Give me Apk, eg. WhatsApp_');
		const data = (await getJson(`${API}/downloader/apk?apikey=${KEY}&q=${match}`)).result;
		const app = await getBuffer(data.dllink);
		return message.sendFile(app, data.name, data.name);
	}
);

bot(
	{
		pattern: 'facebook',
		public: true,
		desc: 'Downloads facebook Videos & Reels',
		type: 'download'
	},
	async (message, match) => {
		let url;
		url = match || message.reply_message.text;
		if (!url) return message.send('_No facebook link found!_');
		url = extractUrl(url);
		if (!isfacebook(url)) return message.send('_Provide facebook link!_');
		const data = (await getJson(`${API}/downloader/facebook2?apikey=${KEY}&url=${url}`)).result;
		return await message.sendFromUrl(data.videoUrl, true, { caption: data.title });
	}
);

bot(
	{
		pattern: 'instagram',
		public: true,
		desc: 'Downloads Instagram, video & reels',
		type: 'download'
	},
	async (message, match) => {
		const input = match || message.reply_message?.text;
		if (!input) return message.send('_No Instagram link found!_');
		const url = extractUrl(input);
		if (!url || !isInsta(url)) return message.send('_Provide Instagram link!_');

		const data = await instagramDownloader(url);
		try {
			// WhatsApp albums stop at 10, and every file is held in memory while it is sent
			for (const [i, item] of data.media.slice(0, 10).entries()) {
				const file = await getBuffer(item.url);
				await message.send(file, {
					type: item.type,
					...(item.type === 'video' ? { mimetype: 'video/mp4' } : {}),
					caption: i === 0 ? clip(data.caption, 500) || undefined : undefined
				});
			}
		} catch (err) {
			if (err?.tooLarge) return await message.send('_That file is too large to send from this host_');
			throw err;
		}
	}
);

bot(
	{
		pattern: 'story',
		public: true,
		desc: 'Downloads Instagram Stories',
		type: 'download'
	},
	async (message, match) => {
		if (!match) return message.send('_Give me IG username_');
		const data = await fetch(`${API}/downloader/insta-story?apikey=${KEY}&username=${match}`)
			.then(r => r.json())
			.then(json => (json.status === 200 && json.result ? json.result : false))
			.catch(() => false);
		if (!data) return message.send(`_${match} has no stories at the moment_`);
		for (const story of data) {
			await message.sendFromUrl(story.url);
		}
	}
);

bot(
	{
		pattern: 'twitter',
		public: true,
		desc: 'Download X Videos',
		type: 'download'
	},
	async (message, match) => {
		let url;
		url = match || message.reply_message.text;
		if (!url) return message.send('_No twitter link found!_');
		url = extractUrl(url);
		if (!toTwitter(url)) return message.send('_Provide Twitter link!_');
		url = toTwitter(url);
		const data = (await getJson(`${API}/downloader/twitter?apikey=${KEY}&url=${url}`)).result;
		return await message.sendFromUrl(data.video, true, { caption: data.caption });
	}
);

bot(
	{
		pattern: 'reddit',
		public: true,
		desc: 'Downloads Reddit Videos',
		type: 'download'
	},
	async (message, match) => {
		let url;
		url = match || message.reply_message.text;
		if (!url) return message.send('_No Reddit link found!_');
		url = extractUrl(url);
		if (!isReddit(url)) return message.send('_Provide Reddit link!_');
		const data = (await getJson(`${API}/downloader/reddit?apikey=${KEY}&url=${url}`)).result;
		return message.sendFromUrl(data.url, true, { caption: data.title });
	}
);

const clip = (text, max) => {
	const clean = String(text ?? '')
		.replace(/\s+/g, ' ')
		.trim();
	return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
};

const prefixOf = message => Array.from(message.prefix || '.')[0] || '.';

const row = (icon, value) => (value ? `│☆│ ${icon} ${value}` : null);

const tiktokInfo = data => {
	const author = [data.author?.name, data.author?.username && `(${data.author.username})`].filter(Boolean).join(' ');
	const photos = Array.isArray(data.images) && data.images.length ? `${data.images.length} photos` : '';
	return [
		'╭──────────┈⊷',
		'│☆ ╭─────────',
		row('🎬', clip(data.title, 80)),
		row('👤', author),
		row('📅', data.create_at),
		row('📸', photos),
		row('▶️', data.stats?.play && `${data.stats.play} views`),
		row('❤️', data.stats?.like && `${data.stats.like} likes`),
		row('💬', data.stats?.comment && `${data.stats.comment} comments`),
		row('🔁', data.stats?.share && `${data.stats.share} shares`),
		row('🎵', clip(data.music_info?.title, 50)),
		'│☆ ╰─────────',
		'╰──────────┈⊷'
	]
		.filter(Boolean)
		.join('\n');
};

// Photo posts (slideshows) have no video, their pictures come in "images" (strings, or objects with a url).
const photosOf = data =>
	(Array.isArray(data.images) ? data.images : [])
		.map(img => (typeof img === 'string' ? img : img?.url))
		.filter(isUrl)
		.slice(0, 10);

/**
 * A photo post as an A2UI card, listed the way Meta AI lists things: the title and the numbers of the post on
 * top, then every photo as a card of its own in one vertical list. Only components that plugins/ping2.js already
 * sends are used. A2UI takes pictures by public url, so the urls of the post go in as they are.
 */
const tiktokPhotosCard = (data, photos) => {
	const ui = new A2UI();
	const stats = [
		data.stats?.play && `▶️ ${data.stats.play} views`,
		data.stats?.like && `❤️ ${data.stats.like} likes`,
		data.stats?.comment && `💬 ${data.stats.comment} comments`,
		data.stats?.share && `🔁 ${data.stats.share} shares`
	].filter(Boolean);
	const byline = [[data.author?.name, data.author?.username].filter(Boolean).join(' '), data.create_at]
		.filter(Boolean)
		.join(' • ');

	const top = [ui.text(clip(data.title, 120) || 'TikTok photos', { variant: 'h1' })];
	if (byline) top.push(ui.text(byline, { variant: 'caption' }));
	if (stats.length) top.push(ui.card(ui.column([ui.text('Stats', { variant: 'h2' }), ...stats.map(line => ui.text(line))])));
	if (data.music_info?.title) {
		top.push(
			ui.card(
				ui.column([
					ui.text('Music', { variant: 'h2' }),
					ui.text(`🎵 ${clip(data.music_info.title, 80)}`),
					...(data.music_info.author ? [ui.text(data.music_info.author, { variant: 'caption' })] : [])
				])
			)
		);
	}
	top.push(ui.text(`📸 ${photos.length} photo${photos.length === 1 ? '' : 's'}`, { variant: 'h2' }));

	const list = photos.map((url, i) =>
		ui.card(ui.column([ui.image(url), ui.text(`Photo ${i + 1} of ${photos.length}`, { variant: 'caption' })]))
	);
	return ui.root([...top, ...list]);
};

bot(
	{
		pattern: 'tiktok',
		public: true,
		desc: 'Tiktok info with Audio and Video buttons',
		type: 'download'
	},
	async (message, match) => {
		const input = match || message.reply_message?.text;
		if (!input) return message.send('_No Tiktok link found!_');
		const link = cleanTikTokLink(input);
		if (!link) return message.send('_Provide Tiktok link!_');

		const data = await getTikTok(link);
		if (!data) return message.send('_Could not get that Tiktok, check the link and try again_');

		const prefix = prefixOf(message);
		const photos = data.videoUrl ? [] : photosOf(data);
		// the id of a button comes back as a message, so it is the command the button should run
		const buttons = [
			{ text: 'AUDIO', id: `${prefix}ttmp3 ${link}` },
			{ text: photos.length ? 'PHOTOS' : 'VIDEO', id: `${prefix}ttmp4 ${link}` }
		];

		// a photo post: every photo in one A2UI card, then the buttons as a small message of their own, so the card
		// itself stays exactly the kind of card that is known to render
		if (photos.length) {
			try {
				await sendA2UIWidget(message.client, message.jid, {
					a2ui: tiktokPhotosCard(data, photos),
					contextInfo: { expiration: 7776000 },
					singleScreen: true
				});
				return await message.client.sendMessage(message.jid, {
					text: `📸 *${photos.length} photo${photos.length === 1 ? '' : 's'}*, want them as files?`,
					footer: 'Tap PHOTOS for the pictures or AUDIO for the sound',
					nativeFlow: buttons
				});
			} catch (err) {
				console.log('[tiktok] the A2UI card was not accepted, sent the normal card instead:', err?.message || err);
			}
		}

		const info = tiktokInfo(data);
		const cover = await firstPicture([data.cover]);
		return await message.client.sendMessage(message.jid, {
			...(cover ? { image: cover, caption: info } : { text: info }),
			footer: `Tap AUDIO or ${buttons[1].text} to download`,
			nativeFlow: buttons
		});
	}
);

// Stops a double tap on a button from starting the same download twice.
const busyTikTok = new Set();

const sendTikTok = async (message, input, kind) => {
	const link = cleanTikTokLink(input) || cleanTikTokLink(message.reply_message?.text);
	if (!link) return message.send(`_Send a Tiktok link, eg. ${prefixOf(message)}tt${kind} <link>_`);

	const lock = `${message.jid}:${link}:${kind}`;
	if (busyTikTok.has(lock)) return;
	busyTikTok.add(lock);
	try {
		await message.react('⏳').catch(() => {});
		const data = await getTikTok(link);
		if (!data) return await message.send('_Could not get that Tiktok, check the link and try again_');

		if (kind === 'mp3') {
			if (!data.musicUrl) return await message.send('_This Tiktok has no audio_');
			const audio = await getBuffer(data.musicUrl);
			return await message.send(audio, { type: 'audio', mimetype: 'audio/mpeg', ptt: false });
		}

		if (data.videoUrl) {
			const video = await getBuffer(data.videoUrl);
			return await message.send(video, {
				type: 'video',
				mimetype: 'video/mp4',
				caption: clip(data.title, 500) || undefined
			});
		}

		// photo posts have no video, their pictures come in "images"
		const pictures = photosOf(data);
		if (!pictures.length) return await message.send('_No video found in this Tiktok_');
		for (const [i, picture] of pictures.entries()) {
			await message.send(await getBuffer(picture), {
				type: 'image',
				caption: i === 0 ? clip(data.title, 500) || undefined : undefined
			});
		}
	} catch (err) {
		if (err?.tooLarge) return await message.send('_That file is too large to send from this host_');
		throw err;
	} finally {
		busyTikTok.delete(lock);
	}
};

bot(
	{
		pattern: 'ttmp3',
		public: true,
		desc: 'Download Tiktok audio from a link',
		type: 'download'
	},
	(message, match) => sendTikTok(message, match, 'mp3')
);

bot(
	{
		pattern: 'ttmp4',
		public: true,
		desc: 'Download Tiktok video from a link',
		type: 'download'
	},
	(message, match) => sendTikTok(message, match, 'mp4')
);

const rumble = new Map();

bot(
	{
		pattern: 'rumble',
		public: true,
		desc: 'Download Rumble Videos',
		type: 'download'
	},
	async (message, match) => {
		let url;
		url = match || message.reply_message.text;
		if (!url) return message.send('_No Rumble link found!_');
		url = extractUrl(url);
		if (!isRumble(url)) return message.send('_Provide a valid Rumble link!_');

		const data = (await getJson(`${API}/downloader/rumble?apikey=${KEY}&url=${url}`)).result;

		const { title, medias } = data;
		if (!medias || medias.length === 0) return message.send('_No downloadable media found!_');

		let optionsMessage = `*${title}*\n\nChoose a quality to download:\n`;
		const options = {};
		medias.forEach((media, index) => {
			const qualityOption = `${index + 1}`;
			options[qualityOption] = media.url;
			optionsMessage += `${qualityOption}. ${media.quality} (${media.formattedSize})\n`;
		});

		const msg = await message.send(optionsMessage);
		rumble.set(msg.id, { chatId: message.jid, options });
	}
);

bot(
	{
		on: 'reply',
		dontAddCommandList: true
	},
	async message => {
		const rumbleDL = message.reply_message?.id;
		if (!rumbleDL || !rumble.has(rumbleDL)) return;

		const replyContext = rumble.get(rumbleDL);
		if (replyContext.chatId !== message.jid) return;

		const userReply = message.text.trim();
		const mediaUrl = replyContext.options[userReply];
		if (!mediaUrl) {
			const validOptions = Object.keys(replyContext.options).join(', ');
			return message.send(`_Invalid reply. Please choose from: ${validOptions}_`);
		}
		await message.send(`wait...`);
		await message.sendFromUrl(mediaUrl);
		rumble.delete(rumbleDL);
	}
);
