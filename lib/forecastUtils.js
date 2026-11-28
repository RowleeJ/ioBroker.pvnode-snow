'use strict';

/**
 * Pure helper functions for day selection, slot lookup and poll scheduling.
 * No ioBroker dependency, all time inputs are passed in explicitly to keep them testable.
 */

const { localDate, DEFAULT_TIME_ZONE } = require('./pvnodeClient');

const SLOT_MS = 15 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
/** Buffer after next_poll_at so the new forecast slot is surely computed. */
const POLL_BUFFER_MS = 30 * 1000;
/** Upper bound for a single poll delay. */
const MAX_POLL_DELAY_MS = 6 * 60 * MINUTE_MS;
/** Re-check interval when the quota is exhausted but no reset time is known. */
const QUOTA_RECHECK_MS = 60 * MINUTE_MS;

/**
 * Adds days to a calendar date string.
 *
 * @param {string} date 'YYYY-MM-DD'
 * @param {number} days number of days to add
 * @returns {string} 'YYYY-MM-DD'
 */
function addDays(date, days) {
	const [y, m, d] = date.split('-').map(Number);
	return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/**
 * Returns the local dates of today and tomorrow.
 *
 * @param {number|Date} now current time
 * @param {string} [timeZone] IANA time zone
 * @returns {{ today: string, tomorrow: string }} local dates
 */
function todayTomorrow(now, timeZone = DEFAULT_TIME_ZONE) {
	const today = localDate(now, timeZone);
	return { today, tomorrow: addDays(today, 1) };
}

/**
 * Converts the internal series to the JSON state format with millisecond timestamps.
 *
 * @param {{ ts: string, w: number }[]|undefined} series internal series
 * @returns {{ ts: number, w: number }[]} series for the JSON states
 */
function toJsonSeries(series) {
	return (series || []).map(p => ({ ts: Date.parse(p.ts), w: p.w }));
}

/**
 * Returns the forecast power of the slot containing `now`.
 * Works with both internal (ISO) and JSON (ms) series.
 *
 * @param {{ ts: string|number, w: number }[]|undefined} series series
 * @param {number|Date} now current time
 * @returns {number|null} power in W or null if no slot matches
 */
function currentSlotValue(series, now) {
	const t = new Date(now).getTime();
	for (const p of series || []) {
		const start = typeof p.ts === 'number' ? p.ts : Date.parse(p.ts);
		if (start <= t && t < start + SLOT_MS) {
			return p.w;
		}
	}
	return null;
}

/**
 * Computes the delay until the next live poll.
 *
 * @param {object} options options
 * @param {string|null|undefined} options.nextPollAt next_poll_at from the API
 * @param {number|Date} options.now current time
 * @param {number} options.minPollMinutes lower limit in minutes
 * @returns {number} delay in ms
 */
function computeNextPollDelay({ nextPollAt, now, minPollMinutes }) {
	const minMs = Math.max(1, Number(minPollMinutes) || 15) * MINUTE_MS;
	const target = nextPollAt ? Date.parse(nextPollAt) : NaN;
	let delay = Number.isNaN(target) ? minMs : target + POLL_BUFFER_MS - new Date(now).getTime();
	delay = Math.max(minMs, delay);
	return Math.min(MAX_POLL_DELAY_MS, delay);
}

/**
 * Determines whether live polls are blocked because the remaining quota is too low.
 *
 * @param {{ remaining: number|string|null, reset: string|null }|null|undefined} quota parsed quota
 * @param {number} minRemaining configured minimum of remaining requests
 * @param {number|Date} now current time
 * @returns {number|null} time (ms) until which polls are blocked, or null if not blocked
 */
function quotaBlockedUntil(quota, minRemaining, now) {
	if (!quota || typeof quota.remaining !== 'number' || quota.remaining >= Number(minRemaining)) {
		return null;
	}
	return resetTime(quota, now);
}

/**
 * Returns the quota reset time, or now + re-check interval if it is unknown or already passed.
 *
 * @param {{ reset: string|null }|null|undefined} quota parsed quota
 * @param {number|Date} now current time
 * @returns {number} time in ms
 */
function resetTime(quota, now) {
	const t = new Date(now).getTime();
	const reset = quota && quota.reset ? Date.parse(quota.reset) : NaN;
	return !Number.isNaN(reset) && reset > t ? reset : t + QUOTA_RECHECK_MS;
}

module.exports = {
	SLOT_MS,
	MAX_POLL_DELAY_MS,
	addDays,
	todayTomorrow,
	toJsonSeries,
	currentSlotValue,
	computeNextPollDelay,
	quotaBlockedUntil,
	resetTime,
};
