/**
 * Terri, the bot's AI. She chats, and she can run ANY command of the bot.
 * She answers when called ("Terri ...", an @mention, or a reply to one of her messages), or in chatbot mode.
 * The AI: Groq first, Gemini when that fails, each with its own model/key fallback. Inlined below.
 * A command named in plain words ("Terri menu", "Terri play gata") runs instantly, without the AI.
 * Every command goes through the same checks as a typed one (runBotCommand). eval/exec/install must be typed.
 */
import axios from 'axios';
import { areJidsSameUser, isJidBroadcast } from 'baileys';
import { registerCache } from '../lib/memory.js';
import { config } from '#config';
import { getChatbot, getConfig, isBanned, isSudo, loadTerriMemory, pruneTerriMemory, saveTerriMemory, wipeTerriMemory } from '#sql';
import Message from '../lib/class.js';
import { commands, findCommand, runBotCommand } from '../lib/plugins.js';
import { sendRich } from '../lib/rich.js';
import { A2UI, sendA2UIWidget } from '../lib/ui.js';
import { firstPicture } from '../lib/cards.js';

export const NAME = 'Terri';

/* ───────────────────────────── the AI: Groq + Gemini (inlined) ───────────────────────────── */

const AI_TIMEOUT = 30000;
const AI_PERSONAS = {
	ramah: 'Warm, polite, helpful tone.',
	santai: 'Casual friend tone, short and to the point.',
	formal: 'Formal, tidy, professional tone.',
	otaku: 'Cheerful anime-character tone, occasional "sugoi"/"yosh", still clear and helpful.',
	yandere: 'Sweet, possessive, jealous yandere-girl tone (fictional, funny), still clear and helpful.'
};
const AI_FORMAT =
	'WhatsApp format: *bold*, _italic_, lists with "-". No markdown tables or "#" headings. Do not invent facts.';

const aiArr = v => (Array.isArray(v) ? v : [v]).filter(k => typeof k === 'string' && k.trim()).map(k => k.trim());
const aiKeys = () => ({
	groq: aiArr(global.apikey?.groq),
	gemini: [...new Set([...aiArr(global.apikey?.google), ...aiArr(global.apikey?.gemini)])]
});
const aiLooksLikeKey = v =>
	typeof v === 'string' &&
	(/^(gsk_|AIza|AQ\.|sk-|vcp_|cov_|obs-)/.test(v) || (v.length >= 16 && !/[-.:/]/.test(v)) || (v.length > 40 && !/^(llama|gemini|gpt|mixtral|gemma|qwen|deepseek)/i.test(v)));
const aiModelOf = (v, fallback) => (v && !aiLooksLikeKey(v) ? v : fallback);
const aiErrText = e => {
	const st = e.response?.status;
	const msg = e.response?.data?.error?.message || e.response?.data?.message || e.message;
	return `${st ? st + ' ' : ''}${String(msg).slice(0, 120)}`;
};

