'use strict';

/**
 * Minimal client for the pvnode forecast API v2.
 *
 * Pure module without any ioBroker dependency so it can be unit tested in isolation.
 * The API key is only ever placed in the Authorization header and never in URLs,
 * error messages or return values.
 */

const DEFAULT_BASE_URL = 'https://api.pvnode.com/v2';
const DEFAULT_TIME_ZONE = 'Europe/Zurich';
const DEFAULT_TIMEOUT_MS = 30000;
const MAX_FORECAST_DAYS = 7;
/** Length of one forecast slot in hours (15-minute grid). */
const SLOT_HOURS = 0.25;
/** Maximum number of characters of an error response body included in error messages. */
const MAX_BODY_SNIPPET = 200;

/**
 * Error thrown by fetchForecast.
 *
 * code is one of: 'forbidden' (403), 'not_found' (404), 'rate_limited' (429),
 * 'http_error' (other non-2xx), 'network' (request failed / timeout), 'invalid_response'.
 */
class PvnodeApiError extends Error {
	/**
	 * @param {string} message human readable message (never contains the API key)
	 * @param {object} details error details
	 * @param {string} details.code machine readable error code
	 * @param {number|null} [details.status] HTTP status, if a response was received
	 * @param {Quota|null} [details.quota] quota headers, if a response was received
	 * @param {unknown} [details.cause] underlying error
	 */
	constructor(message, { code, status = null, quota = null, cause }) {
		super(message, cause !== undefined ? { cause } : undefined);
		this.name = 'PvnodeApiError';
		this.code = code;
		this.status = status;
		this.quota = quota;
	}
}

/**
 * @typedef {object} Quota
 * @property {number|string|null} limit number, 'unmetered' or null if missing
 * @property {number|string|null} used number or null if missing
 * @property {number|string|null} remaining number, 'unmetered' or null if missing
 * @property {string|null} reset ISO timestamp if parseable, otherwise the raw header value, or null
 */

/**
 * @typedef {object} SeriesPoint
 * @property {string} ts slot start as ISO UTC timestamp
 * @property {number} w forecast power in W
 */

/**
 * @typedef {object} DayForecast
 * @property {number|null} kwh daily energy in kWh
 * @property {SeriesPoint[]} series 15-minute series, sorted by time
 */

/**
 * @typedef {object} Forecast
 * @property {string|null} computedAt computed_at of the response
 * @property {string|null} nextPollAt recommended next poll time (next_poll_at)
 * @property {Record<string, DayForecast>} days keyed by local date 'YYYY-MM-DD'
 */

/**
 * Builds the forecast URL. The API key is deliberately not part of the URL.
 *
 * @param {object} options options
 * @param {string} options.siteId pvnode site id
 * @param {number} [options.forecastDays] forecast horizon in days, clamped to 1..7
 * @param {string} [options.baseUrl] API base URL
 * @returns {string} the full request URL
 */
function buildForecastUrl({ siteId, forecastDays = 2, baseUrl = DEFAULT_BASE_URL }) {
	if (!siteId || typeof siteId !== 'string') {
		throw new TypeError('siteId is required');
	}
	let days = Math.round(Number(forecastDays));
	if (!Number.isFinite(days)) {
		days = 2;
	}
	days = Math.min(MAX_FORECAST_DAYS, Math.max(1, days));

	const params = new URLSearchParams();
	params.set('forecast_days', String(days));
	params.append('include', 'default');
	params.set('timezone', 'utc');
	return `${baseUrl.replace(/\/+$/, '')}/forecast/${encodeURIComponent(siteId)}?${params.toString()}`;
}

/**
 * Parses a numeric quota header defensively.
 *
 * @param {string|null|undefined} value raw header value
 * @returns {number|string|null} number, the raw string (e.g. 'unmetered') or null
 */
function parseQuotaValue(value) {
	if (value === null || value === undefined) {
		return null;
	}
	const trimmed = String(value).trim();
	if (trimmed === '') {
		return null;
	}
	if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
		return Number(trimmed);
	}
	return trimmed;
}

