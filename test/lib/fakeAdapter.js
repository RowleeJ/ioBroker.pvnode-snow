'use strict';

/**
 * Minimal in-memory replacement for @iobroker/adapter-core, used to run main.js in unit tests
 * without js-controller, network or API key.
 */

const EventEmitter = require('events');
const path = require('path');

/**
 * Creates a test environment: a fake Adapter class, the shared "database" and recorded messages.
 *
 * @param {Record<string, any>} config adapter configuration
 * @returns {object} environment
 */
function createEnvironment(config) {
	const env = {
		/** persisted states (survive adapter restarts), keyed by local id */
		store: new Map(),
		logs: [],
		/** messages sent via sendToAsync */
		messages: [],
		/** set to a function (instance, command, message) => response to customize sendTo */
		sendToHandler: null,
		config,
	};

	class FakeAdapter extends EventEmitter {
		constructor() {
			super();
			this.namespace = 'pvnode-snow.0';
			this.config = { ...env.config };
			this.log = {};
			for (const level of ['debug', 'info', 'warn', 'error']) {
				this.log[level] = msg => env.logs.push(`${level}: ${msg}`);
			}
			setImmediate(() => this.emit('ready'));
		}

		localId(id) {
			return id.startsWith(`${this.namespace}.`) ? id.substring(this.namespace.length + 1) : id;
		}

		async extendObject() {}

		subscribeStates() {}

		async getStateAsync(id) {
			return env.store.get(this.localId(id)) || null;
		}

		async setState(id, state, ack) {
			const st = state !== null && typeof state === 'object' ? { ...state } : { val: state, ack: !!ack };
			if (st.ts === undefined) {
				st.ts = Date.now();
			}
			env.store.set(this.localId(id), st);
		}

		async setStateChangedAsync(id, val, ack) {
			const old = env.store.get(this.localId(id));
			if (!old || old.val !== val) {
				await this.setState(id, val, ack);
			}
		}

		async sendToAsync(instance, command, message) {
			env.messages.push({ instance, command, message });
			return env.sendToHandler ? env.sendToHandler(instance, command, message) : { success: true };
		}

		setTimeout(fn, ms) {
			return setTimeout(fn, ms);
		}

		clearTimeout(timer) {
			clearTimeout(timer);
		}

		/** Simulates stopping the adapter. */
		unload() {
			return new Promise(resolve => this.emit('unload', resolve));
		}
	}

	return { env, FakeAdapter };
}

/**
 * Loads main.js with the fake adapter-core and returns its factory function.
 *
 * @param {Function} FakeAdapter fake adapter class
 * @returns {(options?: object) => any} adapter factory
 */
function loadMain(FakeAdapter) {
	const root = path.join(__dirname, '..', '..');
	const corePath = require.resolve('@iobroker/adapter-core', { paths: [root] });
	const mainPath = require.resolve(path.join(root, 'main.js'));
	delete require.cache[mainPath];
	const original = require.cache[corePath];
	require.cache[corePath] = /** @type {any} */ ({
		id: corePath,
		filename: corePath,
		loaded: true,
		exports: { Adapter: FakeAdapter },
	});
	try {
		return require(mainPath);
	} finally {
		// restore so other tests are not affected
		if (original) {
			require.cache[corePath] = original;
		} else {
			delete require.cache[corePath];
		}
		delete require.cache[mainPath];
	}
}

module.exports = { createEnvironment, loadMain };
