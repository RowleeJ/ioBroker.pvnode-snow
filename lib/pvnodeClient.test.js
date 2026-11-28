'use strict';

const { expect } = require('chai');
const fixture = require('../test/fixtures/forecast.json');
const {
	PvnodeApiError,
	buildForecastUrl,
	parseQuotaHeaders,
	localDate,
	transformForecast,
	fetchForecast,
} = require('./pvnodeClient');

// Dummy key for tests only - never use a real key here
const TEST_KEY = 'test-key-123';
const SITE_ID = 'site_test';

/**
 * Builds a synthetic response with a 15-minute series between two UTC instants (end exclusive).
 *
 * @param {string} fromIso start
 * @param {string} toIso end (exclusive)
 * @returns {object} fake API response
 */
function syntheticResponse(fromIso, toIso) {
	const values = [];
	for (let t = Date.parse(fromIso); t < Date.parse(toIso); t += 15 * 60 * 1000) {
		values.push({ timestamp: new Date(t).toISOString().replace('.000Z', 'Z'), pv_power: 100 });
	}
	return { computed_at: fromIso, next_poll_at: toIso, daily: [], values };
}

/**
 * Creates a fake fetch function that records calls and returns a prepared response.
 *
 * @param {object} options options
 * @param {number} [options.status] HTTP status
 * @param {any} [options.body] body (object = JSON, string = raw text)
 * @param {Record<string, string>} [options.headers] response headers
 * @returns {Function & { calls: any[] }} fake fetch
 */
function fakeFetch({ status = 200, body = fixture, headers = {} } = {}) {
	const calls = [];
	const fn = async (url, init) => {
		calls.push({ url, init });
		const text = typeof body === 'string' ? body : JSON.stringify(body);
		return new Response(text, { status, headers });
	};
	fn.calls = calls;
	return fn;
}

const QUOTA_HEADERS = {
	'RequestLimit-Limit': '1000',
	'RequestLimit-Used': '12',
	'RequestLimit-Remaining': '988',
	'RequestLimit-Reset': '2026-12-01T00:00:00Z',
};

