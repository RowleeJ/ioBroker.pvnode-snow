const path = require('path');
const { tests } = require('@iobroker/testing');

// Run integration tests - See https://github.com/ioBroker/testing for a detailed explanation and further options
tests.integration(path.join(__dirname, '..'), {
	// Use the stable js-controller instead of the nightly "dev" build (default for Node >= 22),
	// so that a broken nightly does not fail our CI.
	controllerVersion: 'latest',
});
