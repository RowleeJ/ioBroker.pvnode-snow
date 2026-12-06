'use strict';

/*
 * ioBroker adapter pvnode-snow
 * PV forecast from pvnode (API v2) with a frozen evening snapshot.
 */

const utils = require('@iobroker/adapter-core');
const { fetchForecast, PvnodeApiError, DEFAULT_TIME_ZONE } = require('./lib/pvnodeClient');
const {
	MAX_POLL_DELAY_MS,
	todayTomorrow,
	currentSlotValue,
	computeNextPollDelay,
	quotaBlockedUntil,
	resetTime,
} = require('./lib/forecastUtils');
const {
	parseHhMm,
	nextLocalTime,
	slotStart,
	nextQuarterHour,
	formatLocal,
	isEarlier,
	deferPastWindow,
} = require('./lib/timeUtils');
const {
	dayFromForecast,
	dayFromStates,
	freezeToday,
	reconcileFrozen,
	needsCatchUpSnapshot,
} = require('./lib/frozenLogic');
const { OBJECTS } = require('./lib/stateDefs');
const {
	forecastSeries,
	composeFrozenSeries,
	futurePoints,
	changedPoints,
	toStoreStateMessage,
	normalizeInstance,
} = require('./lib/influxSeries');

const TIME_ZONE = DEFAULT_TIME_ZONE;
const CONFIG_ERROR_RETRY_MS = 60 * 60 * 1000;
const SNAPSHOT_RETRIES = 3;
const SNAPSHOT_RETRY_MS = 5 * 60 * 1000;
const DEFAULT_SNAPSHOT_TIME = { hh: 21, mm: 0 };
const DEFAULT_MORNING_TIME = { hh: 6, mm: 0 };
/**
 * The morning snapshot reuses a forecast fetched at most this long ago (e.g. by the live poll
 * at the end of the night pause), so that the morning costs only one request.
 */
const MORNING_REUSE_MS = 60 * 1000;
const MIDNIGHT = { hh: 0, mm: 0 };
/**
 * Fixed-time timers fire this much after the target, so that "now" is surely inside the new
 * slot / day (Node timers may fire a millisecond early).
 */
const TIMER_SLACK_MS = 1000;
const INFLUX_TIMEOUT_MS = 30000;
/** Series written to InfluxDB: <channel>.powerNow */
const INFLUX_SERIES = ['live', 'frozen', 'active'];

/**
 * @typedef {import('./lib/frozenLogic').Day} Day
 * @typedef {import('./lib/frozenLogic').FrozenState} FrozenState
 * @typedef {import('./lib/pvnodeClient').Forecast} Forecast
 * @typedef {import('./lib/pvnodeClient').Quota} Quota
 */

class PvnodeSnow extends utils.Adapter {
	/**
	 * @param {Partial<utils.AdapterOptions>} [options] - Adapter options
	 */
	constructor(options) {
		super({
			...options,
			name: 'pvnode-snow',
		});
		/** @type {Map<string, ioBroker.Timeout | undefined>} */
		this.timers = new Map();
		this.unloading = false;
		this.quotaWarned = false;
		/** Live polls are not allowed before this time (ms), e.g. quota exhausted. */
		this.blockedUntil = 0;
		/** @type {Forecast | null} last successful forecast (all days) */
		this.lastForecast = null;
		/** @type {Promise<Forecast> | null} running fetch, shared by callers */
		this.fetchPromise = null;
		/** @type {Quota | null} quota of the last successful fetch */
		this.lastQuota = null;
		/** @type {FrozenState} */
		this.frozen = { snapshotAt: '', todaySnapshotAt: '', today: null, tomorrow: null };
		this.snowMode = false;
		this.snapshotRunning = false;
		this.snapshotTime = DEFAULT_SNAPSHOT_TIME;
		/** Local morning time: morning snapshot and end of the night pause */
		this.morningTime = DEFAULT_MORNING_TIME;
		this.morningSnapshotEnabled = false;
		this.nightPauseEnabled = false;
		this.morningSnapshotRunning = false;
		/** Time of the last successful fetch (ms) */
		this.lastFetchAt = 0;
		/** @type {string|null} influxdb instance for future values, null = disabled */
		this.influxInstance = null;
		/** @type {Map<string, Map<number, number>>} last values written to InfluxDB per state id (ts -> W) */
		this.influxWritten = new Map();
		/** @type {Set<string>} series waiting to be written */
		this.influxPending = new Set();
		/** @type {Promise<void> | null} running InfluxDB write loop */
		this.influxLoop = null;
		this.influxLastError = '';

		this.on('ready', this.onReady.bind(this));
		this.on('stateChange', this.onStateChange.bind(this));
		this.on('unload', this.onUnload.bind(this));
	}

