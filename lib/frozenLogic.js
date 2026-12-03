'use strict';

/**
 * Pure logic for the frozen (snapshot) forecast.
 *
 * A "day" is { date: 'YYYY-MM-DD', kwh: number|null, series: [{ ts: ms, w }] }.
 * The frozen state is { snapshotAt, todaySnapshotAt, today: Day|null, tomorrow: Day|null }.
 * The date of a day is derived from its series, so no extra date states are needed.
 */

const { localDate, DEFAULT_TIME_ZONE } = require('./pvnodeClient');
const { todayTomorrow, toJsonSeries } = require('./forecastUtils');
const { zonedTimeToUtc } = require('./timeUtils');

/**
 * @typedef {object} Day
 * @property {string} date local date 'YYYY-MM-DD'
 * @property {number|null} kwh daily energy in kWh
 * @property {{ ts: number, w: number }[]} series 15-minute series with ms timestamps
 */

/**
 * @typedef {object} FrozenState
 * @property {string} snapshotAt ISO time of the last evening snapshot (frozen tomorrow, '' if none)
 * @property {string} [todaySnapshotAt] ISO time at which frozen.today was frozen ('' if unknown)
 * @property {Day|null} today frozen forecast for today
 * @property {Day|null} tomorrow frozen forecast for tomorrow
 */

/**
 * Local date of the first point of a series.
 *
 * @param {{ ts: number|string }[]|undefined|null} series series
 * @param {string} [timeZone] IANA time zone
 * @returns {string|null} local date or null for an empty series
 */
function seriesDate(series, timeZone = DEFAULT_TIME_ZONE) {
	if (!Array.isArray(series) || series.length === 0) {
		return null;
	}
	const ts = series[0].ts;
	const t = typeof ts === 'number' ? ts : Date.parse(ts);
	return Number.isNaN(t) ? null : localDate(t, timeZone);
}

/**
 * Extracts one day of a transformed forecast.
 *
 * @param {import('./pvnodeClient').Forecast|null|undefined} forecast forecast
 * @param {string} date local date
 * @returns {Day|null} day or null if not contained
 */
function dayFromForecast(forecast, date) {
	const day = forecast && forecast.days ? forecast.days[date] : undefined;
	if (!day) {
		return null;
	}
	return { date, kwh: day.kwh, series: toJsonSeries(day.series) };
}

/**
 * Rebuilds a day from the stored state values (kWh and JSON series).
 *
 * @param {unknown} kwh stored kWh value
 * @param {unknown} json stored JSON series
 * @param {string} [timeZone] IANA time zone
 * @returns {Day|null} day or null if nothing usable is stored
 */
function dayFromStates(kwh, json, timeZone = DEFAULT_TIME_ZONE) {
	let series;
	try {
		series = typeof json === 'string' ? JSON.parse(json) : null;
	} catch {
		return null;
	}
	if (!Array.isArray(series)) {
		return null;
	}
	series = series.filter(p => p && typeof p.ts === 'number' && typeof p.w === 'number');
	const date = seriesDate(series, timeZone);
	if (!date) {
		return null;
	}
	return { date, kwh: typeof kwh === 'number' ? kwh : null, series };
}

/**
 * Midnight shift: tomorrow becomes today, tomorrow is empty until the next snapshot.
 * todaySnapshotAt takes over the time of the evening snapshot that froze the new today.
 *
 * @param {FrozenState} frozen frozen state
 * @returns {FrozenState} new frozen state
 */
function shiftMidnight(frozen) {
	return {
		...frozen,
		today: frozen.tomorrow,
		todaySnapshotAt: frozen.tomorrow ? frozen.snapshotAt : '',
		tomorrow: null,
	};
}

/**
 * Morning snapshot: replaces frozen.today with a fresh forecast for today.
 * frozen.tomorrow and snapshotAt (evening snapshot) stay untouched.
 *
 * @param {FrozenState} frozen frozen state
 * @param {Day} day fresh forecast for today
 * @param {string} at ISO time of the snapshot
 * @returns {FrozenState} new frozen state
 */
function freezeToday(frozen, day, at) {
	return { ...frozen, today: day, todaySnapshotAt: at };
}

/**
 * Brings the frozen state to the current day (after a restart or at midnight).
 *
 * @param {FrozenState} frozen frozen state
 * @param {number|Date} now current time
 * @param {string} [timeZone] IANA time zone
 * @returns {{ frozen: FrozenState, changed: boolean, notes: string[] }} reconciled state
 */
function reconcileFrozen(frozen, now, timeZone = DEFAULT_TIME_ZONE) {
	const { today, tomorrow } = todayTomorrow(now, timeZone);
	const notes = [];
	let result = { ...frozen };
	let changed = false;

	if (result.tomorrow && result.tomorrow.date === today) {
		result = shiftMidnight(result);
		changed = true;
		notes.push(`Frozen forecast of ${today} moved from tomorrow to today`);
	}
	if (result.today && result.today.date !== today) {
		notes.push(`Discarded outdated frozen forecast for today (${result.today.date})`);
		result.today = null;
		result.todaySnapshotAt = '';
		changed = true;
	}
	if (result.tomorrow && result.tomorrow.date !== tomorrow) {
		notes.push(`Discarded outdated frozen forecast for tomorrow (${result.tomorrow.date})`);
		result.tomorrow = null;
		changed = true;
	}
	return { frozen: result, changed, notes };
}

/**
 * True if today's snapshot time has passed and there is no snapshot for tomorrow.
 *
 * @param {FrozenState} frozen frozen state
 * @param {number|Date} now current time
 * @param {{ hh: number, mm: number }} snapshotTime local snapshot time
 * @param {string} [timeZone] IANA time zone
 * @returns {boolean} whether a snapshot should be caught up
 */
function needsCatchUpSnapshot(frozen, now, snapshotTime, timeZone = DEFAULT_TIME_ZONE) {
	const { today, tomorrow } = todayTomorrow(now, timeZone);
	const snapshotToday = zonedTimeToUtc(today, snapshotTime.hh, snapshotTime.mm, timeZone);
	const hasSnapshot = !!frozen.tomorrow && frozen.tomorrow.date === tomorrow;
	return new Date(now).getTime() >= snapshotToday && !hasSnapshot;
}

module.exports = {
	seriesDate,
	dayFromForecast,
	dayFromStates,
	shiftMidnight,
	freezeToday,
	reconcileFrozen,
	needsCatchUpSnapshot,
};