describe('pvnodeClient', () => {
	describe('buildForecastUrl', () => {
		it('builds the URL with include=default and timezone=utc', () => {
			const url = new URL(buildForecastUrl({ siteId: SITE_ID, forecastDays: 2 }));
			expect(url.origin + url.pathname).to.equal('https://api.pvnode.com/v2/forecast/site_test');
			expect(url.searchParams.get('forecast_days')).to.equal('2');
			expect(url.searchParams.getAll('include')).to.deep.equal(['default']);
			expect(url.searchParams.get('timezone')).to.equal('utc');
		});

		it('clamps forecast_days to 1..7', () => {
			expect(new URL(buildForecastUrl({ siteId: SITE_ID, forecastDays: 0 })).searchParams.get('forecast_days')).to.equal('1');
			expect(new URL(buildForecastUrl({ siteId: SITE_ID, forecastDays: 99 })).searchParams.get('forecast_days')).to.equal('7');
		});

		it('requires a site id', () => {
			expect(() => buildForecastUrl({ siteId: '' })).to.throw(TypeError);
		});
	});

	describe('parseQuotaHeaders', () => {
		it('parses numeric headers', () => {
			expect(parseQuotaHeaders(new Headers(QUOTA_HEADERS))).to.deep.equal({
				limit: 1000,
				used: 12,
				remaining: 988,
				reset: '2026-12-01T00:00:00.000Z',
			});
		});

		it('keeps "unmetered" as string', () => {
			const quota = parseQuotaHeaders(
				new Headers({ 'RequestLimit-Limit': 'unmetered', 'RequestLimit-Remaining': 'unmetered' }),
			);
			expect(quota.limit).to.equal('unmetered');
			expect(quota.remaining).to.equal('unmetered');
		});

		it('returns null for missing headers', () => {
			expect(parseQuotaHeaders(new Headers())).to.deep.equal({ limit: null, used: null, remaining: null, reset: null });
			expect(parseQuotaHeaders(undefined).remaining).to.equal(null);
		});

		it('converts a unix-seconds reset value', () => {
			expect(parseQuotaHeaders(new Headers({ 'RequestLimit-Reset': '1796083200' })).reset).to.equal(
				'2026-12-01T00:00:00.000Z',
			);
		});
	});

	describe('localDate', () => {
		it('converts UTC to the local date in Europe/Zurich', () => {
			expect(localDate('2026-11-27T22:59:59Z')).to.equal('2026-11-27');
			expect(localDate('2026-11-27T23:00:00Z')).to.equal('2026-11-28');
			// summer time: UTC+2
			expect(localDate('2026-07-01T21:59:00Z')).to.equal('2026-07-01');
			expect(localDate('2026-07-01T22:00:00Z')).to.equal('2026-07-02');
		});
	});

	describe('transformForecast (fixture)', () => {
		const forecast = transformForecast(fixture);

		it('copies computedAt and nextPollAt', () => {
			expect(forecast.computedAt).to.equal('2026-11-28T13:55:42Z');
			expect(forecast.nextPollAt).to.equal('2026-11-28T14:00:00Z');
		});

		it('groups the series by local day', () => {
			expect(Object.keys(forecast.days)).to.deep.equal(['2026-11-28', '2026-11-29', '2026-11-30']);
			for (const day of Object.values(forecast.days)) {
				expect(day.series).to.have.lengthOf(96);
			}
			const today = forecast.days['2026-11-28'].series;
			expect(today[0]).to.deep.equal({ ts: '2026-11-27T23:00:00.000Z', w: 0 });
			expect(today[95].ts).to.equal('2026-11-28T22:45:00.000Z');
		});

		it('takes kWh from daily', () => {
			expect(forecast.days['2026-11-28'].kwh).to.equal(3.49);
			expect(forecast.days['2026-11-29'].kwh).to.equal(42.34);
			expect(forecast.days['2026-11-30'].kwh).to.equal(27.88);
		});

		it('daily kWh matches the integrated series', () => {
			for (const day of Object.values(forecast.days)) {
				const kwh = day.series.reduce((s, p) => s + p.w * 0.25, 0) / 1000;
				expect(kwh).to.be.closeTo(day.kwh, 0.01);
			}
		});
	});

	describe('transformForecast (edge cases)', () => {
		it('handles the switch to winter time (25-hour day)', () => {
			// 2026-10-25 local = 2026-10-24T22:00Z .. 2026-10-25T23:00Z
			const forecast = transformForecast(syntheticResponse('2026-10-24T22:00:00Z', '2026-10-26T23:00:00Z'));
			expect(forecast.days['2026-10-25'].series).to.have.lengthOf(100);
			expect(forecast.days['2026-10-26'].series).to.have.lengthOf(96);
			expect(forecast.days['2026-10-25'].series[0].ts).to.equal('2026-10-24T22:00:00.000Z');
		});

		it('handles the switch to summer time (23-hour day)', () => {
			// 2026-03-29 local = 2026-03-28T23:00Z .. 2026-03-29T22:00Z
			const forecast = transformForecast(syntheticResponse('2026-03-28T23:00:00Z', '2026-03-30T22:00:00Z'));
			expect(forecast.days['2026-03-29'].series).to.have.lengthOf(92);
			expect(forecast.days['2026-03-30'].series).to.have.lengthOf(96);
		});

		it('integrates the series when daily is missing', () => {
			// 96 slots * 100 W * 0.25 h = 2400 Wh
			const forecast = transformForecast(syntheticResponse('2026-11-27T23:00:00Z', '2026-11-28T23:00:00Z'));
			expect(forecast.days['2026-11-28'].kwh).to.equal(2.4);
		});

		it('skips invalid entries and sorts the series', () => {
			const forecast = transformForecast({
				daily: [{ date: '2026-11-28', pv_energy_kwh: 1 }],
				values: [
					{ timestamp: '2026-11-28T10:15:00Z', pv_power: 20 },
					{ timestamp: '2026-11-28T10:00:00Z', pv_power: 10 },
					{ timestamp: '2026-11-28T10:30:00Z', pv_power: null },
					{ timestamp: 'garbage', pv_power: 5 },
					null,
				],
			});
			expect(forecast.days['2026-11-28'].series).to.deep.equal([
				{ ts: '2026-11-28T10:00:00.000Z', w: 10 },
				{ ts: '2026-11-28T10:15:00.000Z', w: 20 },
			]);
			expect(forecast.computedAt).to.equal(null);
		});

		it('throws invalid_response without a values array', () => {
			expect(() => transformForecast({ daily: [] }))
				.to.throw(PvnodeApiError)
				.with.property('code', 'invalid_response');
		});
	});

	describe('fetchForecast', () => {
		it('sends the bearer token and returns forecast and quota', async () => {
			const fetchFn = fakeFetch({ headers: QUOTA_HEADERS });
			const result = await fetchForecast({ apiKey: TEST_KEY, siteId: SITE_ID, forecastDays: 2, fetchFn });

			expect(fetchFn.calls).to.have.lengthOf(1);
			const { url, init } = fetchFn.calls[0];
			expect(init.headers.Authorization).to.equal(`Bearer ${TEST_KEY}`);
			expect(url).to.not.include(TEST_KEY);
			expect(url).to.include('/forecast/site_test?');

			expect(result.status).to.equal(200);
			expect(result.quota.remaining).to.equal(988);
			expect(result.forecast.days['2026-11-29'].kwh).to.equal(42.34);
		});

		for (const [status, code] of [
			[403, 'forbidden'],
			[404, 'not_found'],
			[429, 'rate_limited'],
			[500, 'http_error'],
		]) {
			it(`maps HTTP ${status} to "${code}" and keeps the quota`, async () => {
				const fetchFn = fakeFetch({
					status,
					body: `{"error":"nope","echo":"${TEST_KEY}"}`,
					headers: { ...QUOTA_HEADERS, 'RequestLimit-Remaining': '0' },
				});
				const err = await fetchForecast({ apiKey: TEST_KEY, siteId: SITE_ID, fetchFn }).catch(e => e);
				expect(err).to.be.instanceOf(PvnodeApiError);
				expect(err.code).to.equal(code);
				expect(err.status).to.equal(status);
				expect(err.quota.remaining).to.equal(0);
				expect(err.message).to.include(`HTTP ${status}`);
				expect(err.message).to.not.include(TEST_KEY);
			});
		}

		it('reports network errors without leaking the key', async () => {
			const fetchFn = async () => {
				throw new Error(`connect failed for ${TEST_KEY}`);
			};
			const err = await fetchForecast({ apiKey: TEST_KEY, siteId: SITE_ID, fetchFn }).catch(e => e);
			expect(err).to.be.instanceOf(PvnodeApiError);
			expect(err.code).to.equal('network');
			expect(err.status).to.equal(null);
			expect(err.message).to.not.include(TEST_KEY);
		});

		it('reports timeouts', async () => {
			const fetchFn = async () => {
				throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
			};
			const err = await fetchForecast({ apiKey: TEST_KEY, siteId: SITE_ID, fetchFn, timeoutMs: 1234 }).catch(
				e => e,
			);
			expect(err.code).to.equal('network');
			expect(err.message).to.include('timeout after 1234 ms');
		});

		it('reports invalid JSON', async () => {
			const fetchFn = fakeFetch({ body: 'not json', headers: QUOTA_HEADERS });
			const err = await fetchForecast({ apiKey: TEST_KEY, siteId: SITE_ID, fetchFn }).catch(e => e);
			expect(err.code).to.equal('invalid_response');
			expect(err.quota.remaining).to.equal(988);
		});

		it('reports a response without values', async () => {
			const fetchFn = fakeFetch({ body: { daily: [] } });
			const err = await fetchForecast({ apiKey: TEST_KEY, siteId: SITE_ID, fetchFn }).catch(e => e);
			expect(err.code).to.equal('invalid_response');
			expect(err.status).to.equal(200);
		});

		it('refuses to call the API without a key', async () => {
			const fetchFn = fakeFetch();
			const err = await fetchForecast({ apiKey: '', siteId: SITE_ID, fetchFn }).catch(e => e);
			expect(err).to.be.instanceOf(PvnodeApiError);
			expect(fetchFn.calls).to.have.lengthOf(0);
		});
	});
});