	// ---------------------------------------------------------------------------------------------
	// Startup
	// ---------------------------------------------------------------------------------------------

	/**
	 * Is called when databases are connected and adapter received configuration.
	 */
	async onReady() {
		await this.setState('info.connection', false, true);
		await this.createObjects();

		const parsed = parseHhMm(this.config.snapshotTime);
		if (!parsed) {
			this.log.warn(`Invalid snapshot time "${this.config.snapshotTime}" - using 21:00`);
		}
		this.snapshotTime = parsed || DEFAULT_SNAPSHOT_TIME;

		await this.restoreState();
		await this.setupMorningOptions();

		const { apiKey, siteId } = this.config;
		if (!apiKey || !siteId) {
			await this.note(
				`${!apiKey ? 'No API key' : 'No site ID'} configured - please check the adapter configuration`,
				'error',
			);
			return;
		}

		this.subscribeStates('control.*');
		this.scheduleMidnight();
		this.scheduleQuarterHour();
		this.scheduleSnapshot();
		if (this.morningSnapshotEnabled) {
			this.scheduleMorningSnapshot();
		}
		this.setupInflux();

		const catchUp = needsCatchUpSnapshot(this.frozen, Date.now(), this.snapshotTime, TIME_ZONE);
		await this.pollLive();
		if (catchUp && !this.unloading) {
			await this.catchUpSnapshot();
		}
	}

	/**
	 * Reads morning snapshot and night pause options. Both need a valid morning time before
	 * the (evening) snapshot time, otherwise both stay disabled.
	 */
	async setupMorningOptions() {
		const { morningSnapshot, nightPause, morningTime } = this.config;
		if (!morningSnapshot && !nightPause) {
			return;
		}
		const parsed = parseHhMm(morningTime);
		if (!parsed || !isEarlier(parsed, this.snapshotTime)) {
			await this.note(
				`Invalid morning time "${morningTime}" (must be HH:MM before the snapshot time) - ` +
					'morning snapshot and night pause are disabled',
			);
			return;
		}
		this.morningTime = parsed;
		this.morningSnapshotEnabled = !!morningSnapshot;
		this.nightPauseEnabled = !!nightPause;
		this.log.info(
			`Morning time ${morningTime}: morning snapshot ${this.morningSnapshotEnabled ? 'on' : 'off'}, ` +
				`night pause ${this.nightPauseEnabled ? 'on' : 'off'}`,
		);
	}

	/**
	 * Creates or updates all objects defined in lib/stateDefs.js.
	 */
	async createObjects() {
		for (const obj of OBJECTS) {
			await this.extendObject(obj.id, { type: obj.type, common: obj.common, native: {} });
		}
	}

	/**
	 * Restores snowMode and the frozen forecast from the own states (no API request).
	 */
	async restoreState() {
		const snow = await this.getStateAsync('control.snowMode');
		this.snowMode = !!(snow && snow.val);
		if (!snow || !snow.ack) {
			await this.setState('control.snowMode', this.snowMode, true);
		}

		const val = async id => {
			const state = await this.getStateAsync(id);
			return state ? state.val : null;
		};
		this.frozen = {
			snapshotAt: String((await val('frozen.snapshotAt')) || ''),
			todaySnapshotAt: String((await val('frozen.todaySnapshotAt')) || ''),
			today: dayFromStates(await val('frozen.todayKwh'), await val('frozen.todayJson'), TIME_ZONE),
			tomorrow: dayFromStates(await val('frozen.tomorrowKwh'), await val('frozen.tomorrowJson'), TIME_ZONE),
		};

		const { frozen, changed, notes } = reconcileFrozen(this.frozen, Date.now(), TIME_ZONE);
		notes.forEach(n => this.log.info(n));
		this.frozen = frozen;
		if (changed) {
			await this.writeFrozen();
		}
		this.log.info(
			`Restored: snowMode=${this.snowMode}, frozen today=${this.frozen.today ? this.frozen.today.date : '-'}, ` +
				`frozen tomorrow=${this.frozen.tomorrow ? this.frozen.tomorrow.date : '-'}`,
		);
		await this.updateActive();
	}

