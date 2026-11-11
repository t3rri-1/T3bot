/**
 * Meta-AI-style answers: text, code blocks and tables in one message, built with Baileys' own `richResponse`.
 *
 *   await message.sendRich('**Hello**\n\n```js\nconsole.log(1)\n```');
 *
 * Buttons, lists, native flows and carousels are not wrapped by the bot any more, they are plain Baileys content
 * (see "Sending Interactive Messages" in the Baileys README):
 *
 *   await message.client.sendMessage(message.jid, {
 *     text: 'Pick one',
 *     footer: 'T3rri',
 *     nativeFlow: [
 *       { text: 'Menu', id: '.menu' },                    // quick reply: the id comes back as a message
 *       { text: 'Repo', url: 'https://github.com/...' },  // link
 *       { text: 'Copy', copy: 'text to copy' },           // copies to the clipboard
 *       { text: 'Pick', sections: [{ title: 'A', rows: [{ title: 'One', description: '', id: '.one' }] }] } // list
 *     ]
 *   });
 */
import { tokenizeCode } from 'baileys';

/* ───────────────────────────── markdown -> blocks ───────────────────────────── */

const FENCE_OPEN = /^\s*(`{3,}|~{3,})\s*([\w+#.-]*)[^\n]*$/;
const TABLE_SEPARATOR = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/;

// What a fence calls its language -> the name Baileys' tokenizeCode knows (css, html, javascript, typescript,
// python, golang, rust, c, c#, c++, bash, bat, powershell). Anything else is still shown, just not highlighted.
const LANGUAGES = {
	js: 'javascript',
	jsx: 'javascript',
	mjs: 'javascript',
	cjs: 'javascript',
	node: 'javascript',
	nodejs: 'javascript',
	ts: 'typescript',
	tsx: 'typescript',
	py: 'python',
	python3: 'python',
	go: 'golang',
	cpp: 'c++',
	cc: 'c++',
	cxx: 'c++',
	cs: 'c#',
	csharp: 'c#',
	rs: 'rust',
	sh: 'bash',
	shell: 'bash',
	zsh: 'bash',
	console: 'bash',
	cmd: 'bat',
	batch: 'bat',
	ps1: 'powershell',
	ps: 'powershell',
	htm: 'html',
	xml: 'html'
};

export const codeLanguage = name => {
	const lang = String(name || '').toLowerCase();
	return LANGUAGES[lang] || lang || 'text';
};

const splitRow = line => {
	let row = line.trim();
	if (row.startsWith('|')) row = row.slice(1);
	if (row.endsWith('|') && !row.endsWith('\\|')) row = row.slice(0, -1);
	return row.split(/(?<!\\)\|/).map(cell => cell.trim().replace(/\\\|/g, '|'));
};

const isTableAt = (lines, i) =>
	lines[i]?.includes('|') && lines[i + 1]?.includes('|') && TABLE_SEPARATOR.test(lines[i + 1]);

/**
 * Splits markdown into the parts an AI answer is made of:
 *   { type: 'text', text }  { type: 'code', language, code }  { type: 'table', rows }  (rows[0] is the header)
 */
export function parseMarkdown(input) {
	const lines = String(input ?? '')
		.replace(/\r\n?/g, '\n')
		.split('\n');
	const blocks = [];
	let text = [];

	const flush = () => {
		const body = text.join('\n').trim();
		if (body) blocks.push({ type: 'text', text: body });
		text = [];
	};

	for (let i = 0; i < lines.length; i++) {
		const fence = lines[i].match(FENCE_OPEN);
		// "```like this```" on one line is inline code, not the start of a block
		if (fence && !lines[i].includes(fence[1], lines[i].indexOf(fence[1]) + fence[1].length)) {
			flush();
			const close = new RegExp(`^\\s*${fence[1][0] === '`' ? '`' : '~'}{${fence[1].length},}\\s*$`);
			const code = [];
			for (i++; i < lines.length && !close.test(lines[i]); i++) code.push(lines[i]);
			blocks.push({ type: 'code', language: fence[2] || '', code: code.join('\n') });
			continue;
		}

		if (isTableAt(lines, i)) {
			flush();
			const rows = [splitRow(lines[i])];
			for (i += 2; i < lines.length && lines[i].includes('|') && lines[i].trim(); i++) rows.push(splitRow(lines[i]));
			i--;
			blocks.push({ type: 'table', rows });
			continue;
		}

		text.push(lines[i]);
	}
	flush();
	return blocks;
}

/* ───────────────────────────── the Baileys content ───────────────────────────── */

// every row as wide as the widest one, the first row is the heading
const toTable = rows => {
	const width = Math.max(...rows.map(row => row.length));
	return rows.map((row, index) => ({
		isHeading: index === 0,
		items: Array.from({ length: width }, (_, column) => String(row[column] ?? ''))
	}));
};

/**
 * The content object Baileys wants for a rich response, made from markdown:
 *   { richResponse: [{ text }, { language, code }, { table }, ...] }
 * `disclaimer` is the small grey line Meta AI shows under an answer.
 */
export function richContent(markdown, { disclaimer } = {}) {
	const richResponse = [];
	for (const block of parseMarkdown(markdown)) {
		if (block.type === 'code') {
			if (!block.code.trim()) continue;
			const language = codeLanguage(block.language);
			richResponse.push({ language, code: tokenizeCode(block.code, language) });
		} else if (block.type === 'table') {
			richResponse.push({ table: toTable(block.rows) });
		} else {
			richResponse.push({ text: block.text });
		}
	}
	if (!richResponse.length) throw new Error('Nothing to send');
	return { richResponse, ...(disclaimer ? { disclaimerText: disclaimer } : {}) };
}

/** Sends markdown as one Meta-AI-style message. Resolves with the sent message. */
export async function sendRich(client, jid, markdown, { quoted, disclaimer, ...sendOptions } = {}) {
	return client.sendMessage(jid, richContent(markdown, { disclaimer }), {
		...(quoted ? { quoted } : {}),
		...sendOptions
	});
}
