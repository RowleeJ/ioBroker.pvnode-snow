'use strict';

/**
 * Pure helpers to build the future series written to InfluxDB via the influxdb adapter's
 * 'storeState' command (same approach as ioBroker.pvforecast with summary.power).
 */

const { toJsonSeries } = require('./forecastUtils');

/**
 * @typedef {{ ts: number, w: number }} Point
 * @typedef {import('./frozenLogic').FrozenState} FrozenState
 * @typedef {import('./pvnodeClient').Forecast} Forecast
 */

/**
 * All days of a forecast as one series (ms timestamps, sorted).
 *
 * @param {Forecast|null|undefined} forecast forecast
 * @returns {Point[]} series
 */
function forecastSeries(forecast) {
	if (!forecast || !forecast.days) {
		return [];
	}
	return Object.keys(forecast.days)
		.sort()
		.flatMap(date => toJsonSeries(forecast.days[date].series));
}

/**
 * Frozen series: frozen today/tomorrow where available, live values for all other days
 * (day after tomorrow onwards, or days without frozen data).
 *
 * @param {FrozenState} frozen frozen state
 * @param {Forecast|null|undefined} forecast live forecast
 * @returns {Point[]} series
 */
function composeFrozenSeries(frozen, forecast) {
	/** @type {Record<string, Point[]>} */
	const byDate = {};
	if (forecast && forecast.days) {
		for (const [date, day] of Object.entries(forecast.days)) {
			byDate[date] = toJsonSeries(day.series);
		}
	}
	for (const day of [frozen.today, frozen.tomorrow]) {
		if (day && day.series.length > 0) {
			byDate[day.date] = day.series;
		}
	}
	return Object.keys(byDate)
		.sort()
		.flatMap(date => byDate[date]);
}

/**
 * Points with ts >= fromTs.
 *
 * @param {Point[]} series series
 * @param {number} fromTs start (ms)
 * @returns {Point[]} future points
 */
function futurePoints(series, fromTs) {
	return series.filter(p => p.ts >= fromTs);
}

/**
 * Points that were not written yet or whose value changed.
 *
 * @param {Point[]} points candidate points
 * @param {Map<number, number>} written last written values (ts -> w)
 * @returns {Point[]} points to send
 */
function changedPoints(points, written) {
	return points.filter(p => typeof p.w === 'number' && Number.isFinite(p.w) && written.get(p.ts) !== p.w);
}

/**
 * Builds the storeState message (one id, many states).
 *
 * @param {string} id full state id (measurement name)
 * @param {Point[]} points points to write
 * @param {string} from sender, e.g. 'system.adapter.pvnode-snow.0'
 * @returns {{ id: string, state: { ts: number, val: number, ack: boolean, from: string, q: number }[] }} message
 */
function toStoreStateMessage(id, points, from) {
	return {
		id,
		state: points.map(p => ({ ts: p.ts, val: p.w, ack: true, from, q: 0 })),
	};
}

/**
 * Normalizes the configured influxdb instance ('0' -> 'influxdb.0', like pvforecast).
 *
 * @param {unknown} name configured instance
 * @returns {string|null} instance name or null if not configured
 */
function normalizeInstance(name) {
	const s = String(name ?? '').trim();
	if (!s) {
		return null;
	}
	const short = s.replace(/^system\.adapter\./, '');
	return short.startsWith('influxdb.') ? short : `influxdb.${short}`;
}

module.exports = {
	forecastSeries,
	composeFrozenSeries,
	futurePoints,
	changedPoints,
	toStoreStateMessage,
	normalizeInstance,
};