	// ---------------------------------------------------------------------------------------------
	// Live fetch
	// ---------------------------------------------------------------------------------------------

	/**
	 * Fetches the forecast and writes live.*, info.* and dependent states.
	 * Concurrent callers share one running request.
	 *
	 * @param {number} [reuseWithinMs] return the last forecast instead if it was fetched at most this long ago
	 * @returns {Promise<import('./lib/pvnodeClient').Forecast>} the fetched forecast
	 */
	fetchLive(reuseWithinMs = 0) {
		if (!this.fetchPromise && this.lastForecast && Date.now() - this.lastFetchAt <= reuseWithinMs) {
			this.log.debug('Reusing the forecast fetched just before');
			return Promise.resolve(this.lastForecast);
		}
		if (!this.fetchPromise) {
			this.fetchPromise = this.doFetchLive().finally(() => {
				this.fetchPromise = null;
			});
		}
		return this.fetchPromise;
	}

	/**
	 * Performs one fetch (use fetchLive() instead).
	 *
	 * @returns {Promise<import('./lib/pvnodeClient').Forecast>} the fetched forecast
	 */
	async doFetchLive() {
		try {
			const { forecast, quota } = await fetchForecast({
				apiKey: this.config.apiKey,
				siteId: this.config.siteId,
				forecastDays: this.config.forecastDays,
				timeZone: TIME_ZONE,
			});
			if (this.unloading) {
				return forecast;
			}
			this.lastForecast = forecast;
			this.lastQuota = quota;
			this.lastFetchAt = Date.now();
			this.log.debug(
				`Fetched forecast for ${Object.keys(forecast.days).length} days, quota remaining ${quota.remaining}`,
			);
			await this.writeInfo(forecast, quota);
			await this.writeLive();
			await this.ensureFrozenToday();
			await this.updateActive();
			void this.requestInflux(INFLUX_SERIES);
			return forecast;
		} catch (err) {
			if (!this.unloading) {
				const message = err instanceof Error ? err.message : String(err);
				await this.setStateChangedAsync('info.connection', false, true);
				if (err instanceof PvnodeApiError && err.quota && err.quota.remaining !== null) {
					await this.setStateChangedAsync('info.requestsRemaining', String(err.quota.remaining), true);
				}
				const configError =
					err instanceof PvnodeApiError && (err.code === 'forbidden' || err.code === 'not_found');
				await this.note(`Fetch failed: ${message}`, configError ? 'error' : 'warn');
			}
			throw err;
		}
	}

	/**
	 * Regular live poll: fetch and schedule the next poll.
	 */
	async pollLive() {
		if (this.blockedUntil > Date.now()) {
			// Still blocked (quota) - only re-arm the timer, do not call the API
			this.scheduleAt('poll', this.deferForNightPause(this.blockedUntil), () => this.pollLive());
			return;
		}
		this.blockedUntil = 0;

		const now = Date.now();
		let target;
		try {
			const forecast = await this.fetchLive();
			const quota = this.lastQuota;
			const blockedUntil = quotaBlockedUntil(quota, this.config.minRemainingRequests, now);
			if (blockedUntil !== null) {
				this.blockedUntil = blockedUntil;
				target = blockedUntil;
				if (!this.quotaWarned) {
					this.log.warn(
						`Remaining quota ${quota ? quota.remaining : '?'} is below ${this.config.minRemainingRequests} - pausing live polls until ${new Date(blockedUntil).toISOString()}`,
					);
					this.quotaWarned = true;
				}
			} else {
				this.quotaWarned = false;
				target =
					now +
					computeNextPollDelay({
						nextPollAt: forecast.nextPollAt,
						now,
						minPollMinutes: this.config.minPollMinutes,
					});
			}
		} catch (err) {
			if (this.unloading) {
				return;
			}
			target = now + this.retryDelay(err, now);
		}
		target = this.deferForNightPause(target);
		this.log.debug(`Next live poll at ${new Date(target).toISOString()}`);
		this.scheduleAt('poll', target, () => this.pollLive());
	}

	/**
	 * Moves a poll time inside the night pause (snapshot time until morning time) to its end.
	 * Snapshots and control.snapshotNow are not affected, they fetch directly.
	 *
	 * @param {number} target planned poll time (ms)
	 * @returns {number} poll time (ms)
	 */
	deferForNightPause(target) {
		if (!this.nightPauseEnabled) {
			return target;
		}
		const deferred = deferPastWindow(target, this.snapshotTime, this.morningTime, TIME_ZONE);
		if (deferred !== target) {
			this.log.debug(`Night pause: live polls paused until ${new Date(deferred).toISOString()}`);
		}
		return deferred;
	}

