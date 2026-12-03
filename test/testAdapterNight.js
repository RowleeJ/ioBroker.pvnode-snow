'use strict';

/**
 * Runs main.js with morning snapshot and night pause enabled (fake clock, fake API).
 * The steps build on each other (one simulated timeline), so they must run in order.
 */

const { expect } = require('chai');
const sinon = require('sinon');
const fixture = require('./fixtures/forecast.json');
const { createEnvironment, loadMain } = require('./lib/fakeAdapter');

const at = s => Date.parse(s);

describe('adapter with morning snapshot and night pause (fake clock, fake API)', () => {
	/** @type {sinon.SinonFakeTimers} */
	let clock;
	let originalFetch;
	let fetchCount = 0;
	let fetchFails = false;
	let adapter;
	const { env, FakeAdapter } = createEnvironment({
		apiKey: 'dummy-test-key',
		siteId: 'site_test',
		snapshotTime: '21:00',
		morningSnapshot: true,
		nightPause: true,
		morningTime: '06:00',
		forecastDays: 7,
		minPollMinutes: 15,
		minRemainingRequests: 50,
		influxInstance: '',
		writeFutureToInflux: false,
	});
	const createAdapter = loadMain(FakeAdapter);

	const v = id => (env.store.get(id) || {}).val;
	const tickTo = async iso => clock.tickAsync(at(iso) - Date.now());
	const logs = re => env.logs.filter(l => re.test(l));
	const restart = async () => {
		await adapter.unload();
		adapter = createAdapter();
		await clock.tickAsync(100);
	};

	before(() => {
		clock = sinon.useFakeTimers({
			now: at('2026-11-28T14:05:00Z'),
			toFake: ['setTimeout', 'clearTimeout', 'setImmediate', 'Date'],
		});
		originalFetch = globalThis.fetch;
		globalThis.fetch = async () => {
			fetchCount++;
			if (fetchFails) {
				throw new Error('network down');
			}
			return new Response(JSON.stringify(fixture), {
				status: 200,
				headers: { 'RequestLimit-Remaining': '2000', 'RequestLimit-Reset': '2026-12-01T00:00:00Z' },
			});
		};
	});

	after(async () => {
		if (adapter) {
			await adapter.unload();
		}
		globalThis.fetch = originalFetch;
		clock.restore();
	});

	it('start: options are active', async () => {
		adapter = createAdapter();
		await clock.tickAsync(100);
		expect(fetchCount).to.equal(1);
		expect(logs(/Morning time 06:00: morning snapshot on, night pause on/)).to.have.lengthOf(1);
	});

	it('evening snapshot at 21:00 local, then the night pause starts', async () => {
		await tickTo('2026-11-28T20:00:05Z');
		expect(v('frozen.tomorrowKwh')).to.equal(42.34);
		expect(v('frozen.snapshotAt')).to.match(/^2026-11-28T20:00/);
		expect(logs(/Night pause: live polls paused until 2026-11-29T05:00:00.000Z/).length).to.be.at.least(1);
	});

	it('no live requests during the night, midnight works with the stored forecast', async () => {
		const before = fetchCount;
		await tickTo('2026-11-29T04:59:00Z');
		expect(fetchCount).to.equal(before);
		expect(v('live.todayKwh')).to.equal(42.34);
		expect(v('frozen.todayKwh')).to.equal(42.34);
		// frozen.today comes from the evening snapshot
		expect(v('frozen.todaySnapshotAt')).to.match(/^2026-11-28T20:00/);
	});

	it('06:00: one request for the live poll and the morning snapshot together', async () => {
		// make frozen.today differ, as if pvnode had changed the forecast overnight
		adapter.frozen = { ...adapter.frozen, today: { ...adapter.frozen.today, kwh: 1 } };
		const before = fetchCount;
		await tickTo('2026-11-29T05:01:00Z');
		expect(fetchCount - before).to.equal(1);
		expect(logs(/Reusing the forecast fetched just before/)).to.have.lengthOf(1);
		expect(v('frozen.todayKwh')).to.equal(42.34);
		expect(v('frozen.todaySnapshotAt')).to.match(/^2026-11-29T05:00:01/);
		expect(logs(/Morning snapshot taken: today \(2026-11-29\) = 42.34 kWh/)).to.have.lengthOf(1);
		// evening snapshot data untouched
		expect(v('frozen.tomorrowKwh')).to.equal(null);
		expect(v('frozen.snapshotAt')).to.match(/^2026-11-28T20:00/);
	});

	it('live polls continue during the day', async () => {
		const before = fetchCount;
		await tickTo('2026-11-29T05:31:00Z');
		expect(fetchCount - before).to.be.at.least(1);
	});

	it('restart during the night pause: one request, then pause until 06:00', async () => {
		await tickTo('2026-11-29T20:00:05Z');
		expect(v('frozen.tomorrowKwh')).to.equal(27.88);
		await tickTo('2026-11-29T20:30:00Z');
		const before = fetchCount;
		await restart();
		await tickTo('2026-11-30T04:59:00Z');
		expect(fetchCount - before).to.equal(1);
		expect(v('frozen.todayKwh')).to.equal(27.88);
	});

	it('morning snapshot failure: 3 retries, then the forecast of the evening before is kept', async () => {
		fetchFails = true;
		await tickTo('2026-11-30T05:20:00Z');
		expect(logs(/Morning snapshot attempt \d failed/)).to.have.lengthOf(3);
		expect(v('info.lastError')).to.match(/Morning snapshot failed .* keeping the frozen forecast for today/);
		expect(v('frozen.todayKwh')).to.equal(27.88);
		expect(v('frozen.todaySnapshotAt')).to.match(/^2026-11-29T20:00/);
		fetchFails = false;
	});

	it('invalid morning time (after the snapshot time): both options disabled', async () => {
		env.config.morningTime = '22:00';
		await restart();
		expect(v('info.lastError')).to.match(/Invalid morning time "22:00"/);
		expect(adapter.morningSnapshotEnabled).to.equal(false);
		expect(adapter.nightPauseEnabled).to.equal(false);
		env.config.morningTime = '06:00';
	});

	it('unload leaves no pending timers', async () => {
		await adapter.unload();
		adapter = null;
		expect(clock.countTimers()).to.equal(0);
	});
});
