import { DataTypes, Op } from 'sequelize';
import { DATABASE } from '#lib';

/**
 * What Terri remembers, so that it is still there after a restart. One row for each thing remembered:
 *   chat:<chat>  or  chat:<chat>:<person>   the conversation, and what she did there
 *   person:<jid>                            what she knows about a person, wherever they talk to her
 * `data` is JSON (bot/terri.js decides what is in it). A table of its own, so an existing database needs no
 * migration: sync() creates it.
 */
export const TerriMemory = DATABASE.define(
	'TerriMemory',
	{
		key: {
			type: DataTypes.STRING(220),
			primaryKey: true,
			allowNull: false,
		},
		data: {
			type: DataTypes.TEXT,
			allowNull: false,
			defaultValue: '{}',
		},
		// when it was last changed, in ms since 1970 (a plain number, so SQLite and Postgres treat it the same)
		touched: {
			type: DataTypes.BIGINT,
			allowNull: false,
			defaultValue: 0,
		},
	},
	{
		tableName: 'terri_memory',
		timestamps: false,
	},
);

/** The memory kept under `key` (an object), or null when there is none. Never throws, a broken row is none. */
async function loadTerriMemory(key) {
	try {
		const row = await TerriMemory.findByPk(key);
		return row ? JSON.parse(row.data) : null;
	} catch {
		return null;
	}
}

/** Keeps `value` (an object) under `key`. Throws when the database cannot be written, the caller decides. */
async function saveTerriMemory(key, value) {
	await TerriMemory.upsert({ key, data: JSON.stringify(value), touched: Date.now() });
}

async function deleteTerriMemory(key) {
	await TerriMemory.destroy({ where: { key } });
}

/** Everything that is remembered, all rows (the owner's `terri reset`). */
async function wipeTerriMemory() {
	await TerriMemory.destroy({ where: {} });
}

/** Forgets the rows under `prefix` ("chat:") that were not touched for `olderThanMs`. Resolves with how many. */
async function pruneTerriMemory(prefix, olderThanMs) {
	try {
		return await TerriMemory.destroy({
			where: { key: { [Op.like]: `${prefix}%` }, touched: { [Op.lt]: Date.now() - olderThanMs } },
		});
	} catch {
		return 0;
	}
}

export { loadTerriMemory, saveTerriMemory, deleteTerriMemory, wipeTerriMemory, pruneTerriMemory };
