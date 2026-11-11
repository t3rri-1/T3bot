/**
 * song: a song from YT Music with synced lyrics, HD audio and an interactive HTML music player.
 *
 *   .song another love tom odell
 *   .song https://www.youtube.com/watch?v=...
 *
 * A port of play3.js, and like it nothing else is sent: no audio file, no cards, only the player.
 *   1. the song is found on YT Music (or the YouTube link that was given is used)
 *   2. the lyrics come from LRCLIB, synced when they exist, the plain lyrics spread over the song otherwise
 *   3. the audio is fetched, shrunk to a small mp3 and put on public file hosts, the player needs a url
 *   4. the player is sent: one Meta-AI-style message (botForwardedMessage) that holds an HTML page with the cover,
 *      the controls and the lyrics running along with the song
 *
 * `npm i ytmusic-api` is what searches YT Music. Without it the song is searched with yt-search, which the bot
 * has already (the lyrics are then looked up from the cleaned-up video title).
 */
import { createDecipheriv, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import axios from 'axios';
import FormData from 'form-data';
import yts from 'yt-search';
import ffmpegInstaller from '@ffmpeg-installer/ffmpeg';
import { generateWAMessageFromContent, wrapToBotForwardedMessage } from 'baileys';
import { bot } from '#lib';
import { config } from '#config';
import { getVideoId, ytmp3 } from '#utils';
import { ffmpegQueue } from '../utils/ffmpeg.js';
import { getSharp } from '../utils/sharp.js';

// The same ffmpeg the rest of the bot uses (utils/ffmpeg.js): FFMPEG_PATH lets a host bring its own
const FFMPEG_BIN = process.env.FFMPEG_PATH || ffmpegInstaller.path;

const brandName = () => (config.BOT_INFO || '').split(';')[1]?.trim() || 'T3rri Bot';
const prefixOf = message => Array.from(message.prefix || '.')[0] || '.';

/* ───────────────────────────── settings ───────────────────────────── */

const METADATA_DECRYPTION_KEY = Buffer.from('C5D58EF67A7584E4A29F6C35BBC4EB12', 'hex');

const HEADERS = {
	'Content-Type': 'application/json',
	Origin: 'https://yt.savetube.me',
	'User-Agent': 'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/130 Mobile Safari/537.36'
};

// Every fetch has a timeout so it never hangs
const fetchT = (url, opts = {}) => fetch(url, { signal: AbortSignal.timeout(20000), ...opts });

// Every stage has a timeout and a log line, so when it gets stuck the log says which stage
function stage(label, promise, ms) {
	console.log('[song] stage:', label);
	let timer;
	const timeout = new Promise((_, reject) => {
		timer = setTimeout(() => reject(new Error(`${label} took too long (timeout)`)), ms);
	});
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const FFMPEG_BITRATE = '32k';
const FFMPEG_SAMPLE_RATE = '22050';
const FFMPEG_CHANNELS = '1';
const FFMPEG_CODEC = 'libmp3lame';
const FFMPEG_FORMAT = 'mp3';

const MAX_ORIGINAL_AUDIO_SIZE = 25 * 1024 * 1024;
const MAX_COMPRESSED_AUDIO_SIZE = 6 * 1024 * 1024;

const LRCLIB_API = 'https://lrclib.net/api';
const LRCLIB_USER_AGENT = 'T3bot-Song/1.0 (https://github.com/t3rri-1/T3bot)';

// Shown on the player when a song has no cover
const FALLBACK_COVER =
	'data:image/svg+xml;base64,' +
	Buffer.from(
		'<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400"><rect width="400" height="400" fill="#1a0d12"/><text x="200" y="250" font-size="170" font-family="sans-serif" fill="#fff" text-anchor="middle">♪</text></svg>'
	).toString('base64');

/* ───────────────────────────── LRCLIB ───────────────────────────── */

const lrclib = (path, params) =>
	fetchT(`${LRCLIB_API}/${path}?${params.toString()}`, {
		headers: { Accept: 'application/json', 'User-Agent': LRCLIB_USER_AGENT }
	});

const lyricsRecord = (data, title, artist, duration) => ({
	id: data.id || null,
	trackName: data.trackName || title,
	artistName: data.artistName || artist,
	albumName: data.albumName || '',
	duration: Number(data.duration || duration || 0),
	instrumental: Boolean(data.instrumental),
	plainLyrics: typeof data.plainLyrics === 'string' ? data.plainLyrics : '',
	syncedLyrics: typeof data.syncedLyrics === 'string' ? data.syncedLyrics : ''
});

// The exact lookup, by title, artist, album and length
async function getLRCLyrics({ title, artist, duration = 0, album = '' }) {
	try {
		if (!title || !artist) return null;

		const params = new URLSearchParams({
			track_name: String(title).trim(),
			artist_name: String(artist).trim()
		});
		if (album) params.set('album_name', String(album).trim());

		const durationNumber = Number(duration);
		if (Number.isFinite(durationNumber) && durationNumber >= 1 && durationNumber <= 3600) {
			params.set('duration', String(Math.round(durationNumber)));
		}

		const res = await lrclib('get', params);
		if (res.status === 404 || res.status === 429 || !res.ok) return null;

		const data = await res.json();
		return data ? lyricsRecord(data, title, artist, duration) : null;
	} catch {
		return null;
	}
}

// The loose lookup, for when the exact one finds nothing (a video title is not the song's own title)
async function searchLRCLyrics({ title, artist, duration = 0 }) {
	try {
		if (!title) return null;
		const res = await lrclib('search', new URLSearchParams({ q: `${artist || ''} ${title}`.trim() }));
		if (!res.ok) return null;

		const list = await res.json();
		if (!Array.isArray(list)) return null;

		const wanted = Number(duration) || 0;
		const fits = list.filter(
			item => (item.syncedLyrics || item.plainLyrics) && (!wanted || !item.duration || Math.abs(item.duration - wanted) <= 6)
		);
		const best = fits.find(item => item.syncedLyrics) || fits[0];
		return best ? lyricsRecord(best, title, artist, duration) : null;
	} catch {
		return null;
	}
}

/* ───────────────────────────── LRC parser ───────────────────────────── */

function parseLrcTimestamp(match) {
	if (!match) return null;

	const minutes = Number(match[1]);
	const seconds = Number(match[2]);
	const fractionText = match[3] || '';

	if (!Number.isFinite(minutes) || !Number.isFinite(seconds) || seconds < 0 || seconds >= 60) {
		return null;
	}

	let milliseconds = 0;
	if (fractionText) {
		if (fractionText.length === 1) milliseconds = Number(fractionText) * 100;
		else if (fractionText.length === 2) milliseconds = Number(fractionText) * 10;
		else milliseconds = Number(fractionText.slice(0, 3));
	}

	return minutes * 60 + seconds + milliseconds / 1000;
}

export function parseSyncedLyrics(lrc = '') {
	if (!lrc || typeof lrc !== 'string') return [];

	const result = [];
	const lines = lrc.split(/\r?\n/);
	const timestampRegex = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;

	for (const rawLine of lines) {
		if (!rawLine.trim()) continue;

		const matches = [...rawLine.matchAll(timestampRegex)];
		if (!matches.length) continue;

		const text = rawLine.replace(timestampRegex, '').trim();
		if (!text) continue;

		for (const match of matches) {
			const time = parseLrcTimestamp(match);
			if (time === null || !Number.isFinite(time) || time < 0) continue;

			result.push({ time, text });
		}
	}

	result.sort((a, b) => a.time - b.time);

	const cleaned = [];
	for (const item of result) {
		const last = cleaned[cleaned.length - 1];
		if (last && Math.abs(last.time - item.time) < 0.001 && last.text === item.text) continue;
		cleaned.push(item);
	}

	return cleaned;
}

// Lyrics without times are spread evenly over the length of the song
export function plainLyricsToSynced(lyrics = '', duration = 0) {
	if (!lyrics || typeof lyrics !== 'string') return [];

	const lines = lyrics
		.split(/\r?\n/)
		.map(line => line.trim())
		.filter(Boolean);
	if (!lines.length) return [];

	const totalDuration = Number(duration);
	let interval = 5;

	if (Number.isFinite(totalDuration) && totalDuration > 0 && lines.length > 1) {
		interval = Math.max(2, Math.min(8, totalDuration / lines.length));
	}

	return lines.map((text, index) => ({ time: index * interval, text }));
}

function normalizeLyrics(lyrics = []) {
	if (!Array.isArray(lyrics)) return [];

	return lyrics
		.filter(item => item && Number.isFinite(Number(item.time)) && typeof item.text === 'string')
		.map(item => ({ time: Number(item.time), text: String(item.text).trim() }))
		.filter(item => item.text)
		.sort((a, b) => a.time - b.time);
}

/* ───────────────────────────── YT Music ───────────────────────────── */

let ytMusicInstance = null;
let ytMusicMissing = false;

// YT Music search is the one thing that needs `npm i ytmusic-api`. It is loaded when the first song is asked for, so
// the plugin works without it too (null: the caller searches with yt-search).
async function getYTMusic() {
	if (ytMusicInstance) return ytMusicInstance;
	if (ytMusicMissing) return null;

	let YTMusic;
	try {
		const mod = await import('ytmusic-api');
		YTMusic = mod.default?.default ?? mod.default ?? mod.YTMusic ?? mod;
	} catch {
		ytMusicMissing = true;
		console.log('[song] ytmusic-api is not installed (npm i ytmusic-api), songs are searched with yt-search instead');
		return null;
	}

	const instance = new YTMusic();
	try {
		await instance.initialize();
	} catch (error) {
		// a broken instance is not kept, so the next request tries again
		throw new Error(`YT Music cannot be accessed: ${error?.message || 'unknown'}`);
	}
	ytMusicInstance = instance;
	return ytMusicInstance;
}

/* ───────────────────────────── helpers ───────────────────────────── */

function escapeHtml(text = '') {
	return String(text)
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#039;');
}

const escapeAttr = escapeHtml;

export function secondsFromTimestamp(timestamp = '') {
	if (!timestamp) return 0;

	const parts = String(timestamp).split(':').map(Number);
	if (parts.some(Number.isNaN)) return 0;

	if (parts.length === 2) return parts[0] * 60 + parts[1];
	if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];

	return 0;
}

export function formatDuration(seconds = 0) {
	seconds = Number(seconds);
	if (!Number.isFinite(seconds) || seconds <= 0) return '0:00';

	const h = Math.floor(seconds / 3600);
	const m = Math.floor((seconds % 3600) / 60);
	const s = Math.floor(seconds % 60);

	if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
	return `${m}:${String(s).padStart(2, '0')}`;
}

function safeFileName(text = 'track') {
	return String(text).replace(/[^\w\- ]+/g, '').trim().slice(0, 60) || 'track';
}

/* ───────────────────────────── the song ───────────────────────────── */

// A YouTube video title is not the song's title: "Tom Odell - Another Love (Official Video) [HD]" is the song
// "Another Love" by "Tom Odell". Only used when the song comes from yt-search, YT Music knows both by itself.
const BRACKET_NOISE = /\s*[([][^)\]]*\b(?:official|lyrics?|lyric video|audio|video|visuali[sz]er|hd|4k|remaster(?:ed)?|explicit|live|clip)\b[^)\]]*[)\]]/gi;
const TRAILING_NOISE = /\s*[-–—|]\s*(?:official(?:\s+(?:music|lyric))?\s*(?:video|audio)?|lyrics?|lyric video|audio|visuali[sz]er|video)\s*$/i;

