'use strict';

/**
 * Runs main.js end-to-end with a fake adapter-core, a fake clock (sinon) and the fixture as API response.
 * The steps build on each other (one simulated timeline), so they must run in order.
 */

const { expect } = require('chai');
const sinon = require('sinon');
const fixture = require('./fixtures/forecast.json');
const { createEnvironment, loadMain } = require('./lib/fakeAdapter');

const at = s => Date.parse(s);

describe('adapter smoke test (fake clock, fake API, fake InfluxDB)', () => {
	/** @type {sinon.SinonFakeTimers} */
	let clock;
	let originalFetch;
	let fetchCount = 0;
	let fetchFails = false;
	let adapter;
	const { env, FakeAdapter } = createEnvironment({
		apiKey: 'dummy-test-key',
		siteId: 'site_test',
		snapshotTime: '20:00',
		forecastDays: 7,
		minPollMinutes: 15,
		minRemainingRequests: 50,
		influxInstance: 'influxdb.0',
		writeFutureToInflux: true,
	});
	const createAdapter = loadMain(FakeAdapter);

	const v = id => (env.store.get(id) || {}).val;
	const tsOf = id => env.store.get(id).ts;
	const tickTo = async iso => clock.tickAsync(at(iso) - Date.now());
	const influx = () => env.messages.filter(m => m.command === 'storeState');
	const influxFor = channel => influx().filter(m => m.message.id === `pvnode-snow.0.${channel}.powerNow`);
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

	it('first start: live data, frozen.today from live, active = live', async () => {
		adapter = createAdapter();
		await clock.tickAsync(100);
		expect(fetchCount).to.equal(1);
		expect(v('live.todayKwh')).to.equal(3.49);
		expect(v('live.tomorrowKwh')).to.equal(42.34);
		expect(v('frozen.todayKwh')).to.equal(3.49);
		expect(v('frozen.tomorrowKwh') ?? null).to.equal(null);
		expect(v('info.lastError')).to.match(/filled from live data/);
		expect(v('active.tomorrowKwh')).to.equal(42.34);
		expect(v('control.snowMode')).to.equal(false);
		expect(tsOf('live.powerNow')).to.equal(at('2026-11-28T14:00:00Z'));
	});

	it('first start: writes the three future series from the current slot on', () => {
		expect(influx()).to.have.lengthOf(3);
		for (const m of influx()) {
			expect(m.instance).to.equal('influxdb.0');
			const states = m.message.state;
			expect(states[0].ts).to.equal(at('2026-11-28T14:00:00Z'));
			expect(states.at(-1).ts).to.equal(at('2026-11-30T22:45:00Z'));
			expect(states[0]).to.include({ ack: true, from: 'system.adapter.pvnode-snow.0', q: 0 });
			expect(states.every(s => typeof s.val === 'number')).to.equal(true);
		}
	});

	it('quarter hour: powerNow with slot timestamp, no InfluxDB message without changes', async () => {
		const before = influx().length;
		await tickTo('2026-11-28T14:15:02Z');
		expect(tsOf('active.powerNow')).to.equal(at('2026-11-28T14:15:00Z'));
		expect(tsOf('frozen.powerNow')).to.equal(at('2026-11-28T14:15:00Z'));
		expect(influx().length).to.equal(before);
	});

	it('snapshot at 20:00: frozen.tomorrow set, frozen.today unchanged', async () => {
		const before = fetchCount;
		await tickTo('2026-11-28T19:00:05Z');
		expect(fetchCount).to.be.greaterThan(before);
		expect(v('frozen.tomorrowKwh')).to.equal(42.34);
		expect(v('frozen.todayKwh')).to.equal(3.49);
		expect(v('frozen.snapshotAt')).to.match(/^2026-11-28T19:00/);
	});

	it('snowMode on: active = frozen, InfluxDB active series rewritten only if values differ', async () => {
		env.messages.length = 0;
		adapter.emit('stateChange', 'pvnode-snow.0.control.snowMode', { val: true, ack: false });
		await clock.tickAsync(10);
		expect(v('control.snowMode')).to.equal(true);
		expect(env.store.get('control.snowMode').ack).to.equal(true);
		expect(v('active.tomorrowKwh')).to.equal(42.34);
		// frozen == live here (same fixture), so nothing changed for InfluxDB
		expect(influx()).to.have.lengthOf(0);
	});

	it('snowMode: active series uses frozen today, but live values from tomorrow on', async () => {
		// make frozen differ from live, as if pvnode had changed the forecast meanwhile
		const bump = day => ({ ...day, series: day.series.map(p => ({ ts: p.ts, w: p.w * 2 + 1 })) });
		adapter.frozen = {
			...adapter.frozen,
			today: bump(adapter.frozen.today),
			tomorrow: bump(adapter.frozen.tomorrow),
		};
		adapter.emit('stateChange', 'pvnode-snow.0.control.snowMode', { val: false, ack: false });
		await clock.tickAsync(10);
		env.messages.length = 0;
		adapter.emit('stateChange', 'pvnode-snow.0.control.snowMode', { val: true, ack: false });
		await clock.tickAsync(10);
		// active.tomorrow* always follows the live forecast, frozen.tomorrow* keeps the snapshot
		expect(v('active.tomorrowJson')).to.equal(v('live.tomorrowJson'));
		expect(v('active.tomorrowJson')).to.not.equal(JSON.stringify(adapter.frozen.tomorrow.series));
		expect(influx()).to.have.lengthOf(1);
		const msg = influxFor('active')[0].message;
		// only the remaining 16 slots of today (20:00-23:45 local) differ from what was written before
		expect(msg.state).to.have.lengthOf(16);
		expect(msg.state[0].ts).to.equal(at('2026-11-28T19:00:00Z'));
		expect(msg.state.at(-1).ts).to.equal(at('2026-11-28T22:45:00Z'));
		expect(msg.state.every(s => s.val === 1)).to.equal(true);
	});

	it('midnight: frozen shifts, live switches to the new day', async () => {
		await tickTo('2026-11-28T23:00:05Z');
		expect(v('frozen.todayKwh')).to.equal(42.34);
		expect(v('frozen.tomorrowKwh')).to.equal(null);
		expect(JSON.parse(v('frozen.todayJson'))).to.have.lengthOf(96);
		expect(v('live.todayKwh')).to.equal(42.34);
		expect(v('live.tomorrowKwh')).to.equal(27.88);
		expect(v('active.todayKwh')).to.equal(42.34);
		// snow mode is on: frozen tomorrow is empty until the evening snapshot, active shows the live value
		expect(v('control.snowMode')).to.equal(true);
		expect(v('active.tomorrowKwh')).to.equal(27.88);
		expect(JSON.parse(v('active.tomorrowJson'))).to.have.lengthOf(96);
	});

	it('restart after the snapshot: frozen restored, no extra request', async () => {
		await tickTo('2026-11-29T19:00:05Z');
		expect(v('frozen.tomorrowKwh')).to.equal(27.88);
		await tickTo('2026-11-29T20:00:00Z');
		const before = fetchCount;
		env.messages.length = 0;
		await restart();
		expect(fetchCount - before).to.equal(1);
		expect(v('control.snowMode')).to.equal(true);
		expect(v('frozen.todayKwh')).to.equal(42.34);
		expect(v('frozen.tomorrowKwh')).to.equal(27.88);
		// memory is empty after a restart, so everything is written once again
		expect(influx()).to.have.lengthOf(3);
	});

	it('restart after the snapshot time without snapshot: caught up without extra request', async () => {
		env.store.delete('frozen.tomorrowKwh');
		env.store.set('frozen.tomorrowJson', { val: '[]', ack: true, ts: Date.now() });
		const before = fetchCount;
		await restart();
		expect(fetchCount - before).to.equal(1);
		expect(v('frozen.tomorrowKwh')).to.equal(27.88);
		expect(v('info.lastError')).to.match(/Missed snapshot caught up/);
	});

	it('InfluxDB error: warned once, points are sent again next time', async () => {
		env.messages.length = 0;
		env.sendToHandler = () => ({ error: '1 errors happened while storing data', errors: ['boom'] });
		await restart();
		const failed = influx().length;
		expect(failed).to.equal(3);
		expect(env.logs.filter(l => /storeState to influxdb.0 failed/.test(l)).length).to.be.at.least(1);

		env.sendToHandler = null;
		env.messages.length = 0;
		await adapter.pollLive();
		await clock.tickAsync(10);
		expect(influx()).to.have.lengthOf(3);
		expect(influx()[0].message.state.length).to.be.greaterThan(0);
	});

	it('snapshot failure: 3 retries, then fallback to the last live data', async () => {
		fetchFails = true;
		env.store.delete('frozen.tomorrowKwh');
		adapter.frozen = { ...adapter.frozen, tomorrow: null };
		adapter.emit('stateChange', 'pvnode-snow.0.control.snapshotNow', { val: true, ack: false });
		await clock.tickAsync(10);
		// second press while running is ignored
		adapter.emit('stateChange', 'pvnode-snow.0.control.snapshotNow', { val: true, ack: false });
		await clock.tickAsync(16 * 60 * 1000);
		expect(v('info.connection')).to.equal(false);
		expect(v('frozen.tomorrowKwh')).to.equal(27.88);
		expect(v('info.lastError')).to.match(/Snapshot fetch failed/);
		expect(env.logs.filter(l => /Snapshot attempt \d failed/.test(l))).to.have.lengthOf(3);
		fetchFails = false;
	});

	it('InfluxDB disabled: no messages', async () => {
		env.config.writeFutureToInflux = false;
		env.messages.length = 0;
		await restart();
		expect(influx()).to.have.lengthOf(0);
		env.config.writeFutureToInflux = true;
	});

	it('unload leaves no pending timers', async () => {
		await adapter.unload();
		adapter = null;
		expect(clock.countTimers()).to.equal(0);
	});
});
