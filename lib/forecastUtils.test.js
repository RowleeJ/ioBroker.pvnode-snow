'use strict';

const { expect } = require('chai');
const {
	MAX_POLL_DELAY_MS,
	addDays,
	todayTomorrow,
	toJsonSeries,
	currentSlotValue,
	computeNextPollDelay,
	quotaBlockedUntil,
	resetTime,
} = require('./forecastUtils');

const MIN = 60 * 1000;

describe('forecastUtils', () => {
	describe('addDays', () => {
		it('handles month and year boundaries', () => {
			expect(addDays('2026-11-30', 1)).to.equal('2026-12-01');
			expect(addDays('2026-12-31', 1)).to.equal('2027-01-01');
			expect(addDays('2028-02-28', 1)).to.equal('2028-02-29');
		});
	});

	describe('todayTomorrow', () => {
		it('uses the local date (winter time)', () => {
			// 23:30 local = 22:30Z
			expect(todayTomorrow(Date.parse('2026-11-28T22:30:00Z'))).to.deep.equal({
				today: '2026-11-28',
				tomorrow: '2026-11-29',
			});
			// 00:30 local = 23:30Z of the previous UTC day
			expect(todayTomorrow(Date.parse('2026-11-28T23:30:00Z'))).to.deep.equal({
				today: '2026-11-29',
				tomorrow: '2026-11-30',
			});
		});

		it('uses the local date (summer time)', () => {
			// 00:30 local = 22:30Z
			expect(todayTomorrow(Date.parse('2026-07-01T22:30:00Z')).today).to.equal('2026-07-02');
		});

		it('works on DST change days', () => {
			// 25.10.2026 23:30 local (CET) = 22:30Z
			expect(todayTomorrow(Date.parse('2026-10-25T22:30:00Z'))).to.deep.equal({
				today: '2026-10-25',
				tomorrow: '2026-10-26',
			});
			// 29.03.2026 23:30 local (CEST) = 21:30Z
			expect(todayTomorrow(Date.parse('2026-03-29T21:30:00Z'))).to.deep.equal({
				today: '2026-03-29',
				tomorrow: '2026-03-30',
			});
			// 29.03.2026 00:30 local (still CET) = 28.03. 23:30Z
			expect(todayTomorrow(Date.parse('2026-03-28T23:30:00Z')).today).to.equal('2026-03-29');
		});
	});

	describe('toJsonSeries', () => {
		it('converts ISO timestamps to milliseconds', () => {
			expect(toJsonSeries([{ ts: '2026-11-28T07:00:00.000Z', w: 103.49 }])).to.deep.equal([
				{ ts: 1795849200000, w: 103.49 },
			]);
			expect(toJsonSeries(undefined)).to.deep.equal([]);
		});
	});

	describe('currentSlotValue', () => {
		const series = [
			{ ts: '2026-11-28T10:00:00.000Z', w: 10 },
			{ ts: '2026-11-28T10:15:00.000Z', w: 20 },
		];

		it('finds the slot at the boundaries', () => {
			expect(currentSlotValue(series, Date.parse('2026-11-28T10:00:00Z'))).to.equal(10);
			expect(currentSlotValue(series, Date.parse('2026-11-28T10:14:59.999Z'))).to.equal(10);
			expect(currentSlotValue(series, Date.parse('2026-11-28T10:15:00Z'))).to.equal(20);
			expect(currentSlotValue(series, Date.parse('2026-11-28T10:29:59Z'))).to.equal(20);
		});

		it('returns null outside the series', () => {
			expect(currentSlotValue(series, Date.parse('2026-11-28T10:30:00Z'))).to.equal(null);
			expect(currentSlotValue(series, Date.parse('2026-11-28T09:59:59Z'))).to.equal(null);
			expect(currentSlotValue([], Date.now())).to.equal(null);
		});

		it('accepts millisecond series', () => {
			expect(currentSlotValue(toJsonSeries(series), Date.parse('2026-11-28T10:20:00Z'))).to.equal(20);
		});
	});

	describe('computeNextPollDelay', () => {
		const now = Date.parse('2026-11-28T13:55:42Z');

		it('waits until next_poll_at plus buffer, but at least minPollMinutes', () => {
			// next_poll_at in 4:18 min -> min 15 min wins
			expect(computeNextPollDelay({ nextPollAt: '2026-11-28T14:00:00Z', now, minPollMinutes: 15 })).to.equal(
				15 * MIN,
			);
			// next_poll_at in ~64 min -> next_poll_at + 30 s
			expect(computeNextPollDelay({ nextPollAt: '2026-11-28T15:00:00Z', now, minPollMinutes: 15 })).to.equal(
				Date.parse('2026-11-28T15:00:30Z') - now,
			);
		});

		it('uses minPollMinutes when next_poll_at is in the past or missing', () => {
			expect(computeNextPollDelay({ nextPollAt: '2026-11-28T10:00:00Z', now, minPollMinutes: 20 })).to.equal(
				20 * MIN,
			);
			expect(computeNextPollDelay({ nextPollAt: null, now, minPollMinutes: 15 })).to.equal(15 * MIN);
			expect(computeNextPollDelay({ nextPollAt: 'garbage', now, minPollMinutes: 15 })).to.equal(15 * MIN);
		});

		it('caps the delay', () => {
			expect(computeNextPollDelay({ nextPollAt: '2026-12-05T00:00:00Z', now, minPollMinutes: 15 })).to.equal(
				MAX_POLL_DELAY_MS,
			);
		});
	});

	describe('quotaBlockedUntil / resetTime', () => {
		const now = Date.parse('2026-11-28T14:00:00Z');
		const reset = '2026-12-01T00:00:00.000Z';

		it('does not block with enough quota, unmetered or missing values', () => {
			expect(quotaBlockedUntil({ remaining: 2636, reset }, 50, now)).to.equal(null);
			expect(quotaBlockedUntil({ remaining: 50, reset }, 50, now)).to.equal(null);
			expect(quotaBlockedUntil({ remaining: 'unmetered', reset }, 50, now)).to.equal(null);
			expect(quotaBlockedUntil({ remaining: null, reset: null }, 50, now)).to.equal(null);
			expect(quotaBlockedUntil(undefined, 50, now)).to.equal(null);
		});

		it('blocks until reset when below the minimum', () => {
			expect(quotaBlockedUntil({ remaining: 49, reset }, 50, now)).to.equal(Date.parse(reset));
		});

		it('re-checks after one hour without a usable reset time', () => {
			expect(quotaBlockedUntil({ remaining: 0, reset: null }, 50, now)).to.equal(now + 60 * MIN);
			expect(resetTime({ reset: '2026-11-01T00:00:00Z' }, now)).to.equal(now + 60 * MIN);
		});
	});
});