export function tidyTitle(rawTitle = '', channel = '') {
	let title = String(rawTitle).replace(BRACKET_NOISE, '').replace(TRAILING_NOISE, '').replace(/\s{2,}/g, ' ').trim();
	title = title || String(rawTitle).trim() || 'Unknown';
	let artist =
		String(channel)
			.replace(/\s*-\s*topic$/i, '')
			.replace(/vevo$/i, '')
			.trim() || 'YouTube';

	const split = title.match(/^(.{2,60}?)\s+[-–—]\s+(.{2,120})$/);
	if (split) {
		artist = split[1].trim();
		title = split[2].trim();
	}
	return { title, artist };
}

// What the rest of the plugin works with: { videoId, title, artist, album, duration, durationSec, thumbUrl }
function trackFromVideo(video) {
	const { title, artist } = tidyTitle(video.title, video.author?.name);
	const durationSec = Number(video.seconds || 0) || secondsFromTimestamp(video.timestamp);
	return {
		videoId: video.videoId,
		title,
		artist,
		album: '',
		durationSec,
		duration: video.timestamp || formatDuration(durationSec),
		thumbUrl: video.thumbnail || video.image || ''
	};
}

async function trackFromYTMusic(query) {
	const ytm = await getYTMusic();
	if (!ytm) return null;

	const songs = await stage('YT Music search', ytm.search(query), 25000);
	const hit = songs.find(song => song.type === 'SONG') || songs[0];
	if (!hit || !hit.videoId) throw new Error('Song not found on YT Music');

	const durationSec = Number(hit.duration || 0);
	return {
		videoId: hit.videoId,
		title: hit.name || hit.title || 'Unknown',
		artist: hit.artists?.length ? hit.artists.map(artist => artist.name).join(', ') : hit.artist?.name || 'Unknown Artist',
		album: hit.album?.name || hit.album?.title || '',
		durationSec,
		duration: formatDuration(durationSec),
		thumbUrl: hit.thumbnails?.length ? hit.thumbnails[hit.thumbnails.length - 1].url : ''
	};
}