	/**
	 * Delay until the next live poll after a failed fetch.
	 *
	 * @param {unknown} err error thrown by fetchForecast
	 * @param {number} now current time
	 * @returns {number} delay in ms
	 */
	retryDelay(err, now) {
		if (err instanceof PvnodeApiError) {
			if (err.code === 'rate_limited') {
				const until = resetTime(err.quota, now);
				this.blockedUntil = until;
				this.log.warn(`Monthly limit reached, next live poll at ${new Date(until).toISOString()}`);
				return until - now;
			}
			if (err.code === 'forbidden' || err.code === 'not_found') {
				return CONFIG_ERROR_RETRY_MS;
			}
		}
		return computeNextPollDelay({ nextPollAt: null, now, minPollMinutes: this.config.minPollMinutes });
	}

	// ---------------------------------------------------------------------------------------------
	// Snapshot
	// ---------------------------------------------------------------------------------------------

	/**
	 * Takes a snapshot: fresh fetch, then frozen.tomorrow = forecast for tomorrow.
	 * Retries up to SNAPSHOT_RETRIES times, then falls back to the last live data.
	 * Ignores the quota block on purpose (snapshot is attempted even after HTTP 429).
	 *
	 * @param {number} [attempt] retry counter (0 = first attempt)
	 */
	async takeSnapshot(attempt = 0) {
		if (attempt === 0) {
			if (this.snapshotRunning) {
				this.log.debug('Snapshot already running - request ignored');
				return;
			}
			this.snapshotRunning = true;
		}
		try {
			const forecast = await this.fetchLive();
			if (this.unloading) {
				return;
			}
			const { tomorrow } = todayTomorrow(Date.now(), TIME_ZONE);
			const day = dayFromForecast(forecast, tomorrow);
			if (!day) {
				throw new Error(`forecast does not contain tomorrow (${tomorrow})`);
			}
			await this.freezeTomorrow(day);
			this.log.info(`Snapshot taken: tomorrow (${tomorrow}) = ${day.kwh} kWh`);
			this.snapshotRunning = false;
		} catch (err) {
			if (this.unloading) {
				return;
			}
			const message = err instanceof Error ? err.message : String(err);
			if (attempt < SNAPSHOT_RETRIES) {
				this.log.warn(`Snapshot attempt ${attempt + 1} failed (${message}) - retrying in 5 min`);
				this.scheduleAt('snapshotRetry', Date.now() + SNAPSHOT_RETRY_MS, () => this.takeSnapshot(attempt + 1));
				return;
			}
			await this.snapshotFallback(message);
			this.snapshotRunning = false;
		}
	}

	/**
	 * Uses the last successful live data for tomorrow after all snapshot attempts failed.
	 *
	 * @param {string} reason last error message
	 */
	async snapshotFallback(reason) {
		const { tomorrow } = todayTomorrow(Date.now(), TIME_ZONE);
		const day = dayFromForecast(this.lastForecast, tomorrow);
		const source = this.lastForecast && this.lastForecast.computedAt ? this.lastForecast.computedAt : 'unknown';
		if (day) {
			await this.freezeTomorrow(day);
			await this.note(`Snapshot fetch failed (${reason}) - using live data computed at ${source} for tomorrow`);
		} else {
			await this.note(
				`Snapshot failed (${reason}) and no live data for tomorrow available - frozen tomorrow stays empty`,
				'error',
			);
		}
	}

	/**
	 * Catches up a missed snapshot after startup. Reuses the forecast fetched just before, if any.
	 */
	async catchUpSnapshot() {
		const { tomorrow } = todayTomorrow(Date.now(), TIME_ZONE);
		const day = dayFromForecast(this.lastForecast, tomorrow);
		if (day) {
			await this.freezeTomorrow(day);
			await this.note(`Missed snapshot caught up at startup (tomorrow = ${day.kwh} kWh)`, 'info');
		} else {
			// Startup fetch failed - try a regular snapshot with retries
			await this.takeSnapshot();
		}
	}

	/**
	 * Sets frozen.tomorrow (frozen.today stays untouched) and updates dependent states.
	 *
	 * @param {Day} day forecast for tomorrow
	 */
	async freezeTomorrow(day) {
		this.frozen = { ...this.frozen, tomorrow: day, snapshotAt: new Date().toISOString() };
		await this.writeFrozen();
		await this.updateActive();
		void this.requestInflux(INFLUX_SERIES);
	}

