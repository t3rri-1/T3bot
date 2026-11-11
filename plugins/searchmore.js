import { bot, carouselNodes, firstPicture, logo } from '#lib';
import { GoogleSearch, detectType, getBuffer, tiktokSearchVideo, wallpaperScraper } from '#utils';
import { MAX_MEDIA_MB } from '../lib/resources.js';

const numbers = new Intl.NumberFormat('en-US', { notation: 'compact' });

const prefixOf = message => Array.from(message.prefix || '.')[0] || '.';

const clip = (text, max) => {
	const clean = String(text ?? '')
		.replace(/\s+/g, ' ')
		.trim();
	return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
};

const queryOf = (message, match) => (match || message.reply_message?.text || '').trim();

// A service that is down is not a bug: say so instead of sending an error report to the owner.
const attempt = async (message, work) => {
	try {
		return await work();
	} catch (err) {
		if (err?.tooLarge) return message.send(`_That file is too large to send from this host (limit ${MAX_MEDIA_MB} MB)_`);
		console.log('[search]', err?.message || err);
		return message.send(`_${clip(err?.message || 'Something went wrong, try again', 200)}_`);
	}
};

/* ───────────────────────────── Google News ───────────────────────────── */

const shortDate = text => {
	const date = new Date(text);
	return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
};

bot(
	{ pattern: 'gnews', public: true, desc: 'Search the news on Google News', type: 'search' },
	async (message, match) =>
		attempt(message, async () => {
			const query = queryOf(message, match);
			if (!query) return message.send(`_What news? eg. ${prefixOf(message)}gnews world cup_`);

			const res = await GoogleSearch(query, { lang: 'en', region: 'US' });
			if (!res.status) throw new Error(res.error || 'The news search failed');
			if (!res.results.length) return message.send(`_No news found for "${clip(query, 60)}"_`);

			const lines = res.results.slice(0, 8).map(item =>
				[
					`${item.index}. *${clip(item.title, 140)}*`,
					[item.source, shortDate(item.published)].filter(Boolean).join(' • '),
					item.link
				]
					.filter(Boolean)
					.join('\n')
			);
			return message.send(`📰 *News for "${clip(query, 60)}"*\n\n${lines.join('\n\n')}`);
		})
);

/* ───────────────────────────── wallpapers ───────────────────────────── */

bot(
	{ pattern: 'wallflare', public: true, desc: 'Search wallpapers on wallpaperflare', type: 'search' },
	async (message, match) =>
		attempt(message, async () => {
			const query = queryOf(message, match);
			if (!query) return message.send(`_What wallpaper? eg. ${prefixOf(message)}wallflare mountain sunrise_`);

			const res = await wallpaperScraper(query);
			if (!res.success) throw new Error(res.message || res.error || 'No wallpapers found');

			let sent = 0;
			for (const wallpaper of res.results.slice(0, 5)) {
				const caption = [clip(wallpaper.title, 100), wallpaper.resolution, wallpaper.page].filter(Boolean).join('\n');
				try {
					await message.sendFromUrl(wallpaper.image, true, { caption });
					sent += 1;
				} catch (err) {
					console.log('[wallflare]', err?.message || err);
				}
			}
			if (!sent) throw new Error('Could not load the wallpapers, try again');
		})
);


/* ───────────────────────────── TikTok search ───────────────────────────── */

const MAX_CARDS = 10;

const videoCardText = video =>
	[
		`🎬 *${clip(video.title, 80) || 'TikTok'}*`,
		`👤 ${clip(video.author.nickname, 40) || '—'}`,
		`▶️ ${numbers.format(video.stats.plays)}   ❤️ ${numbers.format(video.stats.likes)}   💬 ${numbers.format(video.stats.comments)}`
	].join('\n');

// One card of the carousel (Baileys' `cards`), or null when none of its pictures could be loaded.
// The id of the button comes back as a message, so it is the command the button should run.
const videoCard = async (video, prefix) => {
	const image = await firstPicture([video.cover, video.originCover, logo]);
	return image
		? { image, caption: videoCardText(video), nativeFlow: [{ text: 'VIDEO', id: `${prefix}ttget ${video.link}` }] }
		: null;
};

bot(
	{ pattern: 'ttsearch', public: true, desc: 'Search TikTok videos, results come as cards with a Video button', type: 'search' },
	async (message, match) =>
		attempt(message, async () => {
			const query = queryOf(message, match);
			if (!query) return message.send(`_What video? eg. ${prefixOf(message)}ttsearch funny cats_`);

			const prefix = prefixOf(message);
			const videos = (await tiktokSearchVideo(query)).slice(0, MAX_CARDS);
			if (!videos.length) return message.send(`_No videos found for "${clip(query, 60)}"_`);

			// a carousel needs at least two cards, so a lone result goes out as the video itself
			if (videos.length === 1) return message.sendFromUrl(videos[0].link, true, { caption: clip(videos[0].title, 150) });

			const cards = (await Promise.all(videos.map(video => videoCard(video, prefix)))).filter(Boolean);
			if (cards.length < 2) throw new Error('Could not load the video covers, try again');

			return message.client.sendMessage(
				message.jid,
				{
					text: `🔎 TikTok results for "${clip(query, 60)}"`,
					footer: 'Tap VIDEO to get it',
					cards
				},
				{ additionalNodes: carouselNodes() }
			);
		})
);

// what the VIDEO button of a ttsearch card runs
bot(
	{ pattern: 'ttget', public: true, desc: 'Send the video of a ttsearch card', type: 'search', dontAddCommandList: true },
	async (message, match) =>
		attempt(message, async () => {
			const link = (match || '').trim();
			if (!/^https?:\/\/\S+$/i.test(link)) return;
			await message.react('⏳').catch(() => {});
			const video = await getBuffer(link);
			if (!(await detectType(video)).mime.startsWith('video/')) throw new Error('That link did not give a video');
			return message.send(video, { type: 'video', mimetype: 'video/mp4' });
		})
);
