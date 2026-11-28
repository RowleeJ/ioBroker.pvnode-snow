'use strict';

const { expect } = require('chai');
const fixture = require('../test/fixtures/forecast.json');
const { transformForecast } = require('./pvnodeClient');
const { dayFromForecast } = require('./frozenLogic');
const {
	forecastSeries,
	composeFrozenSeries,
	futurePoints,
	changedPoints,
	toStoreStateMessage,
	normalizeInstance,
} = require('./influxSeries');

const at = s => Date.parse(s);

describe('influxSeries', () => {
	const forecast = transformForecast(fixture);

	describe('forecastSeries', () => {
		it('returns all days as one sorted series with ms timestamps', () => {
			const s = forecastSeries(forecast);
			expect(s).to.have.lengthOf(288);
			expect(s[0]).to.deep.equal({ ts: at('2026-11-27T23:00:00Z'), w: 0 });
			expect(s[287].ts).to.equal(at('2026-11-30T22:45:00Z'));
			for (let i = 1; i < s.length; i++) {
				expect(s[i].ts).to.be.greaterThan(s[i - 1].ts);
			}
		});

		it('handles a missing forecast', () => {
			expect(forecastSeries(null)).to.deep.equal([]);
		});
	});

	describe('composeFrozenSeries', () => {
		// frozen values = live values * 2, so the source of each point is visible
		const double = day => ({ ...day, series: day.series.map(p => ({ ts: p.ts, w: p.w * 2 })) });
		const today = double(dayFromForecast(forecast, '2026-11-28'));
		const tomorrow = double(dayFromForecast(forecast, '2026-11-29'));
		const live = forecastSeries(forecast);
		const noon = date => at(`${date}T11:00:00Z`);
		const valueAt = (s, ts) => s.find(p => p.ts === ts).w;

		it('uses frozen today/tomorrow and live values from the day after tomorrow', () => {
			const s = composeFrozenSeries({ snapshotAt: 'x', today, tomorrow }, forecast);
			expect(s).to.have.lengthOf(288);
			expect(valueAt(s, noon('2026-11-28'))).to.equal(valueAt(live, noon('2026-11-28')) * 2);
			expect(valueAt(s, noon('2026-11-29'))).to.equal(valueAt(live, noon('2026-11-29')) * 2);
			expect(valueAt(s, noon('2026-11-30'))).to.equal(valueAt(live, noon('2026-11-30')));
		});

		it('falls back to live values for days without frozen data', () => {
			const s = composeFrozenSeries({ snapshotAt: '', today, tomorrow: null }, forecast);
			expect(valueAt(s, noon('2026-11-28'))).to.equal(valueAt(live, noon('2026-11-28')) * 2);
			expect(valueAt(s, noon('2026-11-29'))).to.equal(valueAt(live, noon('2026-11-29')));
		});

		it('keeps frozen days without live data', () => {
			const s = composeFrozenSeries({ snapshotAt: 'x', today, tomorrow: null }, null);
			expect(s).to.have.lengthOf(96);
		});
	});

	describe('futurePoints', () => {
		it('keeps points from the slot start on', () => {
			const s = [
				{ ts: 1000, w: 1 },
				{ ts: 2000, w: 2 },
				{ ts: 3000, w: 3 },
			];
			expect(futurePoints(s, 2000)).to.deep.equal([
				{ ts: 2000, w: 2 },
				{ ts: 3000, w: 3 },
			]);
		});
	});

	describe('changedPoints', () => {
		const points = [
			{ ts: 1, w: 10 },
			{ ts: 2, w: 20 },
			{ ts: 3, w: 30 },
		];

		it('returns everything for an empty map', () => {
			expect(changedPoints(points, new Map())).to.deep.equal(points);
		});

		it('returns only new or changed points', () => {
			const written = new Map([
				[1, 10],
				[2, 21],
			]);
			expect(changedPoints(points, written)).to.deep.equal([
				{ ts: 2, w: 20 },
				{ ts: 3, w: 30 },
			]);
		});

		it('returns nothing if unchanged and skips invalid values', () => {
			const written = new Map(points.map(p => [p.ts, p.w]));
			expect(changedPoints([...points, { ts: 4, w: NaN }], written)).to.deep.equal([]);
		});
	});

	describe('toStoreStateMessage', () => {
		it('builds one message with all states', () => {
			expect(toStoreStateMessage('pvnode-snow.0.active.powerNow', [{ ts: 5, w: 1.5 }], 'system.adapter.pvnode-snow.0')).to.deep.equal({
				id: 'pvnode-snow.0.active.powerNow',
				state: [{ ts: 5, val: 1.5, ack: true, from: 'system.adapter.pvnode-snow.0', q: 0 }],
			});
		});
	});

	describe('normalizeInstance', () => {
		it('normalizes instance names', () => {
			expect(normalizeInstance('influxdb.0')).to.equal('influxdb.0');
			expect(normalizeInstance('0')).to.equal('influxdb.0');
			expect(normalizeInstance('system.adapter.influxdb.1')).to.equal('influxdb.1');
			expect(normalizeInstance('')).to.equal(null);
			expect(normalizeInstance(undefined)).to.equal(null);
		});
	});
});