/**
 * Parses the reset header. Accepts ISO timestamps, unix seconds or anything else (returned raw).
 *
 * @param {string|null|undefined} value raw header value
 * @returns {string|null} ISO timestamp, raw value or null
 */
function parseResetValue(value) {
	if (value === null || value === undefined || String(value).trim() === '') {
		return null;
	}
	const trimmed = String(value).trim();
	if (/^\d+$/.test(trimmed)) {
		// Unix timestamp in seconds
		return new Date(Number(trimmed) * 1000).toISOString();
	}
	const date = new Date(trimmed);
	return Number.isNaN(date.getTime()) ? trimmed : date.toISOString();
}

/**
 * Reads the RequestLimit-* headers.
 *
 * @param {{ get(name: string): string|null }|null|undefined} headers fetch Headers object (or compatible)
 * @returns {Quota} parsed quota
 */
function parseQuotaHeaders(headers) {
	const get = name => (headers && typeof headers.get === 'function' ? headers.get(name) : null);
	return {
		limit: parseQuotaValue(get('RequestLimit-Limit')),
		used: parseQuotaValue(get('RequestLimit-Used')),
		remaining: parseQuotaValue(get('RequestLimit-Remaining')),
		reset: parseResetValue(get('RequestLimit-Reset')),
	};
}

/** Cache of date formatters per time zone. */
const dateFormatters = new Map();

/**
 * Returns the local calendar date of a timestamp in the given time zone.
 *
 * @param {string|number|Date} ts timestamp
 * @param {string} [timeZone] IANA time zone
 * @returns {string} 'YYYY-MM-DD'
 */
function localDate(ts, timeZone = DEFAULT_TIME_ZONE) {
	let formatter = dateFormatters.get(timeZone);
	if (!formatter) {
		// en-CA formats dates as YYYY-MM-DD
		formatter = new Intl.DateTimeFormat('en-CA', {
			timeZone,
			year: 'numeric',
			month: '2-digit',
			day: '2-digit',
		});
		dateFormatters.set(timeZone, formatter);
	}
	return formatter.format(new Date(ts));
}

/**
 * Converts a raw API response into the internal forecast structure.
 * Series points are grouped by their local date, which matches the dates in `daily`.
 *
 * @param {any} json parsed API response
 * @param {string} [timeZone] IANA time zone used for grouping
 * @returns {Forecast} internal forecast structure
 */
function transformForecast(json, timeZone = DEFAULT_TIME_ZONE) {
	if (!json || typeof json !== 'object' || !Array.isArray(json.values)) {
		throw new PvnodeApiError('Invalid forecast response: "values" array missing', { code: 'invalid_response' });
	}

	/** @type {Record<string, DayForecast>} */
	const days = {};
	const ensureDay = date => {
		if (!days[date]) {
			days[date] = { kwh: null, series: [] };
		}
		return days[date];
	};

	for (const entry of json.values) {
		if (!entry || typeof entry !== 'object') {
			continue;
		}
		const time = new Date(entry.timestamp).getTime();
		const w = entry.pv_power;
		if (Number.isNaN(time) || typeof w !== 'number' || !Number.isFinite(w)) {
			continue;
		}
		ensureDay(localDate(time, timeZone)).series.push({ ts: new Date(time).toISOString(), w });
	}

	if (Array.isArray(json.daily)) {
		for (const day of json.daily) {
			if (!day || typeof day.date !== 'string') {
				continue;
			}
			const kwh = day.pv_energy_kwh;
			if (typeof kwh === 'number' && Number.isFinite(kwh)) {
				ensureDay(day.date).kwh = kwh;
			} else {
				ensureDay(day.date);
			}
		}
	}

	for (const day of Object.values(days)) {
		day.series.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
		if (day.kwh === null && day.series.length > 0) {
			// Fallback: integrate the 15-minute series
			const wh = day.series.reduce((sum, p) => sum + p.w * SLOT_HOURS, 0);
			day.kwh = Math.round(wh) / 1000;
		}
	}

	// Return days sorted by date for predictable iteration order
	/** @type {Record<string, DayForecast>} */
	const sortedDays = {};
	for (const date of Object.keys(days).sort()) {
		sortedDays[date] = days[date];
	}

	return {
		computedAt: typeof json.computed_at === 'string' ? json.computed_at : null,
		nextPollAt: typeof json.next_poll_at === 'string' ? json.next_poll_at : null,
		days: sortedDays,
	};
}

