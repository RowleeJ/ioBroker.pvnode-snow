'use strict';

const { expect } = require('chai');
const {
	zonedTimeToUtc,
	parseHhMm,
	nextLocalTime,
	slotStart,
	nextQuarterHour,
	formatLocal,
	isEarlier,
	isInLocalWindow,
	deferPastWindow,
} = require('./timeUtils');

const iso = t => new Date(t).toISOString();
const at = s => Date.parse(s);
const T2000 = { hh: 20, mm: 0 };
const MIDNIGHT = { hh: 0, mm: 0 };
const T2100 = { hh: 21, mm: 0 };
const T0600 = { hh: 6, mm: 0 };

describe('timeUtils', () => {
	describe('zonedTimeToUtc', () => {
		it('converts winter and summer time', () => {
			expect(iso(zonedTimeToUtc('2026-11-28', 20, 0))).to.equal('2026-11-28T19:00:00.000Z');
			expect(iso(zonedTimeToUtc('2026-07-01', 20, 0))).to.equal('2026-07-01T18:00:00.000Z');
		});

		it('handles DST change days', () => {
			// 25.10.2026: back to CET at 03:00 CEST
			expect(iso(zonedTimeToUtc('2026-10-25', 0, 0))).to.equal('2026-10-24T22:00:00.000Z');
			expect(iso(zonedTimeToUtc('2026-10-25', 20, 0))).to.equal('2026-10-25T19:00:00.000Z');
			// 29.03.2026: to CEST at 02:00 CET
			expect(iso(zonedTimeToUtc('2026-03-29', 0, 0))).to.equal('2026-03-28T23:00:00.000Z');
			expect(iso(zonedTimeToUtc('2026-03-29', 20, 0))).to.equal('2026-03-29T18:00:00.000Z');
		});

		it('moves a non-existent time (spring gap) forward', () => {
			// 02:30 does not exist on 29.03.2026 -> 03:30 CEST = 01:30Z
			expect(iso(zonedTimeToUtc('2026-03-29', 2, 30))).to.equal('2026-03-29T01:30:00.000Z');
		});

		it('uses the first occurrence of an ambiguous time (fall back)', () => {
			// 02:30 exists twice on 25.10.2026: 02:30 CEST (00:30Z) and 02:30 CET (01:30Z)
			expect(iso(zonedTimeToUtc('2026-10-25', 2, 30))).to.equal('2026-10-25T00:30:00.000Z');
		});
	});

	describe('parseHhMm', () => {
		it('parses valid times', () => {
			expect(parseHhMm('20:00')).to.deep.equal({ hh: 20, mm: 0 });
			expect(parseHhMm('7:05')).to.deep.equal({ hh: 7, mm: 5 });
			expect(parseHhMm(' 00:00 ')).to.deep.equal({ hh: 0, mm: 0 });
		});

		it('rejects invalid times', () => {
			for (const v of ['24:00', '20:60', '2000', '', null, undefined, 'abc', '20:0']) {
				expect(parseHhMm(v), String(v)).to.equal(null);
			}
		});
	});

	describe('nextLocalTime', () => {
		it('returns today if the time is still ahead, otherwise tomorrow', () => {
			// 19:59 local
			expect(iso(nextLocalTime(at('2026-11-28T18:59:00Z'), T2000))).to.equal('2026-11-28T19:00:00.000Z');
			// exactly 20:00 local -> tomorrow
			expect(iso(nextLocalTime(at('2026-11-28T19:00:00Z'), T2000))).to.equal('2026-11-29T19:00:00.000Z');
			// 21:00 local
			expect(iso(nextLocalTime(at('2026-11-28T20:00:00Z'), T2000))).to.equal('2026-11-29T19:00:00.000Z');
		});

		it('works in summer time', () => {
			expect(iso(nextLocalTime(at('2026-07-01T10:00:00Z'), T2000))).to.equal('2026-07-01T18:00:00.000Z');
		});

		it('works across the switch to winter time (25-hour day)', () => {
			// 24.10. 21:00 CEST -> 25.10. 20:00 CET
			expect(iso(nextLocalTime(at('2026-10-24T19:00:00Z'), T2000))).to.equal('2026-10-25T19:00:00.000Z');
			// midnight: 24.10. 21:00 CEST -> 25.10. 00:00 CEST
			expect(iso(nextLocalTime(at('2026-10-24T19:00:00Z'), MIDNIGHT))).to.equal('2026-10-24T22:00:00.000Z');
			// 25.10. 12:00 CET -> 26.10. 00:00 CET
			expect(iso(nextLocalTime(at('2026-10-25T11:00:00Z'), MIDNIGHT))).to.equal('2026-10-25T23:00:00.000Z');
		});

		it('works across the switch to summer time (23-hour day)', () => {
			// 28.03. 21:00 CET -> 29.03. 20:00 CEST
			expect(iso(nextLocalTime(at('2026-03-28T20:00:00Z'), T2000))).to.equal('2026-03-29T18:00:00.000Z');
			// midnight: 28.03. 21:00 CET -> 29.03. 00:00 CET
			expect(iso(nextLocalTime(at('2026-03-28T20:00:00Z'), MIDNIGHT))).to.equal('2026-03-28T23:00:00.000Z');
			// 29.03. 12:00 CEST -> 30.03. 00:00 CEST
			expect(iso(nextLocalTime(at('2026-03-29T10:00:00Z'), MIDNIGHT))).to.equal('2026-03-29T22:00:00.000Z');
		});

		it('handles year boundaries', () => {
			expect(iso(nextLocalTime(at('2026-12-31T22:00:00Z'), MIDNIGHT))).to.equal('2026-12-31T23:00:00.000Z');
		});
	});

	describe('slotStart / nextQuarterHour', () => {
		it('rounds to 15-minute slots', () => {
			expect(iso(slotStart(at('2026-11-28T10:00:00Z')))).to.equal('2026-11-28T10:00:00.000Z');
			expect(iso(slotStart(at('2026-11-28T10:14:59.999Z')))).to.equal('2026-11-28T10:00:00.000Z');
			expect(iso(slotStart(at('2026-11-28T10:15:00Z')))).to.equal('2026-11-28T10:15:00.000Z');
			expect(iso(nextQuarterHour(at('2026-11-28T10:00:00Z')))).to.equal('2026-11-28T10:15:00.000Z');
			expect(iso(nextQuarterHour(at('2026-11-28T23:50:00Z')))).to.equal('2026-11-29T00:00:00.000Z');
		});
	});

	describe('formatLocal', () => {
		it('formats in local time', () => {
			expect(formatLocal(at('2026-11-28T19:00:00Z'))).to.equal('2026-11-28 20:00');
			expect(formatLocal(at('2026-07-01T22:30:00Z'))).to.equal('2026-07-02 00:30');
		});
	});

	describe('isEarlier', () => {
		it('compares times of day', () => {
			expect(isEarlier(T0600, T2100)).to.equal(true);
			expect(isEarlier(T2100, T0600)).to.equal(false);
			expect(isEarlier(T0600, T0600)).to.equal(false);
		});
	});

	describe('isInLocalWindow', () => {
		it('handles a window across midnight (21:00-06:00, winter time)', () => {
			const inPause = s => isInLocalWindow(at(s), T2100, T0600);
			expect(inPause('2026-11-28T19:59:00Z')).to.equal(false); // 20:59
			expect(inPause('2026-11-28T20:00:00Z')).to.equal(true); // 21:00
			expect(inPause('2026-11-28T23:30:00Z')).to.equal(true); // 00:30
			expect(inPause('2026-11-29T04:59:00Z')).to.equal(true); // 05:59
			expect(inPause('2026-11-29T05:00:00Z')).to.equal(false); // 06:00
			expect(inPause('2026-11-29T11:00:00Z')).to.equal(false); // 12:00
		});

		it('uses local time in summer', () => {
			expect(isInLocalWindow(at('2026-07-01T19:30:00Z'), T2100, T0600)).to.equal(true); // 21:30 CEST
			expect(isInLocalWindow(at('2026-07-01T04:30:00Z'), T2100, T0600)).to.equal(false); // 06:30 CEST
		});

		it('handles a window within one day and an empty window', () => {
			expect(isInLocalWindow(at('2026-11-28T11:00:00Z'), T0600, T2100)).to.equal(true);
			expect(isInLocalWindow(at('2026-11-28T22:00:00Z'), T0600, T2100)).to.equal(false);
			expect(isInLocalWindow(at('2026-11-28T11:00:00Z'), T0600, T0600)).to.equal(false);
		});
	});

	describe('deferPastWindow', () => {
		const defer = s => iso(deferPastWindow(at(s), T2100, T0600));

		it('moves targets inside the night pause to 06:00 and keeps others', () => {
			expect(defer('2026-11-28T20:13:00Z')).to.equal('2026-11-29T05:00:00.000Z'); // 21:13 -> 06:00
			expect(defer('2026-11-29T01:00:00Z')).to.equal('2026-11-29T05:00:00.000Z'); // 02:00 -> 06:00
			expect(defer('2026-11-28T14:00:00Z')).to.equal('2026-11-28T14:00:00.000Z');
			expect(defer('2026-11-29T05:00:00Z')).to.equal('2026-11-29T05:00:00.000Z'); // 06:00 itself
		});

		it('works in the night of the switch to summer time', () => {
			// 28.03. 21:15 CET -> 29.03. 06:00 CEST
			expect(defer('2026-03-28T20:15:00Z')).to.equal('2026-03-29T04:00:00.000Z');
			// 29.03. 03:30 CEST (right after the gap) -> 06:00 CEST
			expect(defer('2026-03-29T01:30:00Z')).to.equal('2026-03-29T04:00:00.000Z');
		});

		it('works in the night of the switch to winter time', () => {
			// 24.10. 21:15 CEST -> 25.10. 06:00 CET
			expect(defer('2026-10-24T19:15:00Z')).to.equal('2026-10-25T05:00:00.000Z');
			// 02:30 CEST and 02:30 CET (the repeated hour) -> 06:00 CET
			expect(defer('2026-10-25T00:30:00Z')).to.equal('2026-10-25T05:00:00.000Z');
			expect(defer('2026-10-25T01:30:00Z')).to.equal('2026-10-25T05:00:00.000Z');
		});
	});
});