const aiWaCap = () => Number(global.aiMaxChars) || 24000;
function aiWa(t) {
	const keep = [];
	let s = String(t || '')
		.replace(/\r/g, '')
		.replace(/```[\s\S]*?(?:```|$)/g, b => (keep.push(b), `\u0000K${keep.length - 1}\u0000`));
	s = s
		.replace(/\*\*(.+?)\*\*/gs, '*$1*')
		.replace(/__(.+?)__/gs, '_$1_')
		.replace(/^#{1,6}\s*(.+)$/gm, '*$1*')
		.replace(/^\s*[*•]\s+/gm, '- ')
		.replace(/\n{3,}/g, '\n\n')
		.trim();
	s = s.replace(/\u0000K(\d+)\u0000/g, (_, i) => keep[+i]);
	const cap = aiWaCap();
	if (s.length > cap) {
		s = s.slice(0, cap);
		if ((s.match(/```/g) || []).length % 2) s += '\n```';
	}
	return s;
}

const AI_CODE_RE =
	/(kode|code|script|skrip|program|fungsi|function|class|html|css|javascript|\bjs\b|python|\bphp\b|java\b|kotlin|c\+\+|sql|bash|plugin|bot|website|web|aplikasi|app\b|game|buatkan|bikinin|bikin|buat|tulis|lengkap|detail|panjang|jelaskan)/i;
const aiMaxTok = text => {
	const base = Number(global.aiMaxTokens) || 4096;
	const big = Number(global.aiMaxTokensCode) || 8192;
	return AI_CODE_RE.test(String(text || '').slice(-1500)) ? Math.max(base, big) : base;
};

function aiSystem(override, noPersona) {
	if (override) return noPersona ? override : `${override}\n${AI_FORMAT}`;
	const bot = config.BOT_INFO?.split(';')[1]?.trim() || 'T3rri Bot';
	const owner = config.BOT_INFO?.split(';')[0]?.trim() || 'T3rri';
	const persona = AI_PERSONAS[global.aipersona] || AI_PERSONAS.ramah;
	return `You are ${bot}, a WhatsApp assistant made by ${owner}. ${persona}
Reply in the user's language (default English). Short questions get short answers. Code or technical requests get COMPLETE answers: write the full code (no "...", no placeholders), then a brief usage note.
${AI_FORMAT} If you write code, put it in a \`\`\`language ... \`\`\` block (name the language). Do not invent facts; if you do not know, say so.`;
}

async function aiCallGroq(key, msgs, sys) {
	const mt = aiMaxTok(msgs[msgs.length - 1]?.content);
	const models = [aiModelOf(global.aiModels?.groq, 'llama-3.3-70b-versatile'), aiModelOf(global.aiModels?.groqFast, 'llama-3.1-8b-instant')];
	let last;
	for (const model of [...new Set(models)]) {
		try {
			const r = await axios.post(
				'https://api.groq.com/openai/v1/chat/completions',
				{ model, messages: [{ role: 'system', content: sys }, ...msgs], temperature: 0.7, max_tokens: mt },
				{ headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, timeout: AI_TIMEOUT }
			);
			const t = r.data?.choices?.[0]?.message?.content;
			if (t) return { text: t, model };
			last = new Error('empty response');
		} catch (e) {
			last = e;
			if (e.response?.status === 401 || e.response?.status === 403) break;
		}
	}
	throw last;
}

const aiModelCache = new Map();
function aiRankGemini(list) {
	const bad = /(image|tts|live|embed|audio|robotics|computer|learnlm|thinking|vision|customtools|aqa|gemma|imagen|veo)/i;
	const rows = [];
	for (const m of list) {
		const name = String(m.name || '').replace('models/', '');
		if (!/^gemini-/.test(name) || bad.test(name) || !(m.supportedGenerationMethods || []).includes('generateContent')) continue;
		const v = name.match(/^gemini-(\d+(?:\.\d+)?)-(flash-lite|flash|pro)/);
		if (!v) continue;
		rows.push({
			name,
			ver: parseFloat(v[1]),
			fam: { flash: 0, 'flash-lite': 1, pro: 2 }[v[2]],
			pre: /(preview|exp|-0\d{2}$)/.test(name) ? 1 : 0,
			alias: /-latest$/.test(name) ? 1 : 0
		});
	}
	return rows
		.sort((a, b) => a.pre - b.pre || b.ver - a.ver || a.fam - b.fam || a.alias - b.alias)
		.map(r => r.name)
		.slice(0, 3);
}
async function aiGeminiModels(key) {
	const configured = global.aiModels?.gemini;
	if (Array.isArray(configured)) {
		const selected = configured.filter(v => typeof v === 'string' && v.trim() && !aiLooksLikeKey(v)).map(v => v.trim());
		if (selected.length) return [...new Set(selected)];
	}
	if (aiModelOf(configured, '')) return [configured];
	const c = aiModelCache.get(key);
	if (c && Date.now() - c.at < 6 * 3600 * 1000) return c.list;
	let list = [];
	try {
		const r = await axios.get('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', {
			headers: { 'x-goog-api-key': key },
			timeout: 15000
		});
		list = aiRankGemini(r.data?.models || []);
	} catch {}
	if (!list.length) list = ['gemini-2.5-flash', 'gemini-2.0-flash'];
	aiModelCache.set(key, { at: Date.now(), list });
	return list;
}
async function aiCallGemini(key, msgs, sys) {
	const mt = aiMaxTok(msgs[msgs.length - 1]?.content);
	let last;
	for (const model of await aiGeminiModels(key)) {
		try {
			const r = await axios.post(
				`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
				{
					systemInstruction: { parts: [{ text: sys }] },
					contents: msgs.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
					generationConfig: { temperature: 0.7, maxOutputTokens: mt }
				},
				{ headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' }, timeout: AI_TIMEOUT }
			);
			const t = (r.data?.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
			if (t) return { text: t, model };
			last = new Error('empty/blocked response');
		} catch (e) {
			last = e;
			if (e.response?.status === 401 || e.response?.status === 403) break;
			aiModelCache.delete(key);
		}
	}
	throw last;
}

function aiChain() {
	const k = aiKeys();
	const g = k.groq.map((key, i) => ({ name: 'groq' + (k.groq.length > 1 ? '#' + (i + 1) : ''), key, fn: aiCallGroq }));
	const m = k.gemini.map((key, i) => ({ name: 'gemini' + (k.gemini.length > 1 ? '#' + (i + 1) : ''), key, fn: aiCallGemini }));
	return [...g, ...m];
}

async function aiAsk({ sys, text }) {
	const msgs = [{ role: 'user', content: String(text).slice(0, 12000) }];
	const errs = [];
	const chain = aiChain();
	if (!chain.length) throw new Error('No AI API key in config.js');
	for (const p of chain) {
		try {
			const r = await p.fn(p.key, msgs, sys);
			return { text: r.text, via: `${p.name}/${r.model}` };
		} catch (e) {
			errs.push(`${p.name}: ${aiErrText(e)}`);
		}
	}
	const e = new Error('All AI providers failed');
	e.details = errs;
	throw e;
}

/* ───────────────────────────── constants ───────────────────────────── */

const COOLDOWN_MS = 3000;
const CHAT_LIMIT = 10;
const MAX_INPUT = 1500;
const MAX_REPLY = 4000;
const TYPING_REFRESH_MS = 5000;

const MEMORY_TURNS = 16;
const MEMORY_CLIP = 240;
const TURNS_TTL_MS = 24 * 60 * 60_000;
const ACTS_KEEP = 12;
const ACTS_TTL_MS = 7 * 24 * 60 * 60_000;
const FACTS_MAX = 40;
const FACT_CLIP = 160;
const MEMORY_FLUSH_MS = 2500;
const MEMORY_RAM = 300;
const PRUNE_AFTER_MS = 30 * 24 * 60 * 60_000;

const OWN_MAX = 300;
const OWN_TTL_MS = 6 * 60 * 60_000;

const MAX_BUTTONS = 6;
const MAX_ROWS = 8;
const MAX_COMMANDS = 4;
const MAX_RECOVERIES = 1;
const DESC_MAX = 60;

const TEXT_TYPES = new Set(['conversation', 'extendedTextMessage']);

const FALLBACKS = [
	'😴 My brain is a bit slow right now, try again in a moment.',
	"Hmm, I couldn't think of an answer. Ask me again?",
	'⚠️ I could not reach my AI just now, please try again shortly.'
];

const REPO = 'https://github.com/t3rri-1/T3bot';
const CHANNEL = 'https://whatsapp.com/channel/0029Vb57ZHh7IUYcNttXEB3y';

const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const botName = () => (config.BOT_INFO || '').split(';')[1]?.trim() || 'T3rri Bot';
const ownerName = () => (config.BOT_INFO || '').split(';')[0]?.trim() || 'T3rri';

/* ───────────────────────────── calling Terri by name ───────────────────────────── */

const WAKE = /^\s*(?:(?:hey|hi|hello|yo|ok|okay|oi)[\s,]+)?terri(?![\w'’])[\s,:;!.\-–—]*/i;

export function stripWakeWord(text) {
	const input = String(text ?? '');
	const match = input.match(WAKE);
	return match ? input.slice(match[0].length).trim() : null;
}

function withoutMention(text, user) {
	const digits = String(user ?? '')
		.split('@')[0]
		.split(':')[0];
	let out = digits ? text.replace(new RegExp(`@${digits}\\b`, 'g'), ' ') : text;
	if (out === text) out = text.replace(/^\s*@\d{5,}\s*/, ' ');
	return out;
}

/* ───────────────────────────── hints for the AI, and other names for commands ───────────────────────────── */

export const INTENTS = [
	{
		when: 'a song by its name or artist',
		use: ['play'],
		also: ['song', 'yts', 'soundcloud'],
		note: 'play sends the song as an audio file (default for "send / play / this song called X"); song is an interactive player with synced lyrics; yts and soundcloud show results to pick from',
		aka: ['music', 'audio'],
		text: true
	},
	{ when: 'a song with the interactive player and lyrics', use: ['song'], text: true },
	{ when: 'a video by its name', use: ['video'], also: ['yts'], note: 'video sends the video file, yts shows results to pick from', text: true },
	{ when: 'search YouTube', use: ['yts'], aka: ['youtube', 'yt'], text: true },
	{ when: 'a song by its name from SoundCloud', use: ['soundcloud'], aka: ['sc'], text: true },
	{ when: 'which song is playing (reply to the audio or video)', use: ['shazam'], aka: ['identify'] },
	{ when: 'the lyrics of a song', use: ['lyrics'], text: true },
	{
		when: "the owner's or developer's number, contact or vcard",
		use: ['owner'],
		also: ['support', 'vcf'],
		note: "owner sends the bot owner's contact card, support the developers' contacts",
		aka: ['vcard', 'contact', 'developer', 'dev']
	},
	{
		when: 'info about this group: members, who is active, requests, invite link',
		use: ['groupinfo'],
		also: ['active', 'inactive', 'requests', 'invite', 'gjid', 'listgc'],
		aka: ['ginfo', 'gcinfo']
	},
	{ when: 'all the commands, help, what you can do', use: ['menu'], aka: ['help', 'commands', 'cmds'] },
	{ when: 'is the bot alive, its speed, its uptime', use: ['alive', 'ping', 'runtime'], aka: ['speed', 'latency', 'uptime'] },
	{ when: 'a sticker from an image or a video', use: ['sticker'], aka: ['stiker'] },
	{ when: 'the weather of a place', use: ['weather'], aka: ['forecast'] },
	{ when: 'tag everybody in the group', use: ['tagall'], aka: ['everyone'] },
	{ when: 'info about a movie or a series', use: ['imdb'], aka: ['movie'] },
	{ when: "someone's profile picture", use: ['getpp'], aka: ['pp', 'dp'] },
	{ when: 'turn a video into audio', use: ['mp3'] }
];

const existing = names => names.filter(name => findCommand(name)?.names?.includes(name));

export function aliasTarget(name) {
	const word = String(name ?? '').toLowerCase();
	if (!word || findCommand(word)?.names?.includes(word)) return null;
	const never = neverByAi();
	for (const intent of INTENTS) {
		if (!intent.aka?.includes(word)) continue;
		for (const target of existing(intent.use)) {
			if (!never.has(findCommand(target))) return target;
		}
	}
	return null;
}

const takesText = cmd => INTENTS.some(intent => intent.text && intent.use.some(name => cmd.names.includes(name)));

/* ───────────────────────────── commands asked for in words ───────────────────────────── */

const LEAD = /^(?:(?:hey|hi|hello|ok|okay|so|then|and|also|please|pls|plz|kindly|just|now|quickly|can you|could you|would you|will you|can u|could u|go ahead and|go ahead|i want you to|i need you to|i want to|i need to|i would like to|i'd like to|let me|lemme|i wanna)\s+)+/i;
const VERB = /^(?:send|show|give|run|execute|exec|do|use|open|display|bring|post|drop|check|see|try|launch|call)(?:\s+(?:me|us))?\s+(?:(?:the|a|an|my|your|that|this)\s+)?/i;
const TAIL = /(?:\s+(?:please|pls|plz|now|for me|for us|thanks|thank you|thx|command|cmd))+$/i;

const PLACEHOLDER = /^(?:this|that|these|those|him|her|them|it|one|ones|guy|girl|person|user|number|contact|group|chat|here|there|now|please|pls|plz|for|me|us|too|also|the|a|an|my|his|their|yourself|itself|bot)$/i;
const TARGET = /^(?:@?\+?\d[\d-]{2,}|\d{1,4}[smhd]?|on|off|enable|disable|yes|no|true|false|https?:\/\/\S+)$/i;

const isSensitive = cmd => !cmd.public || cmd.isGroup;

export function cleanArgs(args) {
	const rest = String(args ?? '')
		.split(/\s+/)
		.filter(Boolean)
		.filter(word => !PLACEHOLDER.test(word));
	return rest.every(word => TARGET.test(word)) ? rest.join(' ') : null;
}

export function commandIntent(words) {
	const text = String(words ?? '')
		.trim()
		.replace(/[?!]+$/, '')
		.trim();
	if (!text) return null;

	const tries = [];
	for (const base of new Set([text.replace(LEAD, '').trim(), text])) {
		if (!base) continue;
		const withoutVerb = base.replace(VERB, '').trim();
		for (const [line, verb] of [
			[withoutVerb, withoutVerb !== base],
			[base, false]
		]) {
			if (!line) continue;
			const bare = line.replace(TAIL, '').trim();
			if (bare) tries.push([bare, verb]);
			tries.push([line, verb]);
		}
	}

	for (const [line, verb] of tries) {
		const name = line.split(/\s+/)[0].toLowerCase();
		const cmd = findCommand(line);
		if (cmd?.names?.includes(name)) return { cmd, name, args: line.slice(name.length).trim(), verb };
	}
	for (const [line] of tries) {
		const name = line.split(/\s+/)[0].toLowerCase();
		const target = aliasTarget(name);
		if (target) return { cmd: findCommand(target), name: target, args: line.slice(name.length).trim(), verb: true };
	}
	return null;
}

export function argsFor(intent) {
	const { cmd, args, verb } = intent;
	if (!args) return '';
	if (isSensitive(cmd)) return cleanArgs(args);
	if (takesText(cmd)) return args;
	const plain = args.split(/\s+/).every(word => TARGET.test(word));
	return plain || verb ? args.replace(/^(?:in|for|of|about)\s+/i, '').trim() : null;
}

const NEVER_BY_AI = ['eval', 'exec', 'install'];
const neverByAi = () => new Set(NEVER_BY_AI.map(name => findCommand(name)).filter(Boolean));

const prefixOf = prefix => Array.from(prefix || '.')[0] || '.';

const listable = (cmd, { sudo, isGroup }, never) =>
	!cmd.on && cmd.names?.length > 0 && !never.has(cmd) && (sudo || cmd.public) && (!cmd.isGroup || isGroup);

/* ───────────────────────────── finding commands ───────────────────────────── */

const STOP = new Set(
	'the and for with this that you your are was can could would will please pls send show give get use run make let want need just some any all from into about what how who why when where there here command commands bot terri now then also one man okay yes not dont its has have had did does doing been but too very really'.split(
		' '
	)
);
const wordsOf = text => (String(text ?? '').toLowerCase().match(/[a-z0-9]+/g) || []).filter(word => word.length > 2 && !STOP.has(word));

export function closest(text, ctx, limit = 6) {
	const query = new Set(wordsOf(text));
	if (!query.size) return [];
	const never = neverByAi();
	const pool = commands.filter(cmd => listable(cmd, ctx, never)).map(cmd => ({ cmd, described: new Set(wordsOf(cmd.desc)) }));
	const seen = new Map();
	for (const { described } of pool) for (const word of described) seen.set(word, (seen.get(word) || 0) + 1);

	const scored = [];
	for (const { cmd, described } of pool) {
		let score = 0;
		for (const word of query) {
			if (cmd.names.includes(word)) score += 4;
			else if (word.length >= 4 && cmd.names.some(name => name.length >= 4 && (name.startsWith(word) || word.startsWith(name)))) score += 2;
			if (described.has(word)) score += 1 + 1 / seen.get(word);
			if (cmd.type === word) score += 0.5;
		}
		if (score > 0) scored.push({ cmd, score });
	}
	return scored.sort((a, b) => b.score - a.score).slice(0, limit);
}

export function intentCommands(name, words, ctx) {
	const never = neverByAi();
	const query = new Set(wordsOf(words));
	let best = null;
	let bestScore = 0;
	for (const intent of INTENTS) {
		let score = intent.use.includes(name) || intent.aka?.includes(name) ? 10 : 0;
		const said = new Set(wordsOf(intent.when));
		for (const word of query) if (said.has(word)) score++;
		if (score > bestScore) {
			best = intent;
			bestScore = score;
		}
	}
	if (!best || bestScore < 2) return [];
	return [...best.use, ...(best.also || [])]
		.map(item => findCommand(item))
		.filter((cmd, i, all) => cmd && listable(cmd, ctx, never) && all.indexOf(cmd) === i);
}

/* ───────────────────────────── what the AI is told ───────────────────────────── */

const tidyDesc = desc => clip(String(desc ?? '').replace(/\s+/g, ' ').trim(), DESC_MAX);

export function catalogText(ctx, { compact = false } = {}) {
	const never = neverByAi();
	const kinds = new Map();
	for (const cmd of commands) {
		if (!listable(cmd, ctx, never)) continue;
		const kind = cmd.type || 'other';
		if (!kinds.has(kind)) kinds.set(kind, []);
		kinds.get(kind).push({ names: cmd.names.slice(0, 2).join('/'), desc: tidyDesc(cmd.desc) });
	}
	return [...kinds]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([kind, list]) => {
			list.sort((a, b) => a.names.localeCompare(b.names));
			return compact
				? `${kind}: ${list.map(item => item.names).join(', ')}`
				: `${kind}:\n${list.map(item => (item.desc ? `${item.names}: ${item.desc}` : item.names)).join('\n')}`;
		})
		.join('\n');
}

function preferenceLines(ctx) {
	const never = neverByAi();
	const lines = [];
	for (const intent of INTENTS) {
		if (!intent.note) continue;
		const names = [...intent.use, ...(intent.also || [])].filter(name => {
			const cmd = findCommand(name);
			return cmd?.names?.includes(name) && listable(cmd, ctx, never);
		});
		if (names.length) lines.push(`- ${intent.when}: ${[...new Set(names)].join(' | ')}. ${intent.note}`);
	}
	return lines.join('\n');
}

function exampleLines(ctx) {
	const never = neverByAi();
	const has = name => {
		const cmd = findCommand(name);
		return cmd?.names?.includes(name) && listable(cmd, ctx, never);
	};
	const lines = [];
	if (has('play')) lines.push('"this song called gata" -> {"action":"command","command":"play","args":"gata"}');
	else if (has('yts')) lines.push('"this song called gata" -> {"action":"command","command":"yts","args":"gata"}');
	if (has('menu')) lines.push('"send menu" -> {"action":"command","command":"menu"}');
	if (has('ping') && has('menu')) lines.push('"ping then the menu" -> {"action":"commands","list":[{"command":"ping"},{"command":"menu"}]}');
	if (has('weather')) lines.push('"weather in Kampala" -> {"action":"command","command":"weather","args":"Kampala"}');
	if (has('owner')) lines.push('"send his contact" -> {"action":"command","command":"owner"}');
	if (has('block')) lines.push('"block this one" -> {"action":"command","command":"block"}');
	if (has('menu'))
		lines.push(
			`"give me buttons for the menu and the repo" -> {"action":"buttons","text":"Pick one","buttons":[{"text":"Menu","command":"menu"},{"text":"Repo","url":"${REPO}"}]}`
		);
	lines.push('"my name is Dee" -> {"action":"rich","markdown":"Nice to meet you, Dee!","remember":["their name is Dee"]}');
	lines.push('"who made you?" -> (just answer in a sentence, no JSON)');
	return lines.join('\n');
}

export function baseInstruction(ctx) {
	const prefs = preferenceLines(ctx);
	return (
		`You are ${NAME}, the assistant inside ${botName()}, a WhatsApp bot made by ${ownerName()}. ` +
		'You are NOT Google, Gemini or Meta AI and you have no apps or extensions: no Workspace, Gmail, Google Chat, Contacts, YouTube Music, Maps, Calendar, no phone settings, no permissions. ' +
		'Never say you need a permission, an app or a setting turned on, never say something is not available where the person lives, never mention any of that.\n' +
		'You are the brain of this bot. You can chat, and you can run ANY command of the bot (they are listed below) for the person who asks. Be sharp: understand fragments and slang ("this song called gata" means: send that song), use what was said and done before, and find the right command yourself by reading the list of what each one does.\n\n' +
		'RULES\n' +
		'1. When what is asked can be done by a command, RUN IT NOW, even when the person did not say "send" or "play". Never ask "do you want me to ...", never ask for permission or confirmation, never offer to try again.\n' +
		'2. To run commands, answer with ONLY the JSON object. No words before it or after it, no code block.\n' +
		'3. Pick the command by reading the list: the one that does exactly what is asked. When two fit, take the one that matches the words, otherwise the most direct one.\n' +
		'4. Several things in one message ("ping then the menu"): use "commands", in the order asked.\n' +
		'5. Ask ONE short question, and nothing else, only when something needed is missing (which song? which link?).\n' +
		'6. If no command does what is asked, say so in one short sentence and name the 1 to 3 closest commands. Never invent a command, use the exact names from the list.\n' +
		'7. "yes", "ok", "do it", "again", "the same", "another one", "that one" mean the thing you or the person said or did just before: see WHAT YOU DID and the conversation, and do it.\n' +
		'8. When a command fails you are shown why, and you may try another command that does the same job. Never repeat the same command with the same words.\n' +
		'9. Chat answers: in the language of the person, short like a chat message, Markdown allowed. No greeting, no "Terri here!", no introduction of yourself.\n' +
		'10. Memory: when the person tells you something about themselves that is worth keeping (their name, what they like, what they work on) add "remember":["..."] to a JSON action, and when they ask you to forget something add "forget":["..."]. Use what you know about them the way a friend would, without listing it.\n\n' +
		'JSON, one object (use plain URLs, never Markdown links):\n' +
		'{"action":"command","command":"name","args":"the words after the command, empty if none"}\n' +
		'{"action":"commands","list":[{"command":"name","args":"words"},{"command":"name2"}]}\n' +
		'{"action":"buttons","text":"the message","footer":"optional","image":"optional https url","buttons":[{"text":"Menu","command":"menu"},{"text":"Repo","url":"https://example.com"},{"text":"Copy","copy":"text to copy"}]}\n' +
		'{"action":"a2ui","title":"short title","text":"optional paragraph","image":"optional https url","rows":[{"label":"Speed","value":"fast"}],"buttons":[same as above]}\n' +
		'{"action":"rich","markdown":"a longer answer with **formatting**, code blocks or tables"}\n' +
		'{"action":"remember","fact":"what to keep","text":"optional answer to send"}   {"action":"forget","what":"what to forget, or all","text":"optional answer to send"}\n' +
		'Any action may also carry "remember":["..."] and "forget":["..."]. ' +
		`A button has a text of 25 characters at most and exactly one of "command" (a bot command, with its arguments), "url" or "copy". At most ${MAX_BUTTONS} buttons, ${MAX_ROWS} rows and ${MAX_COMMANDS} commands. The bot's repo is ${REPO} and its channel is ${CHANNEL}.\n\n` +
		(prefs ? `PREFERENCES (when several commands fit)\n${prefs}\n\n` : '') +
		`EXAMPLES\n${exampleLines(ctx)}`
	);
}

function ago(at) {
	const minutes = Math.max(0, Math.round((Date.now() - at) / 60_000));
	if (minutes < 1) return 'just now';
	if (minutes < 60) return `${minutes} min ago`;
	if (minutes < 48 * 60) return `${Math.round(minutes / 60)} h ago`;
	return `${Math.round(minutes / 1440)} days ago`;
}

function nowLine() {
	const zone = config.TIME_ZONE || process.env.TZ || 'UTC';
	try {
		return `${new Intl.DateTimeFormat('en-GB', { dateStyle: 'full', timeStyle: 'short', timeZone: zone }).format(new Date())} (${zone})`;
	} catch {
		return new Date().toISOString();
	}
}

const fresh = (list, ttl) => (list || []).filter(item => Date.now() - item.at < ttl);

export function memoryText(mem, observed) {
	const facts = mem?.person?.facts || [];
	const acts = fresh(mem?.chat?.acts, ACTS_TTL_MS);
	const turns = fresh(mem?.chat?.turns, TURNS_TTL_MS);

	let text = `\n\nIT IS NOW: ${nowLine()}`;
	if (mem?.name) text += `\nThe person you are talking to is called ${mem.name} on WhatsApp.`;
	if (facts.length) text += `\n\nWHAT YOU KNOW ABOUT THIS PERSON (what they told you):\n${facts.map(fact => `- ${fact.t}`).join('\n')}`;
	if (acts.length) text += `\n\nWHAT YOU DID RECENTLY FOR THEM (oldest first):\n${acts.map(act => `- ${ago(act.at)}: ${act.t}`).join('\n')}`;
	if (turns.length) text += `\n\nTHE CONVERSATION SO FAR (oldest first):\n${turns.map(turn => `${turn.f === 'u' ? 'Person' : 'You'}: ${turn.t}`).join('\n')}`;
	if (observed) text += `\n\n${observed}`;
	return text;
}

const REMINDER =
	`\n\nREMEMBER: you are ${NAME}, not Google. Do not ask, act: a command is the JSON object and nothing else. ` +
	'Never mention permissions, apps, settings or extensions.';

export function buildInstructions(ctx, mem, observed) {
	const base = baseInstruction(ctx);
	const tail = memoryText(mem, observed) + REMINDER;
	const head = '\n\nTHE COMMANDS YOU CAN RUN FOR THIS PERSON';
	return [
		`${base}${head} (name: what it does):\n${catalogText(ctx)}${tail}`,
		`${base}${head} (names only):\n${catalogText(ctx, { compact: true })}${tail}`
	];
}

const firmly = text =>
	`${NAME} is the assistant of a WhatsApp bot. She is not Google and has no Google apps, extensions, permissions or settings, and she never mentions them. ` +
	'Answer as her. If the message asks for something a bot command does, answer with ONLY the JSON object of that command, nothing else.\n\n' +
	`Message: ${text}`;

/* ───────────────────────────── reading the API's answer ───────────────────────────── */

const SUGGESTIONS_LINE = /^[\s>*_`-]*(?:suggestions?|follow[\s-]?ups?|suggested(?: questions?| replies)?)[\s*_`]*:[\s*_`]*(.+?)\s*$/i;

const cleanPill = pill =>
	pill
		.replace(/^[\s\-*•]+/, '')
		.replace(/^\d+[.)]\s+/, '')
		.replace(/^["'“”`]+|["'“”`]+$/g, '')
		.trim();

export function splitSuggestions(text) {
	const lines = String(text ?? '').split('\n');
	let last = lines.length - 1;
	while (last >= 0 && !lines[last].trim()) last--;
	const match = last >= 0 ? lines[last].match(SUGGESTIONS_LINE) : null;
	if (!match) return { answer: String(text ?? '').trim(), suggestions: [] };

	const suggestions = [];
	for (const pill of match[1].split(/\s*[|;]\s*/).map(cleanPill)) {
		if (pill && pill.length <= 80 && !suggestions.includes(pill)) suggestions.push(pill);
	}
	return { answer: lines.slice(0, last).join('\n').trim(), suggestions: suggestions.slice(0, 3) };
}

export function toWhatsApp(text) {
	return text
		.replace(/\r\n?/g, '\n')
		.replace(/\*\*(.+?)\*\*/gs, '*$1*')
		.replace(/^#{1,6}\s+(.+)$/gm, '*$1*')
		.trim();
}

const INTRO = /^\s*(?:(?:hey|hi|hello)[,!\s]+)?(?:terri here|this is terri|i['’]?m terri|it['’]?s terri|terri)\s*[!:,.\-–—]+\s*/i;
export const cleanChat = text => String(text ?? '').replace(INTRO, '').trim() || String(text ?? '').trim();

const LEAKS = [
	/\b(?:can(?:'|’)?t|cannot|unable to|not able to)\s+(?:use|access|open|connect to)\s+(?:the\s+)?(?:workspace|gmail|google\b|youtube)/i,
	/\bneed(?:s)?\s+your\s+permission\s+to\s+(?:turn\s+on|use|open|access|connect)/i,
	/\brequired\s+(?:\w+\s+)?settings\s+are\s+(?:off|disabled|turned off)/i,
	/\bturn\s+on\s+(?:these|those|the)\s+(?:\w+\s+)?settings\b/i,
	/\b(?:turn\s+on|enable|open)\s+the\s+(?:youtube(?:\s+music)?|contacts|gmail|google\s+\w+|workspace|calendar|maps)\s+app\b/i,
	/\b(?:isn['’]?t|is not|aren['’]?t|are not)\s+available\s+in\s+your\s+(?:location|country|region|language|area)/i,
	/\bI(?:'|’)?m\s+(?:just\s+)?(?:a\s+)?(?:large\s+)?language\s+model,?\s+trained\s+by\s+google/i,
	/\b(?:developed|trained|made|built)\s+by\s+google\b/i
];
export const leaked = text => LEAKS.some(pattern => pattern.test(String(text ?? '')));

/* ───────────────────────────── memory ───────────────────────────── */

const cache = new Map();
const lastReply = new Map();
const chatReplies = new Map();
const own = new Map();
let flushTimer = null;
let pruned = false;

const emptyChat = () => ({ turns: [], acts: [] });
const emptyPerson = () => ({ facts: [] });

const chatKey = message => `chat:${message.isGroup ? `${message.jid}:${message.sender}` : message.jid}`;
const personKey = message => `person:${message.sender}`;

function evict() {
	if (cache.size <= MEMORY_RAM) return;
	for (const [key, entry] of [...cache].sort((a, b) => a[1].used - b[1].used)) {
		if (cache.size <= MEMORY_RAM) break;
		if (!entry.dirty) cache.delete(key);
	}
}

async function getMemory(key, empty) {
	const hit = cache.get(key);
	if (hit) {
		hit.used = Date.now();
		return hit.value;
	}
	const stored = await loadTerriMemory(key);
	const value = { ...empty(), ...(stored && typeof stored === 'object' ? stored : {}) };
	cache.set(key, { value, dirty: false, used: Date.now() });
	evict();
	return value;
}

function touch(key) {
	const entry = cache.get(key);
	if (!entry) return;
	entry.dirty = true;
	entry.used = Date.now();
	if (!flushTimer) {
		flushTimer = setTimeout(flushMemory, MEMORY_FLUSH_MS);
		flushTimer.unref?.();
	}
}

export async function flushMemory() {
	flushTimer = null;
	for (const [key, entry] of cache) {
		if (!entry.dirty) continue;
		entry.dirty = false;
		try {
			await saveTerriMemory(key, entry.value);
		} catch (err) {
			console.log('[terri] could not save her memory (kept in memory, tried again later):', err?.message || err);
			entry.dirty = true;
			flushTimer = setTimeout(flushMemory, MEMORY_FLUSH_MS * 4);
			flushTimer.unref?.();
			return;
		}
	}
}

const addTurn = (key, chat, from, text) => {
	chat.turns.push({ f: from, t: clip(String(text), MEMORY_CLIP), at: Date.now() });
	chat.turns = chat.turns.slice(-MEMORY_TURNS);
	touch(key);
};

const addAct = (key, chat, text) => {
	chat.acts.push({ t: clip(String(text), 200), at: Date.now() });
	chat.acts = chat.acts.slice(-ACTS_KEEP);
	touch(key);
};

function addFacts(key, person, facts) {
	let changed = false;
	for (const fact of facts) {
		const text = clip(fact.replace(/\s+/g, ' ').trim(), FACT_CLIP);
		if (!text || person.facts.some(item => item.t.toLowerCase() === text.toLowerCase())) continue;
		person.facts.push({ t: text, at: Date.now() });
		changed = true;
	}
	if (person.facts.length > FACTS_MAX) person.facts = person.facts.slice(-FACTS_MAX);
	if (changed) touch(key);
	return changed;
}

function dropFacts(key, person, what) {
	const before = person.facts.length;
	if (what.some(item => /^(?:all|everything)$/i.test(item.trim()))) {
		person.facts = [];
	} else {
		const needles = what.map(item => item.toLowerCase().trim()).filter(Boolean);
		person.facts = person.facts.filter(fact => !needles.some(needle => fact.t.toLowerCase().includes(needle) || needle.includes(fact.t.toLowerCase())));
	}
	if (person.facts.length !== before) touch(key);
	return before - person.facts.length;
}

export function autoFacts(text) {
	const input = String(text ?? '').trim();
	const facts = [];
	const remember = input.match(/^\s*(?:please\s+)?remember(?:\s+that)?[\s:,-]+(.{3,200})$/i);
	if (remember) facts.push(remember[1].trim());
	const name = input.match(
		/\b(?:my name is|call me|i am called|i['’]m called)\s+([A-Za-zÀ-ɏ][A-Za-zÀ-ɏ'’ .-]{1,30}?)(?=$|[.,!?;]|\s+(?:and|but|please|ok|okay)\b)/i
	);
	if (name) facts.push(`their name is ${name[1].trim()}`);
	return facts.map(fact => clip(fact, FACT_CLIP));
}

export async function describeMemory(message) {
	const person = await getMemory(personKey(message), emptyPerson);
	const chat = await getMemory(chatKey(message), emptyChat);
	const acts = fresh(chat.acts, ACTS_TTL_MS);
	const turns = fresh(chat.turns, TURNS_TTL_MS);
	return (
		`*What Terri remembers*\n\n` +
		(person.facts.length ? `About you:\n${person.facts.map(fact => `• ${fact.t}`).join('\n')}` : '_Nothing about you yet. Tell her something, or say "Terri remember that ..."._') +
		(acts.length ? `\n\nWhat she did here:\n${acts.map(act => `• ${ago(act.at)}: ${act.t}`).join('\n')}` : '') +
		(turns.length ? `\n\n_${turns.length} lines of the conversation are in her head._` : '')
	);
}

export async function forgetMe(message) {
	const person = await getMemory(personKey(message), emptyPerson);
	const chat = await getMemory(chatKey(message), emptyChat);
	const count = person.facts.length;
	person.facts = [];
	chat.turns = [];
	chat.acts = [];
	touch(personKey(message));
	touch(chatKey(message));
	await flushMemory();
	return count;
}

export async function resetTerriMemory() {
	cache.clear();
	lastReply.clear();
	chatReplies.clear();
	own.clear();
	await wipeTerriMemory();
}

registerCache('chatbot-memory', level => {
	if (level === 'hard') {
		for (const [key, entry] of cache) if (!entry.dirty) cache.delete(key);
		own.clear();
	}
});

const track = sent => {
	const id = sent?.key?.id;
	if (id) {
		own.delete(id);
		own.set(id, Date.now());
		while (own.size > OWN_MAX) own.delete(own.keys().next().value);
	}
	return sent;
};

const isOwn = id => {
	const at = id && own.get(id);
	if (!at) return false;
	if (Date.now() - at > OWN_TTL_MS) {
		own.delete(id);
		return false;
	}
	return true;
};

export const clearTerriMemory = () => {
	cache.clear();
	lastReply.clear();
	chatReplies.clear();
};

const withinLimits = (key, jid) => {
	const now = Date.now();
	if (now - (lastReply.get(key) || 0) < COOLDOWN_MS) return false;
	const recent = (chatReplies.get(jid) || []).filter(at => now - at < 60_000);
	if (recent.length >= CHAT_LIMIT) return false;
	lastReply.set(key, now);
	recent.push(now);
	chatReplies.set(jid, recent);
	if (lastReply.size > 500) {
		for (const [k, at] of lastReply) if (now - at > 60_000) lastReply.delete(k);
		for (const [j, list] of chatReplies) if (!list.some(at => now - at < 60_000)) chatReplies.delete(j);
	}
	return true;
};

/* ───────────────────────────── the handler ───────────────────────────── */

async function pickMessage(message, forced) {
	if (!message.text || !TEXT_TYPES.has(message.mtype)) return null;
	if (isJidBroadcast(message.jid) || message.jid.endsWith('@newsletter')) return null;

	const named = forced === undefined ? stripWakeWord(message.text) : forced;
	const mentioned = !!message.isGroup && (message.mention || []).some(jid => areJidsSameUser(jid, message.user));
	const repliedToHer = !!message.reply_message && isOwn(message.reply_message.id);
	const called = named !== null || mentioned;
	const addressed = called || repliedToHer;

	if (message.fromMe && !addressed) return null;

	if (!addressed) {
		const settings = await getChatbot();
		if (!settings.enabled) return null;
		if (message.isGroup) {
			if (!settings.gc || !message.reply_message?.fromMe) return null;
		} else if (!settings.dm) {
			return null;
		}
	}

	const sudo = await isSudo(message.sender, message.user);
	if (!sudo) {
		const { disablegc, disabledm } = await getConfig();
		if (message.isGroup) {
			if (disablegc) return null;
		} else if (disabledm && !areJidsSameUser(message.data?.chat || message.jid, message.user)) {
			return null;
		}
	}

	let text = named ?? (mentioned ? withoutMention(message.text, message.user) : message.text);
	text = text.replace(/\s+/g, ' ').trim();
	if (!text) {
		if (!called) return null;
		text = 'Hi';
	}
	if (!called && /^\$\s/.test(message.text) && sudo) return null;
	if (await isBanned(message.sender)) return null;
	return { text: clip(text, MAX_INPUT), called, sudo };
}

/* ───────────────────────────── running commands, and seeing what they did ───────────────────────────── */

function describeSent(content) {
	if (content === null || typeof content !== 'object') return { kind: 'text', text: clip(String(content ?? ''), 200) };
	for (const kind of ['image', 'video', 'audio', 'document', 'sticker', 'contacts', 'location', 'poll']) {
		if (kind in content) return { kind, text: clip(String(content.caption ?? content.fileName ?? ''), 120) };
	}
	if (content.nativeFlow || content.buttons || content.cards) return { kind: 'buttons', text: clip(String(content.text ?? content.caption ?? ''), 120) };
	if (content.richResponse) return { kind: 'rich', text: '' };
	if (typeof content.text === 'string') return { kind: 'text', text: clip(content.text, 200) };
	return { kind: 'other', text: '' };
}

const REFUSED = /owners only|you are banned|command is disabled|command is for groups/i;

async function runObserved(line, message) {
	const outputs = [];
	const reactions = [];
	let failure = null;

	const real = message.client;
	const client = new Proxy(real, {
		get(target, prop) {
			if (prop === 'sendMessage') {
				return async (jid, content, opts) => {
					if (content?.react) reactions.push(content.react.text);
					else outputs.push(describeSent(content));
					return track(await target.sendMessage(jid, content, opts));
				};
			}
			const value = target[prop];
			return typeof value === 'function' ? value.bind(target) : value;
		}
	});
	const data = message.data;
	const msg = Object.create(data, {
		send: {
			value: async (content, options) => {
				outputs.push(describeSent(content));
				return data.send(content, options);
			}
		},
		error: {
			value: async (cmd, error) => {
				failure = error;
				return data.error(cmd, error);
			}
		}
	});

	const handled = await runBotCommand(line, msg, client, new Message(client, msg));
	const refused = outputs.some(output => REFUSED.test(output.text)) && !reactions.includes('💫');
	return { handled, outputs, failure, refused, ok: !failure && !refused && !reactions.includes('💔') };
}

function summarizeRun(line, run) {
	if (run.failure) return `ran ${line}: it crashed (${clip(String(run.failure?.message || 'error'), 80)})`;
	if (run.refused) return `tried ${line}: not allowed (${clip(run.outputs[0]?.text.replace(/[`*_]/g, '') || 'refused', 60)})`;
	const bits = run.outputs
		.slice(0, 3)
		.map(output => (output.kind === 'text' ? `said "${clip(output.text, 60)}"` : `sent ${output.kind}${output.text ? ` "${clip(output.text, 50)}"` : ''}`));
	return `ran ${line}${bits.length ? `: ${bits.join(', ')}` : ''}`;
}

const FAIL_WORDS = /\b(?:not found|no results?|couldn['’]?t|could not|can['’]?t|cannot|failed|failure|error|invalid|unable|unsupported|too large|try again|give me|provide|usage|missing|nothing found)\b/i;

function whyFailed(run) {
	if (run.refused) return null;
	if (run.failure) return `it crashed with: ${clip(String(run.failure?.message || 'an error'), 160)}`;
	if (run.outputs.some(output => output.kind !== 'text')) return null;
	const said = run.outputs
		.map(output => output.text)
		.join(' ')
		.replace(/[`*_]/g, '')
		.trim();
	return said && said.length < 240 && FAIL_WORDS.test(said) ? `it only said: "${clip(said, 160)}"` : null;
}

async function runNamedCommand(message, text) {
	const intent = commandIntent(text);
	if (!intent) return null;
	const args = argsFor(intent);
	if (args === null) return null;

	const line = args ? `${intent.name} ${args}` : intent.name;
	console.log(`[terri] ${message.sender} -> ${line}`);
	const run = await runObserved(line, message);
	return run.handled ? { line, run } : null;
}

/* ───────────────────────────── sending what the AI chose ───────────────────────────── */

function nativeFlowOf(buttons, prefix) {
	const never = neverByAi();
	const flow = [];
	for (const button of buttons) {
		if (button.url) flow.push({ text: button.text, url: button.url });
		else if (button.copy) flow.push({ text: button.text, copy: button.copy });
		else if (button.command) {
			const name = aliasTarget(button.command.name) || button.command.name;
			const line = button.command.args ? `${name} ${button.command.args}` : name;
			const cmd = findCommand(line);
			if (!cmd || !cmd.names.includes(name) || never.has(cmd)) continue;
			flow.push({ text: button.text, id: `${prefix}${line}` });
		}
	}
	return flow;
}

function a2uiCard(action) {
	const ui = new A2UI();
	const parts = [];
	if (action.image) parts.push(ui.image(action.image, { variant: 'header' }));
	parts.push(ui.text(action.title, { variant: 'h1' }));
	if (action.text) parts.push(ui.text(action.text));
	if (action.rows.length) {
		parts.push(ui.card(ui.column(action.rows.map(row => ui.text(row.label && row.value ? `${row.label}: ${row.value}` : row.label || row.value)))));
	}
	return ui.root(parts);
}

const plainVersion = action =>
	action.type === 'a2ui'
		? [`*${action.title}*`, action.text, ...action.rows.map(row => `• ${[row.label, row.value].filter(Boolean).join(': ')}`)].filter(Boolean).join('\n')
		: action.text;

function noCommandText(words, ctx, prefix, name = '') {
	const fromGuide = intentCommands(name, words, ctx);
	const near = (fromGuide.length ? fromGuide : closest(words, ctx, 3).map(({ cmd }) => cmd)).slice(0, 3);
	return (
		"_I don't have a command for that yet._" +
		(near.length
			? `\n_Closest:_\n${near.map(cmd => `• *${prefix}${cmd.names[0]}*: ${clip(String(cmd.desc || '').replace(/\s+/g, ' '), 70)}`).join('\n')}`
			: '')
	);
}

async function runCommands(message, list, env) {
	const { say, options, prefix, ctx, text, tried } = env;
	const lines = [];
	const notes = [];
	let problem = null;

	for (const item of list) {
		const name = aliasTarget(item.name) || item.name;
		const line = item.args ? `${name} ${item.args}` : name;
		const cmd = findCommand(line);

		if (!cmd || !cmd.names.includes(name)) {
			notes.push(`there is no command called ${item.name}`);
			await say({ text: noCommandText(text, ctx, prefix, item.name) }, options);
			break;
		}
		if (neverByAi().has(cmd)) {
			notes.push(`${name} has to be typed out`);
			await say({ text: `_I don't run *${name}* on my own, it runs code. If you mean it, type it: *${prefix}${name}*_` }, options);
			break;
		}
		if (tried.has(line.toLowerCase())) break;
		tried.add(line.toLowerCase());

		console.log(`[terri] ${message.sender} -> ${line} (the AI picked it)`);
		const run = await runObserved(line, message);
		lines.push(line);
		notes.push(summarizeRun(line, run));

		const why = whyFailed(run);
		if (run.refused || why) {
			problem = why ? `You ran "${line}" and ${why}.` : null;
			break;
		}
	}
	return { lines, notes, problem };
}

async function perform(message, action, env) {
	const { client, jid } = message;
	const { quoted, prefix, say, options } = env;
	let summary = '';
	let problem = null;
	const acts = [];

	if (action.type === 'command' || action.type === 'commands') {
		const list = action.type === 'command' ? [{ name: action.name, args: action.args }] : action.list;
		const done = await runCommands(message, list, env);
		acts.push(...done.notes);
		problem = done.problem;
		summary = done.notes.length ? `(${done.notes.join('; ')})` : '';
	} else if (action.type === 'buttons') {
		const flow = nativeFlowOf(action.buttons, prefix);
		const picture = action.image ? await firstPicture([action.image]) : null;
		if (flow.length) {
			await say(
				{
					...(picture ? { image: picture, caption: toWhatsApp(action.text) } : { text: toWhatsApp(action.text) }),
					...(action.footer ? { footer: action.footer } : {}),
					nativeFlow: flow
				},
				options
			);
		} else {
			track(await sendRich(client, jid, cleanChat(action.text), { quoted }));
		}
		summary = `(I sent a message with buttons) ${action.text}`;
		acts.push(`sent a message with buttons: ${clip(action.text, 80)}`);
	} else if (action.type === 'a2ui') {
		const flow = nativeFlowOf(action.buttons, prefix);
		try {
			track(await sendA2UIWidget(client, jid, { a2ui: a2uiCard(action), contextInfo: { expiration: 7776000 }, singleScreen: true }));
			if (flow.length) await say({ text: action.title, nativeFlow: flow }, options);
		} catch (err) {
			console.log('[terri] the A2UI card was not accepted, sending it as a message:', err?.message || err);
			const plain = plainVersion(action);
			if (flow.length) await say({ text: toWhatsApp(plain), nativeFlow: flow }, options);
			else track(await sendRich(client, jid, plain, { quoted }));
		}
		summary = `(I sent a card) ${action.title}`;
		acts.push(`sent a card: ${clip(action.title, 80)}`);
	} else if (action.type === 'remember' || action.type === 'forget') {
		const text = action.text || (action.type === 'remember' ? '👍 I will remember that.' : '👍 Forgotten.');
		track(await sendRich(client, jid, cleanChat(text), { quoted }));
		summary = text;
	} else {
		const markdown = cleanChat(action.type === 'rich' ? action.markdown : action.text);
		try {
			track(await sendRich(client, jid, markdown, { quoted }));
		} catch (err) {
			console.log('[terri] the rich reply was not sent, sending plain text:', err?.message || err);
			await say({ text: toWhatsApp(markdown) }, options);
		}
		summary = markdown;
	}
	return { summary, problem, acts };
}

/* ───────────────────────────── answering ───────────────────────────── */

const observation = (problem, tried) =>
	`WHAT JUST HAPPENED: ${problem} The person has seen that. If another command in the list can do the same job, run it now (JSON only, not one you already tried: ${[...tried].join(', ')}). ` +
	'If none can, say in one short sentence what went wrong and what they could do. Do not ask questions.';

async function reply(message, { text, called, sudo }) {
	const { client, jid } = message;

	const quoted = message.isGroup ? { key: message.key, message: message.message } : undefined;
	const options = quoted ? { quoted } : {};
	const say = (content, opts) => client.sendMessage(jid, content, opts).then(track);

	const cKey = chatKey(message);
	const pKey = personKey(message);
	const chat = await getMemory(cKey, emptyChat);
	const person = await getMemory(pKey, emptyPerson);

	addFacts(pKey, person, autoFacts(text));

	if (called) {
		const ran = await runNamedCommand(message, text);
		if (ran) {
			message.typing = false;
			addTurn(cKey, chat, 'u', text);
			addAct(cKey, chat, summarizeRun(ran.line, ran.run));
			return;
		}
	}

	const prefix = prefixOf((await getConfig()).PREFIX);
	const ctx = { sudo, isGroup: !!message.isGroup, text };
	const mem = { chat, person, name: message.pushName };

	const presence = async state => {
		try {
			await client.sendPresenceUpdate(state, jid);
		} catch {}
	};

	const tried = new Set();
	let observed = null;
	let summary = '';
	const acts = [];
	let action = null;

	await presence('composing');
	const keepTyping = setInterval(() => presence('composing'), TYPING_REFRESH_MS);
	try {
		for (let round = 0; round <= MAX_RECOVERIES; round++) {
			const [full, compact] = buildInstructions(ctx, mem, observed);
			const askOnce = async (msg, sys) => {
				const r = await aiAsk({ sys, text: msg });
				console.log(`[terri] answered by ${r.via}`);
				return clip(r.text, MAX_REPLY);
			};
			let answer;
			try {
				answer = await askOnce(text, full);
			} catch (err) {
				console.log('[terri] full instruction failed, retrying compact:', err?.message || err);
				answer = await askOnce(text, compact);
			}
			action = parseAction(answer);
			if (action.type === 'chat' && leaked(answer)) {
				console.log('[terri] the AI answered as Google, asking again');
				answer = await askOnce(firmly(text), full);
				action = parseAction(answer);
			}
			if (action.type === 'chat' && leaked(answer)) action = { type: 'leaked' };
			if (action.type === 'broken' || action.type === 'leaked') break;

			if (action.remember?.length) addFacts(pKey, person, action.remember);
			if (action.forget?.length) dropFacts(pKey, person, action.forget);

			const done = await perform(message, action, { quoted, prefix, ctx, say, text, options, tried });
			summary = done.summary;
			acts.push(...done.acts);
			if (done.problem && round < MAX_RECOVERIES) {
				observed = observation(done.problem, tried);
				continue;
			}
			break;
		}
	} catch (err) {
		console.log('[terri] could not answer:', err?.message || err);
		action = { type: 'failed' };
	} finally {
		clearInterval(keepTyping);
	}
	await presence('paused');

	if (action.type === 'failed') {
		await say({ text: FALLBACKS[Math.floor(Math.random() * FALLBACKS.length)] }, options);
		return;
	}
	if (action.type === 'broken') {
		await say({ text: FALLBACKS[1] }, options);
		return;
	}
	if (action.type === 'leaked') {
		await say(
			{ text: noCommandText(text, ctx, prefix).replace("I don't have a command for that yet.", "I couldn't work that out, try it with other words.") },
			options
		);
		return;
	}

	addTurn(cKey, chat, 'u', text);
	if (summary) addTurn(cKey, chat, 'b', summary);
	for (const act of acts) addAct(cKey, chat, act);
}

export async function Terri(message, forced) {
	const picked = await pickMessage(message, forced);
	if (!picked) return;

	const key = message.isGroup ? `${message.jid}:${message.sender}` : message.jid;
	if (!withinLimits(key, message.jid)) return;

	if (!pruned) {
		pruned = true;
		pruneTerriMemory('chat:', PRUNE_AFTER_MS).catch(() => {});
	}

	message.typing = true;
	reply(message, picked).catch(err => console.log('[terri] could not reply:', err?.message || err));
}