/**
 * Maps an HTTP status to an error code.
 *
 * @param {number} status HTTP status
 * @returns {string} error code
 */
function codeForStatus(status) {
	switch (status) {
		case 403:
			return 'forbidden';
		case 404:
			return 'not_found';
		case 429:
			return 'rate_limited';
		default:
			return 'http_error';
	}
}

/**
 * Fetches and transforms the forecast.
 *
 * @param {object} options options
 * @param {string} options.apiKey pvnode API key
 * @param {string} options.siteId pvnode site id
 * @param {number} [options.forecastDays] forecast horizon in days
 * @param {string} [options.timeZone] IANA time zone used for grouping the series
 * @param {string} [options.baseUrl] API base URL
 * @param {typeof fetch} [options.fetchFn] fetch implementation (injectable for tests)
 * @param {number} [options.timeoutMs] request timeout
 * @returns {Promise<{ forecast: Forecast, quota: Quota, status: number }>} transformed forecast and quota
 */
async function fetchForecast({
	apiKey,
	siteId,
	forecastDays = 2,
	timeZone = DEFAULT_TIME_ZONE,
	baseUrl = DEFAULT_BASE_URL,
	fetchFn = globalThis.fetch,
	timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
	if (!apiKey) {
		throw new PvnodeApiError('No API key configured', { code: 'forbidden' });
	}
	const url = buildForecastUrl({ siteId, forecastDays, baseUrl });

	let response;
	try {
		response = await fetchFn(url, {
			method: 'GET',
			headers: {
				Authorization: `Bearer ${apiKey}`,
				Accept: 'application/json',
			},
			signal: AbortSignal.timeout(timeoutMs),
		});
	} catch (err) {
		const reason = err && err.name === 'TimeoutError' ? `timeout after ${timeoutMs} ms` : errorText(err, apiKey);
		throw new PvnodeApiError(`Request to pvnode failed: ${reason}`, { code: 'network', cause: err });
	}

	const quota = parseQuotaHeaders(response.headers);

	if (!response.ok) {
		let body = '';
		try {
			body = (await response.text()).slice(0, MAX_BODY_SNIPPET);
		} catch {
			// ignore body read errors
		}
		const snippet = redact(body, apiKey).trim();
		throw new PvnodeApiError(`pvnode responded with HTTP ${response.status}${snippet ? `: ${snippet}` : ''}`, {
			code: codeForStatus(response.status),
			status: response.status,
			quota,
		});
	}

	let json;
	try {
		json = await response.json();
	} catch (err) {
		throw new PvnodeApiError('Invalid forecast response: body is not valid JSON', {
			code: 'invalid_response',
			status: response.status,
			quota,
			cause: err,
		});
	}

	let forecast;
	try {
		forecast = transformForecast(json, timeZone);
	} catch (err) {
		if (err instanceof PvnodeApiError) {
			err.status = response.status;
			err.quota = quota;
		}
		throw err;
	}

	return { forecast, quota, status: response.status };
}

/**
 * Removes the API key from a text, just in case it is echoed somewhere.
 *
 * @param {string} text text to redact
 * @param {string} apiKey secret to remove
 * @returns {string} redacted text
 */
function redact(text, apiKey) {
	if (!text || !apiKey) {
		return text || '';
	}
	return String(text).split(apiKey).join('***');
}

/**
 * Turns an unknown error into a redacted message.
 *
 * @param {unknown} err error
 * @param {string} apiKey secret to remove
 * @returns {string} message
 */
function errorText(err, apiKey) {
	const message = err instanceof Error ? err.message : String(err);
	return redact(message, apiKey);
}

module.exports = {
	DEFAULT_BASE_URL,
	DEFAULT_TIME_ZONE,
	PvnodeApiError,
	buildForecastUrl,
	parseQuotaHeaders,
	localDate,
	transformForecast,
	fetchForecast,
};
