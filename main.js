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
	toJsonSeries,
	currentSlotValue,
	computeNextPollDelay,
	quotaBlockedUntil,
	resetTime,
} = require('./lib/forecastUtils');
const { OBJECTS } = require('./lib/stateDefs');

const TIME_ZONE = DEFAULT_TIME_ZONE;
const CONFIG_ERROR_RETRY_MS = 60 * 60 * 1000;

class PvnodeSnow extends utils.Adapter {
	/**
	 * @param {Partial<utils.AdapterOptions>} [options] - Adapter options
	 */
	constructor(options) {
		super({
			...options,
			name: 'pvnode-snow',
		});
		this.pollTimer = undefined;
		this.unloading = false;
		this.quotaWarned = false;
		/** Live polls are not allowed before this time (ms), e.g. quota exhausted. */
		this.blockedUntil = 0;
		/** Last successful forecast, kept in memory for the snapshot logic (phase 3). */
		this.lastForecast = null;

		this.on('ready', this.onReady.bind(this));
		this.on('unload', this.onUnload.bind(this));
	}

	/**
	 * Is called when databases are connected and adapter received configuration.
	 */
	async onReady() {
		await this.setState('info.connection', false, true);
		await this.createObjects();

		const { apiKey, siteId } = this.config;
		if (!apiKey || !siteId) {
			const msg = !apiKey ? 'No API key configured' : 'No site ID configured';
			this.log.error(`${msg} - please check the adapter configuration`);
			await this.setState('info.lastError', msg, true);
			return;
		}

		await this.pollLive();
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
	 * Fetches the live forecast, writes live.* / info.* and schedules the next poll.
	 */
	async pollLive() {
		const waitMs = this.blockedUntil - Date.now();
		if (waitMs > 0) {
			// Still blocked (quota) - only re-arm the timer, do not call the API
			this.schedulePoll(waitMs);
			return;
		}
		this.blockedUntil = 0;

		let delay;
		try {
			const { forecast, quota } = await fetchForecast({
				apiKey: this.config.apiKey,
				siteId: this.config.siteId,
				forecastDays: this.config.forecastDays,
				timeZone: TIME_ZONE,
			});
			if (this.unloading) {
				return;
			}
			this.lastForecast = forecast;
			await this.writeLive(forecast);
			await this.writeInfo(forecast, quota);

			const now = Date.now();
			const blockedUntil = quotaBlockedUntil(quota, this.config.minRemainingRequests, now);
			if (blockedUntil !== null) {
				this.blockedUntil = blockedUntil;
				delay = blockedUntil - now;
				if (!this.quotaWarned) {
					this.log.warn(
						`Remaining quota ${quota.remaining} is below ${this.config.minRemainingRequests} - pausing live polls until ${new Date(blockedUntil).toISOString()}`,
					);
					this.quotaWarned = true;
				}
			} else {
				this.quotaWarned = false;
				delay = computeNextPollDelay({
					nextPollAt: forecast.nextPollAt,
					now,
					minPollMinutes: this.config.minPollMinutes,
				});
			}
		} catch (err) {
			if (this.unloading) {
				return;
			}
			delay = await this.handlePollError(err);
		}
		this.schedulePoll(delay);
	}

	/**
	 * Writes the live.* states for today and tomorrow.
	 *
	 * @param {import('./lib/pvnodeClient').Forecast} forecast transformed forecast
	 */
	async writeLive(forecast) {
		const now = Date.now();
		const { today, tomorrow } = todayTomorrow(now, TIME_ZONE);
		const todayData = forecast.days[today];
		const tomorrowData = forecast.days[tomorrow];
		if (!todayData || !tomorrowData) {
			this.log.warn(`Forecast does not contain ${!todayData ? `today (${today})` : `tomorrow (${tomorrow})`}`);
		}

		await this.setStateChangedAsync('live.todayKwh', todayData ? todayData.kwh : null, true);
		await this.setStateChangedAsync('live.tomorrowKwh', tomorrowData ? tomorrowData.kwh : null, true);
		await this.setStateChangedAsync(
			'live.todayJson',
			JSON.stringify(toJsonSeries(todayData && todayData.series)),
			true,
		);
		await this.setStateChangedAsync(
			'live.tomorrowJson',
			JSON.stringify(toJsonSeries(tomorrowData && tomorrowData.series)),
			true,
		);
		await this.setStateChangedAsync('live.powerNow', currentSlotValue(todayData && todayData.series, now), true);
	}

	/**
	 * Writes the info.* states after a successful fetch.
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
		await this.setStateChangedAsync('info.lastError', '', true);
		await this.setStateChangedAsync('info.connection', true, true);
	}

	/**
	 * Logs a failed poll, updates info.* and returns the delay until the next attempt.
	 *
	 * @param {unknown} err error thrown by fetchForecast
	 * @returns {Promise<number>} delay in ms
	 */
	async handlePollError(err) {
		const message = err instanceof Error ? err.message : String(err);
		await this.setStateChangedAsync('info.connection', false, true);
		await this.setState('info.lastError', message, true);

		const now = Date.now();
		const minPollMs = computeNextPollDelay({ nextPollAt: null, now, minPollMinutes: this.config.minPollMinutes });
		if (err instanceof PvnodeApiError) {
			if (err.quota && err.quota.remaining !== null) {
				await this.setStateChangedAsync('info.requestsRemaining', String(err.quota.remaining), true);
			}
			switch (err.code) {
				case 'rate_limited': {
					const until = resetTime(err.quota, now);
					this.blockedUntil = until;
					this.log.warn(
						`${message} - monthly limit reached, next attempt at ${new Date(until).toISOString()}`,
					);
					return until - now;
				}
				case 'forbidden':
				case 'not_found':
					this.log.error(`${message} - please check API key and site ID`);
					return CONFIG_ERROR_RETRY_MS;
				default:
					break;
			}
		}
		this.log.warn(`Live fetch failed: ${message}`);
		return minPollMs;
	}

	/**
	 * Schedules the next live poll (only one timer at a time).
	 * Long waits are split into chunks of at most MAX_POLL_DELAY_MS, because setTimeout
	 * cannot handle delays above ~24.8 days; pollLive() re-checks blockedUntil on wake-up.
	 *
	 * @param {number} delay delay in ms
	 */
	schedulePoll(delay) {
		if (this.unloading) {
			return;
		}
		delay = Math.min(Math.max(delay, 1000), MAX_POLL_DELAY_MS);
		if (this.pollTimer) {
			this.clearTimeout(this.pollTimer);
		}
		this.log.debug(`Next live poll in ${Math.round(delay / 60000)} min`);
		this.pollTimer = this.setTimeout(() => {
			this.pollTimer = undefined;
			void this.pollLive();
		}, delay);
	}

	/**
	 * Is called when adapter shuts down - callback has to be called under any circumstances!
	 *
	 * @param {() => void} callback - Callback function
	 */
	onUnload(callback) {
		try {
			this.unloading = true;
			if (this.pollTimer) {
				this.clearTimeout(this.pollTimer);
				this.pollTimer = undefined;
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