	/**
	 * Morning snapshot: fresh fetch (or the forecast fetched just before), then frozen.today =
	 * forecast for today. Retries up to SNAPSHOT_RETRIES times; after that frozen.today from the
	 * evening before is kept. Like the evening snapshot, it ignores the quota block.
	 *
	 * @param {number} [attempt] retry counter (0 = first attempt)
	 */
	async takeMorningSnapshot(attempt = 0) {
		if (attempt === 0) {
			if (this.morningSnapshotRunning) {
				this.log.debug('Morning snapshot already running - request ignored');
				return;
			}
			this.morningSnapshotRunning = true;
		}
		try {
			const forecast = await this.fetchLive(attempt === 0 ? MORNING_REUSE_MS : 0);
			if (this.unloading) {
				return;
			}
			const { today } = todayTomorrow(Date.now(), TIME_ZONE);
			const day = dayFromForecast(forecast, today);
			if (!day) {
				throw new Error(`forecast does not contain today (${today})`);
			}
			this.frozen = freezeToday(this.frozen, day, new Date().toISOString());
			await this.writeFrozen();
			await this.updateActive();
			void this.requestInflux(INFLUX_SERIES);
			this.log.info(`Morning snapshot taken: today (${today}) = ${day.kwh} kWh`);
			this.morningSnapshotRunning = false;
		} catch (err) {
			if (this.unloading) {
				return;
			}
			const message = err instanceof Error ? err.message : String(err);
			if (attempt < SNAPSHOT_RETRIES) {
				this.log.warn(`Morning snapshot attempt ${attempt + 1} failed (${message}) - retrying in 5 min`);
				this.scheduleAt('morningSnapshotRetry', Date.now() + SNAPSHOT_RETRY_MS, () =>
					this.takeMorningSnapshot(attempt + 1),
				);
				return;
			}
			await this.note(`Morning snapshot failed (${message}) - keeping the frozen forecast for today`);
			this.morningSnapshotRunning = false;
		}
	}

	/**
	 * Fills frozen.today from the live forecast if there is no frozen forecast for today
	 * (first start, or no snapshot was available at midnight).
	 */
	async ensureFrozenToday() {
		const { today } = todayTomorrow(Date.now(), TIME_ZONE);
		if (this.frozen.today && this.frozen.today.date === today) {
			return;
		}
		const day = dayFromForecast(this.lastForecast, today);
		if (!day) {
			return;
		}
		this.frozen = { ...this.frozen, today: day, todaySnapshotAt: new Date().toISOString() };
		await this.writeFrozen();
		await this.note(`frozen.today filled from live data (no snapshot available for ${today})`, 'info');
	}

	// ---------------------------------------------------------------------------------------------
	// Midnight and quarter-hour
	// ---------------------------------------------------------------------------------------------

	/**
	 * Midnight: frozen.today = frozen.tomorrow, frozen.tomorrow empty; live.* switches to the new day.
	 */
	async onMidnight() {
		const { frozen, notes } = reconcileFrozen(this.frozen, Date.now(), TIME_ZONE);
		notes.forEach(n => this.log.info(n));
		this.frozen = frozen;
		await this.writeFrozen();
		if (this.lastForecast) {
			await this.writeLive();
			await this.ensureFrozenToday();
		}
		await this.updateActive();
		void this.requestInflux(INFLUX_SERIES);
	}

	// ---------------------------------------------------------------------------------------------
	// Writing states
	// ---------------------------------------------------------------------------------------------

	/**
	 * Returns today/tomorrow of the live forecast.
	 *
	 * @returns {{ today: Day|null, tomorrow: Day|null }} live days
	 */
	liveDays() {
		const { today, tomorrow } = todayTomorrow(Date.now(), TIME_ZONE);
		return {
			today: dayFromForecast(this.lastForecast, today),
			tomorrow: dayFromForecast(this.lastForecast, tomorrow),
		};
	}

	/**
	 * Writes kWh and JSON states of one channel (powerNow is written separately).
	 * A day that is undefined (not null) is skipped and keeps its stored values.
	 *
	 * @param {string} prefix channel id
	 * @param {{ today?: Day|null, tomorrow?: Day|null }} days data
	 */
	async writeDays(prefix, days) {
		for (const key of /** @type {const} */ (['today', 'tomorrow'])) {
			const day = days[key];
			if (day === undefined) {
				continue;
			}
			await this.setStateChangedAsync(`${prefix}.${key}Kwh`, day ? day.kwh : null, true);
			await this.setStateChangedAsync(`${prefix}.${key}Json`, JSON.stringify(day ? day.series : []), true);
		}
	}

