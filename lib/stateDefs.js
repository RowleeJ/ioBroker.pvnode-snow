'use strict';

/**
 * Creates the channel and the five forecast states shared by live, frozen and active.
 *
 * @param {string} prefix channel id
 * @param {{ en: string, de: string }} name channel name
 * @returns {Array<{ id: string, type: 'channel'|'state', common: Record<string, any> }>} object definitions
 */
function seriesStates(prefix, name) {
	/**
	 * @param {string} id state id below the channel
	 * @param {string} en English name
	 * @param {string} de German name
	 * @param {Record<string, any>} common type, role, unit, …
	 * @returns {{ id: string, type: 'state', common: Record<string, any> }} object definition
	 */
	const state = (id, en, de, common) => ({
		id: `${prefix}.${id}`,
		type: /** @type {const} */ ('state'),
		common: { name: { en, de }, read: true, write: false, ...common },
	});
	const energy = { type: 'number', role: 'value.energy', unit: 'kWh' };
	const json = { type: 'string', role: 'json', def: '[]' };
	return [
		{ id: prefix, type: 'channel', common: { name } },
		state('todayKwh', 'Forecast energy today', 'Prognose Ertrag heute', energy),
		state('tomorrowKwh', 'Forecast energy tomorrow', 'Prognose Ertrag morgen', energy),
		state('powerNow', 'Forecast power current slot', 'Prognose Leistung aktueller Slot', {
			type: 'number',
			role: 'value.power',
			unit: 'W',
		}),
		state('todayJson', 'Forecast series today (15 min)', 'Prognosereihe heute (15 min)', json),
		state('tomorrowJson', 'Forecast series tomorrow (15 min)', 'Prognosereihe morgen (15 min)', json),
	];
}

/**
 * Object definitions created by the adapter on startup.
 * info.connection is defined in io-package.json (instanceObjects).
 *
 * @type {Array<{ id: string, type: 'channel'|'state', common: Record<string, any> }>}
 */
const OBJECTS = [
	{
		id: 'info',
		type: 'channel',
		common: { name: { en: 'Information', de: 'Informationen' } },
	},
	{
		id: 'info.lastFetch',
		type: 'state',
		common: {
			name: { en: 'Last successful fetch', de: 'Letzter erfolgreicher Abruf' },
			type: 'string',
			role: 'date',
			read: true,
			write: false,
			def: '',
		},
	},
	{
		id: 'info.computedAt',
		type: 'state',
		common: {
			name: { en: 'Forecast computed at (pvnode)', de: 'Prognose berechnet um (pvnode)' },
			type: 'string',
			role: 'date',
			read: true,
			write: false,
			def: '',
		},
	},
	{
		id: 'info.nextPollAt',
		type: 'state',
		common: {
			name: { en: 'Recommended next poll (pvnode)', de: 'Empfohlener nächster Abruf (pvnode)' },
			type: 'string',
			role: 'date',
			read: true,
			write: false,
			def: '',
		},
	},
	{
		id: 'info.requestsRemaining',
		type: 'state',
		common: {
			name: { en: 'Remaining requests this month', de: 'Verbleibende Abrufe in diesem Monat' },
			type: 'string',
			role: 'text',
			read: true,
			write: false,
			def: '',
		},
	},
	{
		id: 'info.lastError',
		type: 'state',
		common: {
			name: { en: 'Last error or notice', de: 'Letzter Fehler oder Hinweis' },
			type: 'string',
			role: 'text',
			read: true,
			write: false,
			def: '',
		},
	},
	{
		id: 'control',
		type: 'channel',
		common: { name: { en: 'Control', de: 'Steuerung' } },
	},
	{
		id: 'control.snowMode',
		type: 'state',
		common: {
			name: { en: 'Snow mode (use frozen forecast)', de: 'Schneemodus (eingefrorene Prognose verwenden)' },
			type: 'boolean',
			role: 'switch',
			read: true,
			write: true,
			def: false,
		},
	},
	{
		id: 'control.snapshotNow',
		type: 'state',
		common: {
			name: { en: 'Take snapshot now', de: 'Snapshot jetzt auslösen' },
			type: 'boolean',
			role: 'button',
			read: false,
			write: true,
		},
	},
	...seriesStates('live', { en: 'Live forecast (latest fetch)', de: 'Live-Prognose (letzter Abruf)' }),
	...seriesStates('frozen', { en: 'Frozen forecast (snapshot)', de: 'Eingefrorene Prognose (Snapshot)' }),
	{
		id: 'frozen.snapshotAt',
		type: 'state',
		common: {
			name: {
				en: 'Time of the evening snapshot (forecast for tomorrow)',
				de: 'Zeitpunkt des Abend-Snapshots (Prognose für morgen)',
			},
			type: 'string',
			role: 'date',
			read: true,
			write: false,
			def: '',
		},
	},
	{
		id: 'frozen.todaySnapshotAt',
		type: 'state',
		common: {
			name: {
				en: 'Time at which the forecast for today was frozen',
				de: 'Zeitpunkt, an dem die Prognose für heute eingefroren wurde',
			},
			type: 'string',
			role: 'date',
			read: true,
			write: false,
			def: '',
		},
	},
	...seriesStates('active', {
		en: 'Active forecast (today: snow mode ? frozen : live, tomorrow: live)',
		de: 'Aktive Prognose (heute: Schneemodus ? eingefroren : live, morgen: live)',
	}),
];

module.exports = { OBJECTS };
