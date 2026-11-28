'use strict';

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
		id: 'live',
		type: 'channel',
		common: { name: { en: 'Live forecast (latest fetch)', de: 'Live-Prognose (letzter Abruf)' } },
	},
	{
		id: 'live.todayKwh',
		type: 'state',
		common: {
			name: { en: 'Forecast energy today', de: 'Prognose Ertrag heute' },
			type: 'number',
			role: 'value.energy',
			unit: 'kWh',
			read: true,
			write: false,
		},
	},
	{
		id: 'live.tomorrowKwh',
		type: 'state',
		common: {
			name: { en: 'Forecast energy tomorrow', de: 'Prognose Ertrag morgen' },
			type: 'number',
			role: 'value.energy',
			unit: 'kWh',
			read: true,
			write: false,
		},
	},
	{
		id: 'live.powerNow',
		type: 'state',
		common: {
			name: { en: 'Forecast power current slot', de: 'Prognose Leistung aktueller Slot' },
			type: 'number',
			role: 'value.power',
			unit: 'W',
			read: true,
			write: false,
		},
	},
	{
		id: 'live.todayJson',
		type: 'state',
		common: {
			name: { en: 'Forecast series today (15 min)', de: 'Prognosereihe heute (15 min)' },
			type: 'string',
			role: 'json',
			read: true,
			write: false,
			def: '[]',
		},
	},
	{
		id: 'live.tomorrowJson',
		type: 'state',
		common: {
			name: { en: 'Forecast series tomorrow (15 min)', de: 'Prognosereihe morgen (15 min)' },
			type: 'string',
			role: 'json',
			read: true,
			write: false,
			def: '[]',
		},
	},
];

module.exports = { OBJECTS };