	/**
	 * Writes live.* from the last forecast.
	 */
	async writeLive() {
		const days = this.liveDays();
		if (!days.today || !days.tomorrow) {
			const { today, tomorrow } = todayTomorrow(Date.now(), TIME_ZONE);
			this.log.warn(`Forecast does not contain ${!days.today ? `today (${today})` : `tomorrow (${tomorrow})`}`);
		}
		await this.writeDays('live', days);
	}

	/**
	 * Writes frozen.* from memory.
	 */
	async writeFrozen() {
		await this.setStateChangedAsync('frozen.snapshotAt', this.frozen.snapshotAt || '', true);
		await this.setStateChangedAsync('frozen.todaySnapshotAt', this.frozen.todaySnapshotAt || '', true);
		await this.writeDays('frozen', this.frozen);
	}

	/**
	 * Writes active.* (today: snowMode ? frozen : live, tomorrow: always live) and all powerNow states.
	 * Single write path for active.*, called after every change of live, frozen or snowMode.
	 */
	async updateActive() {
		// Without live data (e.g. before the first successful fetch) the live parts keep their stored values
		const live = this.lastForecast ? this.liveDays() : { today: undefined, tomorrow: undefined };
		// Only today is frozen in active.*: tomorrow is not affected by pvnode's real-time corrections yet,
		// so it always follows the live forecast (frozen.tomorrow* keeps the evening snapshot).
		await this.writeDays('active', {
			today: this.snowMode ? this.frozen.today : live.today,
			tomorrow: live.tomorrow,
		});
		await this.writePowerNow();
	}

	/**
	 * Writes powerNow of live, frozen and active with ts = start of the current 15-minute slot.
	 * Always written (not only on change), so running values exactly overwrite pre-written future
	 * values in InfluxDB.
	 */
	async writePowerNow() {
		const now = Date.now();
		const ts = slotStart(now);
		const liveValue = this.lastForecast ? currentSlotValue(this.liveDays().today?.series, now) : null;
		const frozenValue = currentSlotValue(this.frozen.today?.series, now);
		const activeValue = this.snowMode ? frozenValue : liveValue;
		/** @type {Array<[string, number|null]>} */
		const values = [
			['live.powerNow', liveValue],
			['frozen.powerNow', frozenValue],
			['active.powerNow', activeValue],
		];
		for (const [id, val] of values) {
			if (val !== null) {
				await this.setState(id, { val, ack: true, ts });
			}
		}
	}

	/**
	 * Writes the info.* states after a successful fetch. info.lastError is intentionally kept.
	 *
	 * @param {import('./lib/pvnodeClient').Forecast} forecast transformed forecast
	 * @param {import('./lib/pvnodeClient').Quota} quota parsed quota headers
	 */
	async writeInfo(forecast, quota) {
		await this.setState('info.lastFetch', new Date().toISOString(), true);
		await this.setStateChangedAsync('info.computedAt', forecast.computedAt || '', true);
		await this.setStateChangedAsync('info.nextPollAt', forecast.nextPollAt || '', true);
		await this.setStateChangedAsync(
			'info.requestsRemaining',
			quota.remaining === null ? '' : String(quota.remaining),
			true,
		);
		await this.setStateChangedAsync('info.connection', true, true);
	}

	/**
	 * Logs a message and stores it with a local timestamp in info.lastError (never cleared).
	 *
	 * @param {string} text message
	 * @param {'info'|'warn'|'error'} [level] log level
	 */
	async note(text, level = 'warn') {
		this.log[level](text);
		await this.setState('info.lastError', `${formatLocal(Date.now(), TIME_ZONE)}: ${text}`, true);
	}

	/**
	 * Called after a snowMode change: rewrite the future series of active.powerNow in InfluxDB.
	 */
	async onActiveChanged() {
		await this.requestInflux(['active']);
	}

	// ---------------------------------------------------------------------------------------------
	// InfluxDB future values (same approach as ioBroker.pvforecast with summary.power)
	// ---------------------------------------------------------------------------------------------

