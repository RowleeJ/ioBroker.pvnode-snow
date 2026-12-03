'use strict';

/**
 * Pure time helpers working with IANA time zones via Intl (no extra dependencies).
 */

const { localDate, DEFAULT_TIME_ZONE } = require('./pvnodeClient');
const { addDays, SLOT_MS } = require('./forecastUtils');

const HOUR_MS = 60 * 60 * 1000;

/** Cache of wall-clock formatters per time zone. */
const wallFormatters = new Map();

/**
 * Returns the local wall-clock time of an instant, expressed as if it were UTC (ms).
 *
 * @param {number} t instant in ms
 * @param {string} timeZone IANA time zone
 * @returns {number} wall-clock time as UTC ms
 */
function wallTime(t, timeZone) {
	let formatter = wallFormatters.get(timeZone);
	if (!formatter) {
		formatter = new Intl.DateTimeFormat('en-US', {
			timeZone,
			hourCycle: 'h23',
			year: 'numeric',
			month: '2-digit',
			day: '2-digit',
			hour: '2-digit',
			minute: '2-digit',
			second: '2-digit',
		});
		wallFormatters.set(timeZone, formatter);
	}
	/** @type {Record<string, number>} */
	const p = {};
	for (const part of formatter.formatToParts(new Date(t))) {
		if (part.type !== 'literal') {
			p[part.type] = Number(part.value);
		}
	}
	return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) + (t % 1000);
}

/**
 * Offset of the time zone at an instant in ms (e.g. +1 h for CET).
 *
 * @param {number} t instant in ms
 * @param {string} timeZone IANA time zone
 * @returns {number} offset in ms
 */
function zoneOffset(t, timeZone) {
	return wallTime(t, timeZone) - t;
}

/**
 * Converts a local date and time to a UTC instant.
 * Non-existent times (spring-forward gap) are moved forward by the gap length,
 * ambiguous times (fall-back) resolve to the first occurrence.
 *
 * @param {string} date local date 'YYYY-MM-DD'
 * @param {number} hh hour 0-23
 * @param {number} mm minute 0-59
 * @param {string} [timeZone] IANA time zone
 * @returns {number} instant in ms
 */
function zonedTimeToUtc(date, hh, mm, timeZone = DEFAULT_TIME_ZONE) {
	const [y, m, d] = date.split('-').map(Number);
	const wall = Date.UTC(y, m - 1, d, hh, mm);
	// Offsets before and after a possible transition around this wall time
	const offBefore = zoneOffset(wall - 12 * HOUR_MS, timeZone);
	const offAfter = zoneOffset(wall + 12 * HOUR_MS, timeZone);
	const candidates = [wall - offBefore, wall - offAfter].filter(t => wallTime(t, timeZone) === wall);
	if (candidates.length > 0) {
		return Math.min(...candidates);
	}
	// Gap: interpret with the offset before the transition, which lands after the gap
	return wall - offBefore;
}

/**
 * Parses 'HH:MM'.
 *
 * @param {unknown} str input
 * @returns {{ hh: number, mm: number } | null} parsed time or null if invalid
 */
function parseHhMm(str) {
	const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(str ?? '').trim());
	return match ? { hh: Number(match[1]), mm: Number(match[2]) } : null;
}

/**
 * Returns the next occurrence of a local time strictly after `now`.
 *
 * @param {number|Date} now current time
 * @param {{ hh: number, mm: number }} time local time
 * @param {string} [timeZone] IANA time zone
 * @returns {number} instant in ms
 */
function nextLocalTime(now, time, timeZone = DEFAULT_TIME_ZONE) {
	const t = new Date(now).getTime();
	const today = localDate(t, timeZone);
	const candidate = zonedTimeToUtc(today, time.hh, time.mm, timeZone);
	return candidate > t ? candidate : zonedTimeToUtc(addDays(today, 1), time.hh, time.mm, timeZone);
}

/**
 * Start of the 15-minute slot containing `now` (time zone offsets are whole hours here).
 *
 * @param {number|Date} now current time
 * @returns {number} slot start in ms
 */
function slotStart(now) {
	const t = new Date(now).getTime();
	return Math.floor(t / SLOT_MS) * SLOT_MS;
}

/**
 * Start of the next 15-minute slot.
 *
 * @param {number|Date} now current time
 * @returns {number} next slot start in ms
 */
function nextQuarterHour(now) {
	return slotStart(now) + SLOT_MS;
}

/**
 * Formats an instant as local 'YYYY-MM-DD HH:MM'.
 *
 * @param {number|Date} now instant
 * @param {string} [timeZone] IANA time zone
 * @returns {string} formatted local time
 */
function formatLocal(now, timeZone = DEFAULT_TIME_ZONE) {
	return new Date(wallTime(new Date(now).getTime(), timeZone)).toISOString().slice(0, 16).replace('T', ' ');
}

/**
 * Minutes since local midnight of a time of day.
 *
 * @param {{ hh: number, mm: number }} time local time
 * @returns {number} minutes 0-1439
 */
function minutesOfDay(time) {
	return time.hh * 60 + time.mm;
}

/**
 * True if `a` is earlier in the day than `b`.
 *
 * @param {{ hh: number, mm: number }} a local time
 * @param {{ hh: number, mm: number }} b local time
 * @returns {boolean} a < b
 */
function isEarlier(a, b) {
	return minutesOfDay(a) < minutesOfDay(b);
}

/**
 * True if the local time of day of `now` lies in [from, until). The window may span midnight
 * (e.g. 21:00-06:00). An empty window (from == until) contains nothing.
 *
 * @param {number|Date} now instant
 * @param {{ hh: number, mm: number }} from window start (local)
 * @param {{ hh: number, mm: number }} until window end (local, exclusive)
 * @param {string} [timeZone] IANA time zone
 * @returns {boolean} whether now is inside the window
 */
function isInLocalWindow(now, from, until, timeZone = DEFAULT_TIME_ZONE) {
	const wall = new Date(wallTime(new Date(now).getTime(), timeZone));
	const m = wall.getUTCHours() * 60 + wall.getUTCMinutes();
	const f = minutesOfDay(from);
	const u = minutesOfDay(until);
	if (f === u) {
		return false;
	}
	return f < u ? m >= f && m < u : m >= f || m < u;
}

/**
 * Moves a target time out of a local time window: targets inside the window are moved to the
 * window end, all others are returned unchanged.
 *
 * @param {number} target instant in ms
 * @param {{ hh: number, mm: number }} from window start (local)
 * @param {{ hh: number, mm: number }} until window end (local)
 * @param {string} [timeZone] IANA time zone
 * @returns {number} instant in ms
 */
function deferPastWindow(target, from, until, timeZone = DEFAULT_TIME_ZONE) {
	return isInLocalWindow(target, from, until, timeZone) ? nextLocalTime(target, until, timeZone) : target;
}

module.exports = {
	zonedTimeToUtc,
	parseHhMm,
	nextLocalTime,
	slotStart,
	nextQuarterHour,
	formatLocal,
	isEarlier,
	isInLocalWindow,
	deferPastWindow,
};