async function trackFromSearch(query) {
	const { videos } = await stage('YouTube search', yts(query), 25000);
	const found = (videos || []).filter(video => video.videoId);
	// a song, not a three hour mix
	const video = found.find(item => item.seconds > 0 && item.seconds <= 15 * 60) || found[0];
	if (!video) throw new Error('Song not found');
	return trackFromVideo(video);
}

async function trackFromLink(videoId) {
	let video = await yts({ videoId }).catch(() => null);
	if (!video?.title) {
		const { videos } = await yts(`https://www.youtube.com/watch?v=${videoId}`).catch(() => ({}));
		video = videos?.[0];
	}
	if (!video) throw new Error('Video not found');
	return trackFromVideo({ ...video, videoId });
}

async function findTrack(text) {
	if (/youtube\.com|youtu\.be/i.test(text)) {
		const videoId = getVideoId(text);
		if (!videoId) throw new Error('That YouTube link is not valid');
		return trackFromLink(videoId);
	}
	try {
		const track = await trackFromYTMusic(text);
		if (track) return track;
	} catch (error) {
		console.log('[song] YT Music did not work, searching YouTube instead:', error?.message || error);
	}
	return trackFromSearch(text);
}

// YT Music's own lyrics, the last thing that is tried
async function ytMusicLyrics(track) {
	try {
		const ytm = await getYTMusic();
		if (!ytm) return [];
		const data = await ytm.getLyrics(track.videoId);

		let text = '';
		if (typeof data === 'string') {
			text = data;
		} else if (Array.isArray(data)) {
			text = data
				.map(item => (typeof item === 'string' ? item : item?.lyrics || item?.text || item?.content || ''))
				.filter(Boolean)
				.join('\n');
		} else {
			text = data?.lyrics || data?.text || data?.content || '';
		}
		if (!text) return [];

		const synced = parseSyncedLyrics(text);
		return synced.length ? synced : plainLyricsToSynced(text, track.durationSec);
	} catch {
		return [];
	}
}

async function findLyrics(track) {
	const query = { title: track.title, artist: track.artist, duration: track.durationSec, album: track.album };

	let record = await getLRCLyrics(query);
	if (!record?.syncedLyrics && !record?.plainLyrics) record = (await searchLRCLyrics(query)) || record;

	let lyrics = [];
	if (record?.syncedLyrics) lyrics = parseSyncedLyrics(record.syncedLyrics);
	if (!lyrics.length && record?.plainLyrics) lyrics = plainLyricsToSynced(record.plainLyrics, track.durationSec);
	if (!lyrics.length) lyrics = await ytMusicLyrics(track);

	return normalizeLyrics(lyrics);
}

/* ───────────────────────────── the audio ───────────────────────────── */

async function savetube(url, { downloadType = 'audio', quality = '128kbps' } = {}) {
	const idMatch = url.match(/(?:youtu\.be\/|youtube\.com\/(?:watch\?v=|shorts\/|embed\/))([a-zA-Z0-9_-]{11})/);
	if (!idMatch) throw new Error('Invalid YouTube URL');

	const videoId = idMatch[1];

	const cdnRes = await fetchT('https://media.savetube.vip/api/random-cdn', { headers: HEADERS })
		.then(res => res.json())
		.catch(() => null);

	if (!cdnRes?.cdn) throw new Error('CDN not available');
	const cdn = cdnRes.cdn;

	const info = await fetchT(`https://${cdn}/v2/info`, {
		method: 'POST',
		headers: HEADERS,
		body: JSON.stringify({ url: `https://www.youtube.com/watch?v=${videoId}` })
	})
		.then(res => res.json())
		.catch(() => null);

	if (!info?.data) throw new Error('Metadata is empty');

	let metadata;
	try {
		const encrypted = Buffer.from(info.data, 'base64');
		const decipher = createDecipheriv('aes-128-cbc', METADATA_DECRYPTION_KEY, encrypted.subarray(0, 16));
		const decrypted = Buffer.concat([decipher.update(encrypted.subarray(16)), decipher.final()]);
		metadata = JSON.parse(decrypted.toString('utf8'));
	} catch {
		throw new Error('Metadata decryption failed');
	}

	if (!metadata?.key) throw new Error('Download key not found');

	const dl = await fetchT(`https://${cdn}/download`, {
		method: 'POST',
		headers: HEADERS,
		body: JSON.stringify({ id: videoId, downloadType, quality, key: metadata.key })
	})
		.then(res => res.json())
		.catch(() => null);

	if (!dl?.data?.downloadUrl) throw new Error(dl?.message || 'Download failed');

	return {
		title: metadata.title,
		duration: metadata.durationLabel,
		thumbnail: metadata.thumbnail,
		url: dl.data.downloadUrl
	};
}