	/**
	 * Reads the InfluxDB configuration and logs whether future values are written.
	 */
	setupInflux() {
		if (!this.config.writeFutureToInflux) {
			return;
		}
		this.influxInstance = normalizeInstance(this.config.influxInstance);
		if (!this.influxInstance) {
			this.log.warn('"Write future values to InfluxDB" is enabled, but no InfluxDB instance is selected');
			return;
		}
		this.log.info(
			`InfluxDB future values enabled - writing to ${this.influxInstance} ` +
				`(${this.namespace}.{${INFLUX_SERIES.join(',')}}.powerNow)`,
		);
	}

	/**
	 * Requests writing the given series. Only one write loop runs at a time; series requested
	 * while it runs are written in its next round, so messages never overtake each other.
	 *
	 * @param {string[]} series channels ('live', 'frozen', 'active')
	 * @returns {Promise<void>} resolves when all pending series are written (or failed)
	 */
	requestInflux(series) {
		if (!this.influxInstance || this.unloading) {
			return Promise.resolve();
		}
		series.forEach(s => this.influxPending.add(s));
		if (!this.influxLoop) {
			this.influxLoop = this.runInfluxLoop().finally(() => {
				this.influxLoop = null;
			});
		}
		return this.influxLoop;
	}

	/**
	 * Writes pending series until nothing is pending any more.
	 */
	async runInfluxLoop() {
		while (this.influxPending.size > 0 && !this.unloading) {
			const series = INFLUX_SERIES.filter(s => this.influxPending.has(s));
			this.influxPending.clear();
			for (const s of series) {
				await this.writeInfluxSeries(s);
			}
		}
	}

	/**
	 * Builds the series of one channel from the current slot on and sends new or changed points
	 * via storeState. On failure nothing is remembered, so the points are sent again next time.
	 *
	 * @param {string} channel 'live', 'frozen' or 'active'
	 */
	async writeInfluxSeries(channel) {
		const instance = this.influxInstance;
		if (!instance) {
			return;
		}
		const id = `${this.namespace}.${channel}.powerNow`;
		let series;
		if (channel === 'frozen') {
			series = composeFrozenSeries(this.frozen, this.lastForecast);
		} else if (channel === 'active' && this.snowMode) {
			// active: frozen today only, live values from tomorrow on (see updateActive)
			series = composeFrozenSeries({ ...this.frozen, tomorrow: null }, this.lastForecast);
		} else {
			series = forecastSeries(this.lastForecast);
		}
		const fromTs = slotStart(Date.now());

		const written = this.influxWritten.get(id) || new Map();
		for (const ts of written.keys()) {
			if (ts < fromTs) {
				written.delete(ts);
			}
		}
		const points = changedPoints(futurePoints(series, fromTs), written);
		if (points.length === 0) {
			return;
		}

		try {
			const result = await this.sendToAsync(
				instance,
				'storeState',
				toStoreStateMessage(id, points, `system.adapter.${this.namespace}`),
				{ timeout: INFLUX_TIMEOUT_MS },
			);
			const response = /** @type {Record<string, any> | undefined} */ (result);
			if (!response || response.error) {
				const details =
					response && Array.isArray(response.errors) ? `: ${response.errors.slice(0, 3).join(', ')}` : '';
				throw new Error(`${response ? response.error : 'no response'}${details}`);
			}
			points.forEach(p => written.set(p.ts, p.w));
			this.influxWritten.set(id, written);
			this.influxLastError = '';
			this.log.debug(`InfluxDB: wrote ${points.length} future values for ${id}`);
		} catch (err) {
			if (this.unloading) {
				return;
			}
			const message = `InfluxDB storeState to ${instance} failed for ${id}: ${err instanceof Error ? err.message : String(err)}`;
			if (message !== this.influxLastError) {
				// warn only once per distinct error to keep the log readable
				this.influxLastError = message;
				this.log.warn(`${message} - will retry with the next update`);
			}
		}
	}

	// ---------------------------------------------------------------------------------------------
	// State changes
	// ---------------------------------------------------------------------------------------------

