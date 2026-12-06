![Logo](admin/pvnode-snow.png)
# ioBroker.pvnode-snow

[![NPM version](https://img.shields.io/npm/v/iobroker.pvnode-snow.svg)](https://www.npmjs.com/package/iobroker.pvnode-snow)
[![Downloads](https://img.shields.io/npm/dm/iobroker.pvnode-snow.svg)](https://www.npmjs.com/package/iobroker.pvnode-snow)
![Number of Installations](https://iobroker.live/badges/pvnode-snow-installed.svg)
![Current version in stable repository](https://iobroker.live/badges/pvnode-snow-stable.svg)

[![NPM](https://nodei.co/npm/iobroker.pvnode-snow.png?downloads=true)](https://nodei.co/npm/iobroker.pvnode-snow/)

**Tests:** ![Test and Release](https://github.com/RowleeJ/ioBroker.pvnode-snow/workflows/Test%20and%20Release/badge.svg)

## pvnode-snow adapter for ioBroker

PV forecast from [pvnode](https://pvnode.com) (API v2). The forecast for tomorrow is frozen at a configurable
time (default 21:00) so that real-time corrections by pvnode (which interpret snow on the modules as clouds)
no longer spoil the daily curve. Live values are kept for comparison.

PV-Prognose von pvnode (API v2). Die Prognose für morgen wird zu einem konfigurierbaren Zeitpunkt
(Standard 21:00) eingefroren, damit Echtzeit-Korrekturen von pvnode bei Schnee auf den Modulen die
Tageskurve nicht verschlechtern. Die Live-Werte bleiben zum Vergleich erhalten.

### Configuration / Konfiguration

| Field / Feld | Description / Beschreibung | Default |
|---|---|---|
| API key | pvnode API key, stored encrypted / verschlüsselt gespeichert | – |
| Site ID | pvnode site ID | – |
| Forecast days | `forecast_days` sent to pvnode (1–7) | 7 |
| Min. poll interval | Lower limit between live requests (min) / Untergrenze zwischen Live-Abrufen | 15 |
| Min. remaining requests | Live requests pause below this quota / Live-Abrufe pausieren unter diesem Restkontingent | 50 |
| Snapshot time | Time of the daily (evening) snapshot / Zeitpunkt des (Abend-)Snapshots | 21:00 |
| Morning snapshot | Freeze the forecast for today again at the morning time / Prognose für heute zur Morgenzeit neu einfrieren | off |
| Night pause | No live requests between snapshot time and morning time / Keine Live-Abrufe zwischen Snapshot-Zeit und Morgenzeit | off |
| Morning time | Morning snapshot and end of the night pause, before the snapshot time / Morgen-Snapshot und Ende der Nachtpause, vor der Snapshot-Zeit | 06:00 |
| InfluxDB instance / future values | Future values for Grafana / Zukunftswerte für Grafana | – |

The adapter polls at `next_poll_at` recommended by pvnode, but not more often than the minimum interval.
Der Adapter ruft zum von pvnode empfohlenen Zeitpunkt `next_poll_at` ab, aber nie öfter als das Mindestintervall.

### States / Datenpunkte

| State | Type | Description / Beschreibung |
|---|---|---|
| `info.connection` | boolean | Last request successful / Letzter Abruf erfolgreich |
| `info.lastFetch` | string | Time of the last successful fetch (ISO) |
| `info.computedAt` | string | `computed_at` of the forecast |
| `info.nextPollAt` | string | `next_poll_at` recommended by pvnode |
| `info.requestsRemaining` | string | Remaining requests this month (may be `unmetered`) |
| `info.lastError` | string | Last error or notice / Letzter Fehler oder Hinweis |
| `live.todayKwh`, `live.tomorrowKwh` | number (kWh) | Forecast energy today / tomorrow |
| `live.powerNow` | number (W) | Forecast power of the current 15-minute slot |
| `live.todayJson`, `live.tomorrowJson` | string (JSON) | `[{"ts": <ms>, "w": <W>}, …]` in a 15-minute grid |
| `control.snowMode` | boolean, writable | Use the frozen forecast for `active.*` / Eingefrorene Prognose für `active.*` verwenden |
| `control.snapshotNow` | button | Take a snapshot now / Snapshot sofort auslösen |
| `frozen.snapshotAt` | string | Time of the last evening snapshot (ISO) / Zeitpunkt des letzten Abend-Snapshots |
| `frozen.todaySnapshotAt` | string | Time at which `frozen.today*` was frozen (ISO) / Zeitpunkt, an dem `frozen.today*` eingefroren wurde |
| `frozen.*` | | Same states as `live.*`, frozen at the snapshot / wie `live.*`, beim Snapshot eingefroren |
| `active.*` | | Today / heute: `snowMode ? frozen : live`; tomorrow / morgen: always live / immer live |

`powerNow` is written every 15 minutes with the timestamp of the slot start (xx:00, xx:15, …).
`powerNow` wird alle 15 Minuten mit dem Zeitstempel des Slot-Beginns geschrieben.

### Grafana / InfluxDB

With *Write future values to InfluxDB* and an InfluxDB instance selected, the adapter writes the complete
15-minute forecast (all days delivered by pvnode, unit W) with future timestamps into InfluxDB, like
ioBroker.pvforecast does with `summary.power`. The measurements are

- `pvnode-snow.0.live.powerNow` – live forecast
- `pvnode-snow.0.frozen.powerNow` – frozen today/tomorrow, live values from the day after tomorrow
- `pvnode-snow.0.active.powerNow` – today `snowMode ? frozen : live`, live values from tomorrow

Values are written from the current 15-minute slot onwards; the past is not changed, so switching the snow mode
only changes the future. Logging does not have to be enabled for these states. To switch an existing Grafana
panel from pvforecast, replace the measurement `pvforecast.0.summary.power` with `pvnode-snow.0.active.powerNow`
(field `value`).

Mit *Zukunftswerte in InfluxDB schreiben* und einer gewählten InfluxDB-Instanz schreibt der Adapter die komplette
15-Minuten-Prognose (alle von pvnode gelieferten Tage, Einheit W) mit Zukunfts-Zeitstempeln in InfluxDB – wie
ioBroker.pvforecast mit `summary.power`. Geschrieben wird ab dem aktuellen Slot, die Vergangenheit bleibt
unverändert. Logging muss für die Datenpunkte nicht aktiviert sein. Für ein bestehendes Grafana-Panel genügt es,
das Measurement `pvforecast.0.summary.power` durch `pvnode-snow.0.active.powerNow` zu ersetzen (Field `value`).

### How it works / Ablauf

- **Snapshot** at the snapshot time (and via `control.snapshotNow`): fresh request, `frozen.tomorrow*` = forecast for
  tomorrow. On failure 3 retries every 5 minutes, then the last live data is used (noted in `info.lastError`).
  If the adapter was not running at the snapshot time, the snapshot is caught up at startup.
- **Midnight**: `frozen.today*` = previous `frozen.tomorrow*`, `frozen.tomorrow*` stays empty until the next snapshot.
- **Morning snapshot** (optional) at the morning time: fresh request, `frozen.today*` = forecast for today. On failure
  3 retries every 5 minutes, then the forecast of the evening before is kept. It is not caught up after a restart.
- **Night pause** (optional): no live requests from the snapshot time until the morning time. Snapshots,
  `control.snapshotNow` and one request at startup still happen. The live poll at the end of the pause and the
  morning snapshot share one request.
- **Snow mode**: `active.today*` switches immediately between frozen and live values. `active.tomorrow*` always
  shows the live forecast, the evening snapshot for tomorrow stays in `frozen.tomorrow*`.
- **Restart**: frozen values are restored from the states, no additional request.
- `info.lastError` is never cleared, it shows the last error or notice with a local timestamp.

- **Snapshot** zur Snapshot-Zeit (und per `control.snapshotNow`): frischer Abruf, `frozen.tomorrow*` = Prognose für
  morgen. Bei Fehlern 3 Wiederholungen alle 5 Minuten, danach werden die letzten Live-Daten übernommen (Hinweis in
  `info.lastError`). Lief der Adapter zur Snapshot-Zeit nicht, wird der Snapshot beim Start nachgeholt.
- **Mitternacht**: `frozen.today*` = bisheriges `frozen.tomorrow*`, `frozen.tomorrow*` bleibt bis zum nächsten
  Snapshot leer.
- **Morgen-Snapshot** (optional) zur Morgenzeit: frischer Abruf, `frozen.today*` = Prognose für heute. Bei Fehlern
  3 Wiederholungen alle 5 Minuten, danach bleibt die Prognose vom Vorabend. Nach einem Neustart wird er nicht
  nachgeholt.
- **Nachtpause** (optional): keine Live-Abrufe von der Snapshot-Zeit bis zur Morgenzeit. Snapshots,
  `control.snapshotNow` und ein Abruf beim Start finden trotzdem statt. Der Live-Abruf am Ende der Pause und der
  Morgen-Snapshot teilen sich eine Abfrage.
- **Schneemodus**: `active.today*` wechselt sofort zwischen eingefrorenen und Live-Werten. `active.tomorrow*`
  zeigt immer die Live-Prognose, der Abend-Snapshot für morgen bleibt in `frozen.tomorrow*`.
- **Neustart**: Eingefrorene Werte werden aus den Datenpunkten wiederhergestellt, kein zusätzlicher Abruf.
- `info.lastError` wird nie geleert und zeigt den letzten Fehler oder Hinweis mit lokalem Zeitstempel.

## Developer manual
This section is intended for the developer. It can be deleted later.

### DISCLAIMER

Please make sure that you consider copyrights and trademarks when you use names or logos of a company and add a disclaimer to your README.
You can check other adapters for examples or ask in the developer community. Using a name or logo of a company without permission may cause legal problems for you.

### Getting started

You are almost done, only a few steps left:
1. Create a new repository on GitHub with the name `ioBroker.pvnode-snow`
1. Initialize the current folder as a new git repository:  
	```bash
	git init -b main
	git add .
	git commit -m "Initial commit"
	```
1. Link your local repository with the one on GitHub:  
	```bash
	git remote add origin https://github.com/RowleeJ/ioBroker.pvnode-snow
	```

1. Push all files to the GitHub repo:  
	```bash
	git push origin main
	```
1. Add a new secret under https://github.com/RowleeJ/ioBroker.pvnode-snow/settings/secrets. It must be named `AUTO_MERGE_TOKEN` and contain a personal access token with push access to the repository, e.g. yours. You can create a new token under https://github.com/settings/tokens.

1. Head over to [main.js](main.js) and start programming!

### Best Practices
We've collected some [best practices](https://github.com/ioBroker/ioBroker.repositories#development-and-coding-best-practices) regarding ioBroker development and coding in general. If you're new to ioBroker or Node.js, you should
check them out. If you're already experienced, you should also take a look at them - you might learn something new :)

### State Roles
When creating state objects, it is important to use the correct role for the state. The role defines how the state should be interpreted by visualizations and other adapters. For a list of available roles and their meanings, please refer to the [state roles documentation](https://www.iobroker.net/#en/documentation/dev/stateroles.md).

**Important:** Do not invent your own custom role names. If you need a role that is not part of the official list, please contact the ioBroker developer community for guidance and discussion about adding new roles.

### Scripts in `package.json`
Several npm scripts are predefined for your convenience. You can run them using `npm run <scriptname>`
| Script name | Description |
|-------------|-------------|
| `test:js` | Executes the tests you defined in `*.test.js` files. |
| `test:package` | Ensures your `package.json` and `io-package.json` are valid. |
| `test:integration` | Tests the adapter startup with an actual instance of ioBroker. |
| `test` | Performs a minimal test run on package files and your tests. |
| `check` | Performs a type-check on your code (without compiling anything). |
| `lint` | Runs `ESLint` to check your code for formatting errors and potential bugs. |
| `translate` | Translates texts in your adapter to all required languages, see [`@iobroker/adapter-dev`](https://github.com/ioBroker/adapter-dev#manage-translations) for more details. |
| `release` | Creates a new release, see [`@alcalzone/release-script`](https://github.com/AlCalzone/release-script#usage) for more details. |

### Writing tests
When done right, testing code is invaluable, because it gives you the 
confidence to change your code while knowing exactly if and when 
something breaks. A good read on the topic of test-driven development 
is https://hackernoon.com/introduction-to-test-driven-development-tdd-61a13bc92d92. 
Although writing tests before the code might seem strange at first, but it has very 
clear upsides.

The template provides you with basic tests for the adapter startup and package files.
It is recommended that you add your own tests into the mix.

### Publishing the adapter
Using GitHub Actions, you can enable automatic releases on npm whenever you push a new git tag that matches the form 
`v<major>.<minor>.<patch>`. We **strongly recommend** that you do. The necessary steps are described in `.github/workflows/test-and-release.yml`.

Since you installed the release script, you can create a new
release simply by calling:
```bash
npm run release
```
Additional command line options for the release script are explained in the
[release-script documentation](https://github.com/AlCalzone/release-script#command-line).

To get your adapter released in ioBroker, please refer to the documentation 
of [ioBroker.repositories](https://github.com/ioBroker/ioBroker.repositories#requirements-for-adapter-to-get-added-to-the-latest-repository).

### Test the adapter manually with dev-server
Since you set up `dev-server`, you can use it to run, test and debug your adapter.

You may start `dev-server` by calling from your dev directory:
```bash
dev-server watch
```

The ioBroker.admin interface will then be available at http://localhost:undefined/

Please refer to the [`dev-server` documentation](https://github.com/ioBroker/dev-server#command-line) for more details.

## Changelog
<!--
	Placeholder for the next version (at the beginning of the line):
	### **WORK IN PROGRESS**
-->

### **WORK IN PROGRESS**
* (Roland) initial release

## License
MIT License

Copyright (c) 2026 Roland <mail@rolijufer.ch>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.