async function savetubeRetry(url, opts, retry = 3) {
	let lastError;
	for (let i = 0; i < retry; i++) {
		try {
			return await savetube(url, opts);
		} catch (error) {
			lastError = error;
			if (i < retry - 1) await new Promise(resolve => setTimeout(resolve, 1000));
		}
	}
	throw lastError;
}

// savetube is the first choice, as in play3. When it fails (its servers change often) the bot's own downloader,
// the one .ytmp3 uses, gets the link instead.
async function getAudioLink(ytUrl) {
	try {
		return await savetubeRetry(ytUrl, { downloadType: 'audio', quality: '128kbps' });
	} catch (error) {
		console.log("[song] savetube failed, trying the bot's own downloader:", error?.message || error);
		const { download } = await ytmp3(ytUrl);
		if (!download?.downloadUrl) throw error;
		return { url: download.downloadUrl };
	}
}

async function downloadAudioBuffer(url) {
	if (!url) throw new Error('Audio URL is empty');

	const res = await fetchT(url, { headers: { 'User-Agent': HEADERS['User-Agent'] } });
	if (!res.ok) throw new Error(`Audio download failed (${res.status})`);

	const buffer = Buffer.from(await res.arrayBuffer());
	if (!buffer.length || buffer.length > MAX_ORIGINAL_AUDIO_SIZE) throw new Error('Audio buffer is problematic');

	return buffer;
}

// One ffmpeg run, the audio goes in and comes out through pipes
function compressAudio(inputBuffer, bitrate = FFMPEG_BITRATE, sampleRate = FFMPEG_SAMPLE_RATE) {
	if (!Buffer.isBuffer(inputBuffer) || !inputBuffer.length) {
		return Promise.reject(new Error('Input buffer is empty'));
	}

	return new Promise((resolve, reject) => {
		let ffmpeg;
		try {
			ffmpeg = spawn(
				FFMPEG_BIN,
				[
					'-hide_banner',
					'-loglevel',
					'error',
					'-i',
					'pipe:0',
					'-vn',
					'-c:a',
					FFMPEG_CODEC,
					'-b:a',
					bitrate,
					'-ar',
					sampleRate,
					'-ac',
					FFMPEG_CHANNELS,
					'-f',
					FFMPEG_FORMAT,
					'pipe:1'
				],
				{ stdio: ['pipe', 'pipe', 'pipe'] }
			);
		} catch (error) {
			return reject(error);
		}

		const chunks = [];
		let outputSize = 0;
		let finished = false;

		const fail = error => {
			if (finished) return;
			finished = true;
			try {
				ffmpeg.kill('SIGKILL');
			} catch {
				// it is gone already
			}
			reject(error);
		};

		ffmpeg.stdout.on('data', chunk => {
			outputSize += chunk.length;
			if (outputSize > MAX_COMPRESSED_AUDIO_SIZE) return fail(new Error('Compressed audio is too large'));
			chunks.push(chunk);
		});

		ffmpeg.stderr.on('data', () => {});

		ffmpeg.on('error', error => {
			fail(error?.code === 'ENOENT' ? new Error('FFmpeg not found.') : error);
		});

		ffmpeg.on('close', code => {
			if (finished) return;
			if (code !== 0) return fail(new Error(`FFmpeg failed (${code})`));

			const output = Buffer.concat(chunks);
			if (!output.length) return fail(new Error('FFmpeg produced empty audio'));

			finished = true;
			resolve(output);
		});

		ffmpeg.stdin.on('error', error => {
			if (error?.code !== 'EPIPE') fail(error);
		});

		ffmpeg.stdin.end(inputBuffer);
	});
}

// the bot runs one ffmpeg job at a time (utils/ffmpeg.js), the small host cannot take two
const compressQueued = (...args) => ffmpegQueue(() => compressAudio(...args));

async function getThumb(url) {
	try {
		if (!url) return Buffer.alloc(0);

		const res = await fetchT(url);
		if (!res.ok) throw new Error('Failed to fetch thumbnail');

		const raw = Buffer.from(await res.arrayBuffer());
		const sharp = await getSharp();
		return await sharp(raw).resize(512, 512, { fit: 'cover', position: 'center' }).jpeg({ quality: 80 }).toBuffer();
	} catch {
		return Buffer.alloc(0);
	}
}

// The player is an HTML page and a page can only play a url, so the audio goes on public file hosts. The player
// tries them in turn.
async function uploadAudioToCatbox(buffer, filename) {
	const form = new FormData();
	form.append('reqtype', 'fileupload');
	form.append('fileToUpload', buffer, { filename, contentType: 'audio/mpeg' });
	const res = await axios.post('https://catbox.moe/user/api.php', form, {
		headers: { ...form.getHeaders(), 'User-Agent': 'Mozilla/5.0' },
		timeout: 25000
	});
	if (typeof res.data === 'string' && res.data.startsWith('https://')) return res.data.trim();
	throw new Error('catbox failed');
}

async function uploadAudioTo0x0(buffer, filename) {
	const form = new FormData();
	form.append('file', buffer, { filename, contentType: 'audio/mpeg' });
	const res = await axios.post('https://0x0.st', form, {
		headers: { ...form.getHeaders(), 'User-Agent': 'Mozilla/5.0' },
		timeout: 25000
	});
	if (typeof res.data === 'string' && res.data.startsWith('https://')) return res.data.trim();
	throw new Error('0x0 failed');
}

