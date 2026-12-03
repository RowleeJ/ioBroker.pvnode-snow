'use strict';

const { expect } = require('chai');
const fixture = require('../test/fixtures/forecast.json');
const { transformForecast } = require('./pvnodeClient');
const {
	seriesDate,
	dayFromForecast,
	dayFromStates,
	shiftMidnight,
	freezeToday,
	reconcileFrozen,
	needsCatchUpSnapshot,
} = require('./frozenLogic');

const at = s => Date.parse(s);
const T2000 = { hh: 20, mm: 0 };

/**
 * Builds a minimal day whose series starts at local midnight of the given date (winter time).
 *
 * @param {string} date local date
 * @param {number} kwh energy
 * @returns {{ date: string, kwh: number, series: { ts: number, w: number }[] }} day
 */
function day(date, kwh) {
	// local midnight in winter = 23:00Z of the previous day
	const ts = Date.parse(`${date}T00:00:00Z`) - 60 * 60 * 1000;
	return { date, kwh, series: [{ ts, w: 0 }] };
}

describe('frozenLogic', () => {
	const forecast = transformForecast(fixture);

	describe('seriesDate', () => {
		it('derives the local date from the first slot', () => {
			expect(seriesDate([{ ts: at('2026-11-27T23:00:00Z'), w: 0 }])).to.equal('2026-11-28');
			expect(seriesDate([{ ts: '2026-11-27T22:45:00Z', w: 0 }])).to.equal('2026-11-27');
			expect(seriesDate([])).to.equal(null);
			expect(seriesDate(null)).to.equal(null);
		});
	});

	describe('dayFromForecast', () => {
		it('extracts one day with ms timestamps', () => {
			const d = dayFromForecast(forecast, '2026-11-29');
			expect(d.date).to.equal('2026-11-29');
			expect(d.kwh).to.equal(42.34);
			expect(d.series).to.have.lengthOf(96);
			expect(d.series[0].ts).to.equal(at('2026-11-28T23:00:00Z'));
			expect(seriesDate(d.series)).to.equal('2026-11-29');
		});

		it('returns null for missing days or forecasts', () => {
			expect(dayFromForecast(forecast, '2026-12-24')).to.equal(null);
			expect(dayFromForecast(null, '2026-11-28')).to.equal(null);
		});
	});

	describe('dayFromStates', () => {
		it('round-trips a stored day', () => {
			const d = dayFromForecast(forecast, '2026-11-28');
			expect(dayFromStates(d.kwh, JSON.stringify(d.series))).to.deep.equal(d);
		});

		it('returns null for empty or invalid data', () => {
			expect(dayFromStates(1, '[]')).to.equal(null);
			expect(dayFromStates(1, 'not json')).to.equal(null);
			expect(dayFromStates(null, null)).to.equal(null);
			expect(dayFromStates(1, '{"a":1}')).to.equal(null);
		});

		it('keeps the series even without kWh', () => {
			const d = dayFromStates(null, JSON.stringify(day('2026-11-28', 1).series));
			expect(d.date).to.equal('2026-11-28');
			expect(d.kwh).to.equal(null);
		});
	});

	describe('shiftMidnight', () => {
		it('moves tomorrow to today and clears tomorrow', () => {
			const frozen = { snapshotAt: 'x', today: day('2026-11-28', 3), tomorrow: day('2026-11-29', 42) };
			expect(shiftMidnight(frozen)).to.deep.equal({
				snapshotAt: 'x',
				todaySnapshotAt: 'x',
				today: day('2026-11-29', 42),
				tomorrow: null,
			});
		});

		it('clears todaySnapshotAt if there was no snapshot for tomorrow', () => {
			const frozen = { snapshotAt: 'x', todaySnapshotAt: 'y', today: day('2026-11-28', 3), tomorrow: null };
			const r = shiftMidnight(frozen);
			expect(r.today).to.equal(null);
			expect(r.todaySnapshotAt).to.equal('');
		});
	});

	describe('freezeToday', () => {
		it('replaces today only and keeps tomorrow and the evening snapshot time', () => {
			const frozen = { snapshotAt: 'x', todaySnapshotAt: 'x', today: day('2026-11-29', 42), tomorrow: null };
			expect(freezeToday(frozen, day('2026-11-29', 40), 'm')).to.deep.equal({
				snapshotAt: 'x',
				todaySnapshotAt: 'm',
				today: day('2026-11-29', 40),
				tomorrow: null,
			});
		});
	});

	describe('reconcileFrozen', () => {
		const frozen = { snapshotAt: 'x', today: day('2026-11-28', 3), tomorrow: day('2026-11-29', 42) };

		it('keeps an up-to-date state unchanged', () => {
			const r = reconcileFrozen(frozen, at('2026-11-28T21:00:00Z'));
			expect(r.changed).to.equal(false);
			expect(r.frozen).to.deep.equal(frozen);
		});

		it('applies a missed midnight shift', () => {
			// 29.11. 08:00 local
			const r = reconcileFrozen(frozen, at('2026-11-29T07:00:00Z'));
			expect(r.changed).to.equal(true);
			expect(r.frozen.today).to.deep.equal(day('2026-11-29', 42));
			expect(r.frozen.todaySnapshotAt).to.equal('x');
			expect(r.frozen.tomorrow).to.equal(null);
		});

		it('is the midnight shift when called right after midnight', () => {
			// 29.11. 00:00:01 local
			const r = reconcileFrozen(frozen, at('2026-11-28T23:00:01Z'));
			expect(r.frozen.today.date).to.equal('2026-11-29');
			expect(r.frozen.tomorrow).to.equal(null);
		});

		it('clears today at midnight if there was no snapshot for tomorrow', () => {
			const r = reconcileFrozen({ ...frozen, tomorrow: null }, at('2026-11-28T23:00:01Z'));
			expect(r.frozen.today).to.equal(null);
			expect(r.frozen.tomorrow).to.equal(null);
		});

		it('discards everything after several days of downtime', () => {
			const r = reconcileFrozen(frozen, at('2026-12-02T10:00:00Z'));
			expect(r.changed).to.equal(true);
			expect(r.frozen.today).to.equal(null);
			expect(r.frozen.todaySnapshotAt).to.equal('');
			expect(r.frozen.tomorrow).to.equal(null);
			expect(r.frozen.snapshotAt).to.equal('x');
		});

		it('handles an empty state', () => {
			const r = reconcileFrozen({ snapshotAt: '', today: null, tomorrow: null }, Date.now());
			expect(r.changed).to.equal(false);
		});
	});

	describe('needsCatchUpSnapshot', () => {
		const withSnapshot = { snapshotAt: 'x', today: day('2026-11-28', 3), tomorrow: day('2026-11-29', 42) };
		const without = { snapshotAt: '', today: day('2026-11-28', 3), tomorrow: null };

		it('is false before the snapshot time', () => {
			// 19:59 local
			expect(needsCatchUpSnapshot(without, at('2026-11-28T18:59:00Z'), T2000)).to.equal(false);
		});

		it('is true after the snapshot time without a snapshot for tomorrow', () => {
			// 21:30 local
			expect(needsCatchUpSnapshot(without, at('2026-11-28T20:30:00Z'), T2000)).to.equal(true);
		});

		it('is false after the snapshot time with a snapshot for tomorrow', () => {
			expect(needsCatchUpSnapshot(withSnapshot, at('2026-11-28T20:30:00Z'), T2000)).to.equal(false);
		});

		it('is true if the stored snapshot is for another day', () => {
			const old = { ...without, tomorrow: day('2026-11-28', 1) };
			expect(needsCatchUpSnapshot(old, at('2026-11-28T20:30:00Z'), T2000)).to.equal(true);
		});
	});
});