	/**
	 * Is called if a subscribed state changes
	 *
	 * @param {string} id - State ID
	 * @param {ioBroker.State | null | undefined} state - State object
	 */
	onStateChange(id, state) {
		if (!state || state.ack || this.unloading) {
			return;
		}
		const localId = id.substring(this.namespace.length + 1);
		if (localId === 'control.snowMode') {
			this.runSafe('snowMode', async () => {
				this.snowMode = !!state.val;
				this.log.info(
					`Snow mode ${this.snowMode ? 'on - using frozen forecast' : 'off - using live forecast'}`,
				);
				await this.setState('control.snowMode', this.snowMode, true);
				await this.updateActive();
				await this.onActiveChanged();
			});
		} else if (localId === 'control.snapshotNow' && state.val) {
			this.runSafe('snapshotNow', async () => {
				await this.setState('control.snapshotNow', false, true);
				this.log.info('Snapshot requested via control.snapshotNow');
				await this.takeSnapshot();
			});
		}
	}

	// ---------------------------------------------------------------------------------------------
	// Timers
	// ---------------------------------------------------------------------------------------------

	/**
	 * Runs an async task and logs errors instead of producing unhandled rejections.
	 *
	 * @param {string} name task name for the log
	 * @param {() => Promise<void>} fn task
	 */
	runSafe(name, fn) {
		fn().catch(err => {
			if (!this.unloading) {
				this.log.error(`${name} failed: ${err instanceof Error ? err.stack || err.message : String(err)}`);
			}
		});
	}

	/**
	 * Schedules a named timer at an absolute time (replaces an existing timer with the same name).
	 * Long waits are split into chunks of at most MAX_POLL_DELAY_MS, because setTimeout cannot handle
	 * delays above ~24.8 days and the clock may drift.
	 *
	 * @param {string} name timer name
	 * @param {number} target time in ms
	 * @param {() => Promise<void>} fn task
	 */
	scheduleAt(name, target, fn) {
		if (this.unloading) {
			return;
		}
		this.clearTimer(name);
		const delay = Math.max(0, target - Date.now());
		const chunk = Math.min(delay, MAX_POLL_DELAY_MS);
		this.timers.set(
			name,
			this.setTimeout(() => {
				this.timers.delete(name);
				if (chunk < delay) {
					this.scheduleAt(name, target, fn);
				} else {
					this.runSafe(name, fn);
				}
			}, chunk),
		);
	}

	/**
	 * Clears a named timer.
	 *
	 * @param {string} name timer name
	 */
	clearTimer(name) {
		const timer = this.timers.get(name);
		if (timer) {
			this.clearTimeout(timer);
		}
		this.timers.delete(name);
	}

	/** Schedules the daily snapshot. */
	scheduleSnapshot() {
		const target = nextLocalTime(Date.now(), this.snapshotTime, TIME_ZONE) + TIMER_SLACK_MS;
		this.log.debug(`Next snapshot at ${new Date(target).toISOString()}`);
		this.scheduleAt('snapshot', target, async () => {
			this.scheduleSnapshot();
			await this.takeSnapshot();
		});
	}

	/** Schedules the daily morning snapshot. */
	scheduleMorningSnapshot() {
		const target = nextLocalTime(Date.now(), this.morningTime, TIME_ZONE) + TIMER_SLACK_MS;
		this.log.debug(`Next morning snapshot at ${new Date(target).toISOString()}`);
		this.scheduleAt('morningSnapshot', target, async () => {
			this.scheduleMorningSnapshot();
			await this.takeMorningSnapshot();
		});
	}

	/** Schedules the midnight shift. */
	scheduleMidnight() {
		const target = nextLocalTime(Date.now(), MIDNIGHT, TIME_ZONE) + TIMER_SLACK_MS;
		this.scheduleAt('midnight', target, async () => {
			this.scheduleMidnight();
			await this.onMidnight();
		});
	}

	/** Schedules the quarter-hour powerNow update. */
	scheduleQuarterHour() {
		const target = nextQuarterHour(Date.now()) + TIMER_SLACK_MS;
		this.scheduleAt('quarter', target, async () => {
			this.scheduleQuarterHour();
			await this.writePowerNow();
		});
	}

	/**
	 * Is called when adapter shuts down - callback has to be called under any circumstances!
	 *
	 * @param {() => void} callback - Callback function
	 */
	onUnload(callback) {
		try {
			this.unloading = true;
			for (const name of [...this.timers.keys()]) {
				this.clearTimer(name);
			}
			callback();
		} catch (error) {
			this.log.error(`Error during unloading: ${error.message}`);
			callback();
		}
	}
}

if (require.main !== module) {
	// Export the constructor in compact mode
	/**
	 * @param {Partial<utils.AdapterOptions>} [options] - Adapter options
	 */
	module.exports = options => new PvnodeSnow(options);
} else {
	// otherwise start the instance directly
	new PvnodeSnow();
}