async function uploadAudioToTmpfiles(buffer, filename) {
	const form = new FormData();
	form.append('file', buffer, { filename, contentType: 'audio/mpeg' });
	const res = await axios.post('https://tmpfiles.org/api/v1/upload', form, {
		headers: { ...form.getHeaders(), 'User-Agent': 'Mozilla/5.0' },
		timeout: 25000
	});
	if (res.data?.status === 'success' && res.data?.data?.url) {
		return res.data.data.url.replace('tmpfiles.org/', 'tmpfiles.org/dl/');
	}
	throw new Error('tmpfiles failed');
}

async function uploadAudio(buffer, filename = 'track.mp3') {
	const hosts = [uploadAudioToCatbox, uploadAudioTo0x0, uploadAudioToTmpfiles];
	const results = await Promise.allSettled(hosts.map(host => host(buffer, filename)));
	return results.filter(result => result.status === 'fulfilled' && result.value).map(result => result.value);
}

/* ───────────────────────────── the player ───────────────────────────── */

// The page of the player: cover, controls and the lyrics running along. It is play3's, only the name of the bot in
// the header and the default cover are different.
export function createMusicPlayer({ title, artist, duration, audioSources = [], imageSrc, lyrics, brand = 'T3rri Bot' }) {
	const safeTitle = escapeHtml(title);
	const safeArtist = escapeHtml(artist);
	const safeDuration = escapeHtml(duration || '0:00');
	const safeBrand = escapeHtml(brand);
	const safeImage = imageSrc || FALLBACK_COVER;

	const sourcesJson = Buffer.from(JSON.stringify(audioSources), 'utf8').toString('base64');
	const openUrl = audioSources.find(source => /^https:\/\//.test(source)) || '';

	const lyricsJson = Buffer.from(JSON.stringify(Array.isArray(lyrics) ? lyrics : []), 'utf8').toString('base64');

	return `
<style>
  :root {
    --ink: #ffffff;
    --muted: #b9b1b6;
    --sys: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
  }
  * { margin: 0; padding: 0; box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
  html, body { background: transparent; color: var(--ink); font-family: var(--sys); -webkit-font-smoothing: antialiased; }
  .wrap { display: flex; align-items: center; justify-content: center; padding: 10px; }
  .player { position: relative; width: 100%; max-width: 330px; border-radius: 18px; overflow: hidden; background: #1a0d12; box-shadow: 0 18px 40px rgba(0,0,0,.5); }
  .bg { position: absolute; inset: -30%; width: 160%; height: 160%; object-fit: cover; filter: blur(38px) saturate(1.5); opacity: .85; z-index: 0; }
  .veil { position: absolute; inset: 0; z-index: 1; background: linear-gradient(180deg, rgba(20,8,12,.65) 0%, rgba(20,8,12,.8) 45%, rgba(12,5,8,.96) 100%); }
  .content { position: relative; z-index: 2; padding: 16px 18px 18px; }
  .head { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 14px; }
  .head__icon { width: 18px; height: 18px; color: var(--ink); opacity: .85; flex: none; }
  .head__mid { text-align: center; flex: 1; min-width: 0; }
  .head__from { font-size: 9px; letter-spacing: .14em; text-transform: uppercase; color: var(--muted); }
  .head__album { font-size: 12px; font-weight: 600; margin-top: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .poster { width: 100%; aspect-ratio: 1; border-radius: 10px; overflow: hidden; background: rgba(255,255,255,.06); box-shadow: 0 12px 26px rgba(0,0,0,.45); margin-bottom: 14px; }
  .poster img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .info { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; margin-bottom: 10px; }
  .info__names { min-width: 0; }
  .info__title { font-size: 17px; font-weight: 600; line-height: 1.3; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .info__artist { font-size: 12px; color: var(--muted); margin-top: 3px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .info__heart { width: 34px; height: 34px; flex: none; display: flex; align-items: center; justify-content: center; background: none; border: none; color: var(--muted); cursor: pointer; padding: 0; }
  .info__heart.is-on { color: #ff5c8a; }
  .mini-lyrics { position: relative; height: 82px; overflow-x: hidden; overflow-y: auto; scrollbar-width: none; -ms-overflow-style: none; margin-bottom: 10px; overscroll-behavior: contain; scroll-behavior: auto; mask-image: linear-gradient(180deg, transparent 0%, black 18%, black 82%, transparent 100%); -webkit-mask-image: linear-gradient(180deg, transparent 0%, black 18%, black 82%, transparent 100%); }
  .mini-lyrics::-webkit-scrollbar { display: none; }
  .lyrics-text { width: 100%; padding: 32px 0; display: flex; flex-direction: column; gap: 5px; }
  .lyric-line { font-size: 10.5px; color: rgba(255,255,255,.4); line-height: 1.4; transition: color .25s ease, font-size .25s ease, opacity .25s ease, transform .25s ease; text-align: left; white-space: normal; word-wrap: break-word; overflow-wrap: anywhere; font-weight: 500; opacity: .75; transform: translateX(0) scale(1); transform-origin: left center; }
  .lyric-line.is-active { font-size: 12px; color: #fff; font-weight: 700; opacity: 1; transform: translateX(2px) scale(1.01); }
  .lyrics-empty { font-size: 10.5px; color: var(--muted); text-align: left; padding: 16px 0; }
  .bar { position: relative; height: 4px; border-radius: 4px; background: rgba(255,255,255,.22); cursor: pointer; margin-bottom: 6px; touch-action: none; }
  .bar__fill { position: absolute; left: 0; top: 0; bottom: 0; width: 0; border-radius: 4px; background: #fff; pointer-events: none; }
  .bar__dot { position: absolute; top: 50%; left: 0; width: 11px; height: 11px; border-radius: 50%; background: #fff; transform: translate(-50%,-50%); pointer-events: none; }
  .time { display: flex; justify-content: space-between; font-size: 11px; color: var(--muted); margin-bottom: 12px; font-variant-numeric: tabular-nums; }
  .controls { display: flex; align-items: center; justify-content: space-between; }
  .ctrl { width: 34px; height: 34px; display: flex; align-items: center; justify-content: center; color: var(--ink); background: none; border: none; cursor: pointer; padding: 0; transition: opacity .2s ease, transform .15s ease; }
  .ctrl:active { opacity: .6; transform: scale(.92); }
  .play { width: 52px; height: 52px; border-radius: 50%; background: #fff; color: #12070b; border: none; cursor: pointer; display: flex; align-items: center; justify-content: center; flex: none; padding: 0; box-shadow: 0 6px 16px rgba(0,0,0,.4); transition: transform .15s ease; }
  .play:active { transform: scale(.93); }
  .note { margin-top: 12px; text-align: center; font-size: 10px; color: var(--muted); line-height: 1.6; }
</style>

<div class="wrap">
  <div class="player">
    <img class="bg" src="${escapeAttr(safeImage)}" alt="">
    <div class="veil"></div>
    <div class="content">
      <div class="head">
        <svg class="head__icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>
        <div class="head__mid">
          <div class="head__from">${safeBrand} - YT Music</div>
          <div class="head__album">${safeArtist}</div>
        </div>
        <svg class="head__icon" viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="12" cy="19" r="1.8"/></svg>
      </div>

      <div class="poster">
        <img src="${escapeAttr(safeImage)}" alt="${escapeAttr(safeTitle)}">
      </div>

      <div class="info">
        <div class="info__names">
          <div class="info__title">${safeTitle}</div>
          <div class="info__artist">${safeArtist}</div>
        </div>
        <button class="info__heart" id="heart" aria-label="Favorite">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="19" height="19"><path d="M20.8 5.6 a5.1 5.1 0 0 0-7.2 0 L12 7.2 l-1.6-1.6 a5.1 5.1 0 0 0-7.2 7.2 l1.6 1.6 L12 21.6 l7.2-7.2 1.6-1.6 a5.1 5.1 0 0 0 0-7.2z"/></svg>
        </button>
      </div>

      <div class="mini-lyrics" id="mini-lyrics">
        <div class="lyrics-text" id="lyrics-text"></div>
      </div>

      <div class="bar" id="bar">
        <div class="bar__fill" id="fill"></div>
        <div class="bar__dot" id="dot"></div>
      </div>

      <div class="time">
        <span id="cur">0:00</span>
        <span id="dur">${safeDuration}</span>
      </div>

      <div class="controls">
        <button class="ctrl" style="opacity:.5; cursor:default;">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="20" height="20"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>
        </button>

        <button class="ctrl" id="btn-rw" aria-label="Rewind 10 seconds">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="22" height="22"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><text x="12" y="16.5" font-size="7.5" font-family="sans-serif" font-weight="bold" stroke="none" fill="currentColor" text-anchor="middle">10</text></svg>
        </button>

        <button class="play" id="play" aria-label="Play">
          <svg id="icon-play" viewBox="0 0 24 24" fill="currentColor" width="26" height="26"><path d="M8 5.6 v12.8 a.6.6 0 0 0 .92.5 l10-6.4 a.6.6 0 0 0 0-1 l-10-6.4 a.6.6 0 0 0-.92.5z"/></svg>
          <svg id="icon-pause" viewBox="0 0 24 24" fill="currentColor" width="26" height="26" style="display:none"><rect x="6.5" y="5" width="3.8" height="14" rx="1"/><rect x="13.7" y="5" width="3.8" height="14" rx="1"/></svg>
        </button>

        <button class="ctrl" id="btn-fw" aria-label="Forward 10 seconds">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="22" height="22"><path d="M21 12a9 9 0 1 1-9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><text x="12" y="16.5" font-size="7.5" font-family="sans-serif" font-weight="bold" stroke="none" fill="currentColor" text-anchor="middle">10</text></svg>
        </button>

        <button class="ctrl" style="opacity:.5; cursor:default;">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="20" height="20"><path d="m17 2 4 4-4 4"/><path d="M3 11v-1 a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1 a4 4 0 0 1-4 4H3"/></svg>
        </button>
      </div>

      <div class="note" id="note">Enjoy the music~ ${openUrl ? `<br><a href="${escapeAttr(openUrl)}" target="_blank" rel="noopener" style="color:#fff;text-decoration:underline">Open in browser</a>` : ''}</div>
    </div>
  </div>
</div>

<audio id="audio" preload="none"></audio>

<script>
(function() {
  'use strict';

  const audio = document.getElementById('audio');
  let sources = [];
  let sourceIndex = 0;
  try {
    const decoded = atob('${sourcesJson}');
    const arr = JSON.parse(decoded);
    if (Array.isArray(arr)) sources = arr.filter(u => typeof u === 'string' && u);
  } catch { sources = []; }
  function loadSource(i) {
    if (i >= sources.length) return false;
    sourceIndex = i;
    audio.src = sources[i];
    audio.load();
    return true;
  }
  loadSource(0);
  const play = document.getElementById('play');
  const bar = document.getElementById('bar');
  const fill = document.getElementById('fill');
  const dot = document.getElementById('dot');
  const cur = document.getElementById('cur');
  const dur = document.getElementById('dur');
  const heart = document.getElementById('heart');
  const iconPlay = document.getElementById('icon-play');
  const iconPause = document.getElementById('icon-pause');
  const lyricsContainer = document.getElementById('mini-lyrics');
  const lyricsText = document.getElementById('lyrics-text');
  const btnRw = document.getElementById('btn-rw');
  const btnFw = document.getElementById('btn-fw');

  let lyrics = [];
  try {
    const encoded = '${lyricsJson}';
    const binary = atob(encoded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    const json = new TextDecoder('utf-8').decode(bytes);
    const parsed = JSON.parse(json);
    if (Array.isArray(parsed)) {
      lyrics = parsed
        .filter(item => item && Number.isFinite(Number(item.time)))
        .map(item => ({ time: Number(item.time), text: String(item.text || '♪') }))
        .sort((a, b) => a.time - b.time);
    }
  } catch {
    lyrics = [];
  }

  const lyricElements = [];
  function renderLyrics() {
    lyricsText.innerHTML = '';
    lyricElements.length = 0;

    if (!Array.isArray(lyrics) || !lyrics.length) {
      lyricsText.innerHTML = '<div class="lyrics-empty">Lyrics are not available for this song.</div>';
      return;
    }

    const fragment = document.createDocumentFragment();
    lyrics.forEach((line, index) => {
      const el = document.createElement('div');
      el.className = 'lyric-line';
      el.dataset.time = String(line.time);
      el.dataset.index = String(index);
      el.textContent = line.text || '♪';
      fragment.appendChild(el);
      lyricElements.push(el);
    });
    lyricsText.appendChild(fragment);
  }
  renderLyrics();

  let activeLyricIndex = -1;
  function findLyricIndex(time) {
    if (!lyrics.length) return -1;
    let low = 0, high = lyrics.length - 1, result = -1;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      if (Number(lyrics[mid].time) <= time) {
        result = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return result;
  }

  let targetScrollTop = 0, currentScrollTop = 0, scrollAnimationFrame = null;
  const SCROLL_SMOOTHNESS = 0.18;

  function calculateLyricScroll(element) {
    if (!element || !lyricsContainer) return 0;
    const elementTop = element.offsetTop;
    const elementHeight = element.offsetHeight;
    const containerHeight = lyricsContainer.clientHeight;
    let target = elementTop - (containerHeight / 2) + (elementHeight / 2);
    const maxScroll = Math.max(0, lyricsContainer.scrollHeight - containerHeight);
    return Math.max(0, Math.min(target, maxScroll));
  }

  function setLyricScrollTarget(element, immediate = false) {
    if (!element || !lyricsContainer) return;
    targetScrollTop = calculateLyricScroll(element);
    if (immediate) {
      currentScrollTop = targetScrollTop;
      lyricsContainer.scrollTop = targetScrollTop;
      return;
    }
    startScrollAnimation();
  }

  function startScrollAnimation() {
    if (scrollAnimationFrame !== null) return;
    function animate() {
      const difference = targetScrollTop - currentScrollTop;
      if (Math.abs(difference) < 0.5) {
        currentScrollTop = targetScrollTop;
        lyricsContainer.scrollTop = currentScrollTop;
        scrollAnimationFrame = null;
        return;
      }
      currentScrollTop += difference * SCROLL_SMOOTHNESS;
      lyricsContainer.scrollTop = currentScrollTop;
      scrollAnimationFrame = requestAnimationFrame(animate);
    }
    scrollAnimationFrame = requestAnimationFrame(animate);
  }

  function updateLyrics(currentTime, { immediate = false } = {}) {
    if (!lyrics.length || !lyricElements.length) return;
    const time = Number(currentTime) || 0;
    const index = findLyricIndex(time);

    if (index < 0) {
      if (activeLyricIndex !== -1) {
        activeLyricIndex = -1;
        lyricElements.forEach(el => el.classList.remove('is-active'));
      }
      return;
    }

    if (index === activeLyricIndex && !immediate) return;

    activeLyricIndex = index;
    lyricElements.forEach((el, i) => el.classList.toggle('is-active', i === index));
    const active = lyricElements[index];
    if (active) setLyricScrollTarget(active, immediate);
  }

  function resetLyrics() {
    activeLyricIndex = -1;
    lyricElements.forEach(el => el.classList.remove('is-active'));
    targetScrollTop = 0;
    currentScrollTop = 0;
    if (lyricsContainer) lyricsContainer.scrollTop = 0;
  }

  function formatTime(sec) {
    sec = Number(sec);
    if (!Number.isFinite(sec) || sec < 0) return '0:00';
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = Math.floor(sec % 60);

    if (h > 0) return h + ':' + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
    return m + ':' + String(s).padStart(2, '0');
  }

  function updateProgress() {
    const duration = Number(audio.duration);
    if (!Number.isFinite(duration) || duration <= 0) return;
    const current = Math.max(0, Math.min(duration, Number(audio.currentTime) || 0));
    const percent = (current / duration) * 100;
    fill.style.width = percent + '%';
    dot.style.left = percent + '%';
    cur.textContent = formatTime(current);
    updateLyrics(current);
  }

  function setPlaying() {
    iconPlay.style.display = 'none';
    iconPause.style.display = 'block';
    startScrollAnimation();
  }

  function setPaused() {
    iconPlay.style.display = 'block';
    iconPause.style.display = 'none';
  }

  play.addEventListener('click', async () => {
    try {
      if (audio.paused) {
        await audio.play();
        setPlaying();
      } else {
        audio.pause();
        setPaused();
      }
    } catch {
      setPaused();
    }
  });

  heart.addEventListener('click', () => heart.classList.toggle('is-on'));

  btnRw.addEventListener('click', () => {
    const duration = Number(audio.duration);
    if (!Number.isFinite(duration) || duration <= 0) return;
    audio.currentTime = Math.max(0, (Number(audio.currentTime) || 0) - 10);
    updateLyrics(audio.currentTime, { immediate: true });
    updateProgress();
  });

  btnFw.addEventListener('click', () => {
    const duration = Number(audio.duration);
    if (!Number.isFinite(duration) || duration <= 0) return;
    audio.currentTime = Math.min(duration, (Number(audio.currentTime) || 0) + 10);
    updateLyrics(audio.currentTime, { immediate: true });
    updateProgress();
  });

  function seekFromPointer(clientX) {
    const duration = Number(audio.duration);
    if (!Number.isFinite(duration) || duration <= 0) return;
    const rect = bar.getBoundingClientRect();
    if (!rect.width) return;
    const x = Math.max(0, Math.min(clientX - rect.left, rect.width));
    audio.currentTime = (x / rect.width) * duration;
    updateLyrics(audio.currentTime, { immediate: true });
    updateProgress();
  }

  bar.addEventListener('pointerdown', event => seekFromPointer(event.clientX));

  audio.addEventListener('loadedmetadata', () => {
    if (Number.isFinite(audio.duration)) dur.textContent = formatTime(audio.duration);
    updateProgress();
  });

  audio.addEventListener('durationchange', () => {
    if (Number.isFinite(audio.duration)) dur.textContent = formatTime(audio.duration);
  });

  audio.addEventListener('timeupdate', updateProgress);
  audio.addEventListener('play', setPlaying);
  audio.addEventListener('pause', () => { if (!audio.ended) setPaused(); });
  audio.addEventListener('ended', () => {
    setPaused();
    fill.style.width = '0%';
    dot.style.left = '0%';
    cur.textContent = '0:00';
    resetLyrics();
  });
  audio.addEventListener('error', function() {
    setPaused();
    if (loadSource(sourceIndex + 1)) return;
    const note = document.getElementById('note');
    const code = audio.error ? audio.error.code : '?';
    if (note) note.textContent = 'Audio cannot be loaded in this view (code ' + code + '). Use the "Open in browser" button.';
  });

  setPaused();
})();
</script>
`;
}

/* ───────────────────────────── sending it ───────────────────────────── */

/**
 * The player as one Meta-AI-style message: a richResponseMessage inside a botForwardedMessage, with the page as a
 * "GenAIaeacdsnwHtmlPrimitive". It is built with the helpers Baileys uses for its own rich replies, so the envelope
 * (the bot metadata, the forwarding info) is the one this Baileys version is known to send.
 */
export async function sendMusicPlayer(client, jid, html) {
	const responseId = randomUUID();

	const content = wrapToBotForwardedMessage({
		messageType: 1,
		submessages: [{ messageType: 2, messageText: 'Music Player' }],
		unifiedResponse: {
			data: Buffer.from(
				JSON.stringify({
					response_id: responseId,
					sections: [
						{
							view_model: {
								primitive: {
									__typename: 'GenAIaeacdsnwHtmlPrimitive',
									payload: html,
									trusted_sources: []
								},
								__typename: 'GenAISingleLayoutViewModel'
							}
						}
					]
				})
			)
		},
		contextInfo: {
			forwardingScore: 1,
			isForwarded: true,
			forwardedAiBotMessageInfo: { botJid: '867051314767696@bot' },
			forwardOrigin: 4
		}
	});
	content.messageContextInfo.botMetadata.botResponseId = responseId;
	content.messageContextInfo.botMetadata.messageDisclaimerText = '';

	const msg = generateWAMessageFromContent(jid, content, { userJid: client.user?.id });
	await client.relayMessage(jid, msg.message, { messageId: msg.key.id });
	return msg;
}

/* ───────────────────────────── the command ───────────────────────────── */

const busy = new Set(); // one song at a time per chat, a second .song while the first is prepared would only double the work

bot(
	{
		pattern: 'song',
		public: true,
		desc: 'A song from YT Music: synced lyrics, HD audio and an interactive music player',
		type: 'download'
	},
	async (message, match) => {
		const prefix = prefixOf(message);
		const text = (match || message.reply_message?.text || '').trim().slice(0, 200);

		if (!text) {
			return await message.send(
				`📦 *song* 🎧\n\n` +
					`> You need to provide a song title or YouTube link first~ ✨\n\n` +
					`> ${prefix}song <song title / youtube link>\n\n` +
					`*Example:*\n` +
					`> ${prefix}song another love tom odell`
			);
		}

		if (busy.has(message.jid)) return await message.send('_Still preparing the last song of this chat, one moment~_');
		busy.add(message.jid);

		await message.react('🎧').catch(() => {});
		await message.send('🎧 *song* is being prepared, please wait~ ✨').catch(() => {});

		try {
			const track = await findTrack(text);
			const ytUrl = `https://www.youtube.com/watch?v=${track.videoId}`;

			const lyrics = await findLyrics(track);

			const thumb = await getThumb(track.thumbUrl);
			const imageSrc = thumb?.length ? `data:image/jpeg;base64,${thumb.toString('base64')}` : '';

			const audio = await stage('fetch audio link', getAudioLink(ytUrl), 90000);
			if (!audio?.url) throw new Error('Audio URL not available');

			const originalBuffer = await stage('download audio file', downloadAudioBuffer(audio.url), 90000);
			// Compressed step by step: the audio has to be small so the HTML is not rejected by the sandbox
			let compressedBuffer = await stage('audio compression', compressQueued(originalBuffer, '32k', '22050'), 60000);
			if (compressedBuffer.length > 1.5 * 1024 * 1024) {
				compressedBuffer = await stage('re-compression', compressQueued(originalBuffer, '24k', '22050'), 60000);
			}
			// A public url is preferred; the data uri is only used when every upload host failed
			const audioSources = await stage('audio upload', uploadAudio(compressedBuffer, `${safeFileName(track.title)}.mp3`), 40000);
			const dataUri = `data:audio/mpeg;base64,${compressedBuffer.toString('base64')}`;
			if (Buffer.byteLength(dataUri, 'utf8') <= 8 * 1024 * 1024) audioSources.push(dataUri);
			if (!audioSources.length) throw new Error('Audio cannot be prepared, try another song.');

			const html = createMusicPlayer({
				title: track.title,
				artist: track.artist,
				duration: track.duration,
				audioSources,
				imageSrc,
				lyrics,
				brand: brandName()
			});

			await stage('send player', sendMusicPlayer(message.client, message.jid, html), 30000);
			await message.react('✅').catch(() => {});
		} catch (error) {
			console.error('[song] Error:', error);
			await message.react('❌').catch(() => {});
			return await message.send(
				`❌ *Sorry, something went wrong*\n\n` +
					`> ${error?.message || 'Unknown error'}\n\n` +
					`> Please try again~ ✨ I promise the next take will be better~ 🎧`
			);
		} finally {
			busy.delete(message.jid);
		}
	}
);
