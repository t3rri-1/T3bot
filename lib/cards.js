/**
 * The cards of a search result are plain Baileys content, no builder needed:
 *
 *   one result    { image, caption, footer, nativeFlow: [{ text, id }] }
 *   many results  { text, footer, cards: [{ image, caption, footer, nativeFlow: [{ text, id }] }, ...] }
 *
 * Baileys uploads the picture of every card itself, but one card whose picture cannot be loaded makes the whole
 * carousel fail. firstPicture() downloads and checks the pictures first, so a card can fall back to the next one.
 */
import { getBizBinaryNode } from 'baileys';
import { getBuffer, detectType } from '#utils';

/**
 * Baileys adds WhatsApp's "biz" node to every message that has buttons, but a carousel keeps its buttons inside the
 * cards, so it gets none. The old button builder gave carousels that node, so they are given it here, made by
 * Baileys itself, the same one every other button message gets:
 *   client.sendMessage(jid, { text, footer, cards }, { additionalNodes: carouselNodes() })
 */
export const carouselNodes = () => [getBizBinaryNode({ interactiveMessage: { nativeFlowMessage: {} } })];

/**
 * The first of `candidates` (urls or Buffers) that really is a picture WhatsApp can show.
 * Resolves with a Buffer, or null when none of them works.
 */
export async function firstPicture(candidates = []) {
	for (const source of candidates) {
		if (!source) continue;
		try {
			const picture = await getBuffer(source);
			const { mime } = await detectType(picture);
			if (mime.startsWith('image/') && !mime.includes('svg')) return picture;
		} catch {
			// this one could not be loaded, the next candidate is tried
		}
	}
	return null;
}
