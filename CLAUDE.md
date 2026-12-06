# Projekt: ioBroker-Adapter `pvnode-snow`

Eigener ioBroker-Adapter für PV-Prognosen von pvnode (API v2). Ziel: Die Prognose wird zu einem
konfigurierbaren Zeitpunkt (Standard 21:00) eingefroren, damit Echtzeit-Korrekturen von pvnode
(die Schnee auf den Modulen/am Boden fälschlich als Bewölkung interpretieren) die Tageskurve und den
Tagesertrag nicht mehr verschlechtern. Die Live-Werte bleiben zum Vergleich erhalten.

## Arbeitsweise (wichtig)

- Der Entwickler (Roland) ist Einsteiger in Adapter-Entwicklung und Claude Code. Erkläre kurz auf Deutsch,
  was du tust und warum, bevor du grössere Änderungen machst.
- Arbeite strikt phasenweise (siehe unten). Nach jeder Phase: zusammenfassen, wie man es testet, und auf
  Freigabe warten.
- Kleine, nachvollziehbare Commits mit deutschen Commit-Messages.
- Code und Code-Kommentare auf Englisch (ioBroker-Konvention). Admin-UI-Texte in Deutsch und Englisch.
- JavaScript (kein TypeScript), Node.js >= 22, keine unnötigen Abhängigkeiten. HTTP mit dem eingebauten
  `fetch` von Node.
- Der API-Key darf NIE im Code, in Tests, Logs oder Commits landen. Er gehört verschlüsselt in die
  Adapter-Konfiguration (`encryptedNative` + `protectedNative` in io-package.json).
- Wenn etwas in dieser Spezifikation unklar ist oder sich mit der echten API-Antwort widerspricht:
  nachfragen statt raten.

## pvnode API v2 (Stand Doku 11/2026)

- Base URL: `https://api.pvnode.com/v2`
- Auth: Header `Authorization: Bearer <API_KEY>`
- Endpoint: `GET /v2/forecast/{site_id}`
  - `forecast_days` (Horizont, max. 7, durch Plan begrenzt) – wir verwenden 7, konfigurierbar.
    Beobachtet: `forecast_days=2` liefert heute + 2 weitere Tage (3 Tage). Der Wert wird 1:1 an die API
    gegeben.
  - `past_days` (Standard 0)
  - `include` (wiederholbar): `default` (pv_power in W), `weather`, `irradiance`, `clearsky`, `strings`,
    `variability` (kostenpflichtig, 403 wenn nicht im Plan), `all`. Achtung: Wer nur `weather` anfordert,
    bekommt kein `pv_power` – also immer `include=default` mitschicken.
  - `timezone`: `local` (Standard) oder `utc`. Wir verwenden `utc` und rechnen selbst in die lokale Zeit
    (Europe/Zurich) um, damit Zeitstempel eindeutig sind (Sommer-/Winterzeit!).
- Antwort (gekürzt):
  ```json
  {
    "site_id": "site_…",
    "timezone": "Europe/Zurich",
    "computed_at": "…",
    "next_poll_at": "…",
    "included": ["default"],
    "available": ["default", "weather", "…"],
    "daily":  [{ "date": "2026-11-28", "pv_energy_kwh": 12.3 }],
    "values": [{ "timestamp": "…", "pv_power": 0.0 }]
  }
  ```
  - `values`: 15-Minuten-Raster, `pv_power` in W = Summe aller Strings (die Anlage hat 4 Strings)
  - `daily[].pv_energy_kwh`: Tagesertrag in kWh
- Aktualisierung: Prognosen werden in Slots berechnet, wiederholte Abfragen im selben Slot liefern den
  Cache. `next_poll_at` ist der empfohlene nächste Abrufzeitpunkt → danach richten, nicht fix pollen.
- Kontingent-Header in jeder Antwort: `RequestLimit-Limit`, `RequestLimit-Used`, `RequestLimit-Remaining`,
  `RequestLimit-Reset`. `Limit`/`Remaining` können der String `unmetered` sein → defensiv parsen.
- Fehler: 403 (kein Zugriff, zählt nicht gegen Kontingent), 404 (Site nicht gefunden), 429 (Monatslimit
  erreicht → bis `RequestLimit-Reset` keine Live-Abrufe mehr, Snapshot-Abruf aber trotzdem versuchen).
- Doku: https://pvnode.com/docs/en/v2/api/forecast und https://pvnode.com/docs/api

## Konfiguration (Admin-UI, jsonConfig)

| Feld | Typ | Standard |
|---|---|---|
| `apiKey` | Passwort, verschlüsselt | – |
| `siteId` | Text | leer (muss eingetragen werden) |
| `snapshotTime` | Uhrzeit HH:MM (Abend-Snapshot) | `21:00` |
| `morningSnapshot` | Checkbox: Morgen-Snapshot für heute | `false` |
| `nightPause` | Checkbox: Live-Abrufe zwischen `snapshotTime` und `morningTime` pausieren | `false` |
| `morningTime` | Uhrzeit HH:MM: Morgen-Snapshot und Ende der Nachtpause, muss vor `snapshotTime` liegen | `06:00` |
| `forecastDays` | Zahl 1–7 | `7` |
| `minPollMinutes` | Zahl, Untergrenze zwischen Live-Abrufen | `15` |
| `minRemainingRequests` | Live-Abrufe stoppen, wenn Restkontingent darunter fällt | `50` |
| `influxInstance` | Auswahl einer influxdb-Instanz oder leer | leer |
| `writeFutureToInflux` | Checkbox | `false` |

## Datenpunkte

```
pvnode-snow.0.
├── info.connection          (boolean, Standard-Indikator)
├── info.lastFetch           (string, ISO-Zeit)
├── info.computedAt          (string, computed_at der letzten Antwort)
├── info.nextPollAt          (string)
├── info.requestsRemaining   (string, kann "unmetered" sein)
├── info.lastError           (string)
├── control.snowMode         (boolean, schreibbar, Wert bleibt über Neustarts erhalten)
├── control.snapshotNow      (button, löst sofort einen Snapshot aus)
├── live.                    ← jeder erfolgreiche Abruf
│   ├── todayKwh, tomorrowKwh       (number, kWh)
│   ├── powerNow                    (number, W – Prognosewert des aktuellen 15-Min-Slots)
│   ├── todayJson, tomorrowJson     (string, JSON-Array [{ts, w}] im 15-Min-Raster, ts in ms)
├── frozen.                  ← nur beim Snapshot bzw. um Mitternacht
│   ├── snapshotAt                  (string, Zeitpunkt des Abend-Snapshots)
│   ├── todaySnapshotAt             (string, Zeitpunkt, an dem frozen.today eingefroren wurde)
│   ├── todayKwh, tomorrowKwh       (number, kWh)  ← tomorrowKwh nach dem Abend-Snapshot (21:00) ist der Wert fürs Batteriemanagement
│   ├── powerNow                    (number, W)
│   ├── todayJson, tomorrowJson     (string)
└── active.                  ← today: snowMode ? frozen : live; tomorrow: immer live
    ├── todayKwh, tomorrowKwh, powerNow, todayJson, tomorrowJson
```

Alle Werte mit `ack: true`, korrekten Rollen (`value.power`, `value.energy`, `json`, `switch`, `button`)
und Einheiten.

## Logik

1. **Live-Abruf**: Beim Start und danach jeweils zu `next_poll_at` (frühestens nach `minPollMinutes`).
   Schreibt `live.*`. Wenn `snowMode` aus ist, auch `active.*`.
2. **Snapshot** (Abend-Snapshot) zur `snapshotTime` (und bei `control.snapshotNow`): frischer Abruf, dann
   `frozen.tomorrow*` = Prognose für morgen, `frozen.snapshotAt` setzen. `frozen.today*` wird dabei
   NICHT verändert (nur der optionale Morgen-Snapshot, siehe 11). Schlägt der Abruf fehl: bis zu 3 Wiederholungen im Abstand von 5 Minuten, sonst
   die zuletzt erfolgreichen Live-Daten für morgen übernehmen und in `info.lastError` vermerken.
3. **Mitternacht (00:00 lokal)**: `frozen.today*` = bisheriges `frozen.tomorrow*`; `frozen.tomorrow*`
   leeren bis zum nächsten Snapshot. `frozen.todaySnapshotAt` = bisheriges `frozen.snapshotAt`.
4. **powerNow**: Alle 15 Minuten (zur Viertelstunde) aus der jeweiligen JSON-Reihe den Wert des aktuellen
   Slots setzen – für live, frozen und active. So entsteht in InfluxDB/Grafana die Kurve auch ohne
   Zukunftswerte. `powerNow` immer mit dem Zeitstempel des Slots schreiben (`ts` = Slot-Beginn), damit
   sich laufende Werte und vorab geschriebene Zukunftswerte in InfluxDB exakt überschreiben.
5. **snowMode-Wechsel**: `active.*` sofort aus der gewählten Quelle neu befüllen. Ab Phase 4 zusätzlich
   die Zukunftsreihe von `active.powerNow` neu in InfluxDB schreiben.
6. **Erster Start ohne Snapshot**: `frozen.today*` einmalig aus dem ersten Live-Abruf befüllen und das in
   `info.lastError` vermerken.
7. **Neustart**: Snapshot-Daten aus den eigenen Datenpunkten wiederherstellen, nicht neu abrufen.
   Ausnahme: Startet der Adapter nach der `snapshotTime` und es gibt keinen Snapshot für morgen, wird der
   Snapshot sofort nachgeholt.
8. **Nur heute und morgen werden eingefroren.** Für die Tage ab übermorgen (Zukunftsreihe in InfluxDB)
   kommen in `frozen` die Live-Werte, ebenso für morgen, solange `frozen.tomorrow` leer ist.
   **`active` übernimmt im snowMode nur `frozen.today`**; `active.tomorrow*` und die Zukunftsreihe von
   `active.powerNow` ab morgen zeigen immer die Live-Werte (morgen ist von den Echtzeit-Korrekturen noch nicht
   betroffen). `frozen.tomorrow*` behält den Abend-Snapshot (Wert fürs Batteriemanagement).
9. **`info.lastError`** wird nie geleert, nur durch neue Fehler/Hinweise überschrieben (Format
   `YYYY-MM-DD HH:MM: <Text>`, Lokalzeit). Ob gerade alles läuft, zeigt `info.connection`.
10. Zeitsteuerung mit `adapter.setTimeout`/`clearTimeout` (bzw. Scheduling, das beim `unload` sauber
   aufgeräumt wird). Keine hängenden Timer.
11. **Morgen-Snapshot** (optional, `morningSnapshot`) zur `morningTime`: frischer Abruf (ein Abruf von höchstens
   1 Minute vorher wird wiederverwendet), dann `frozen.today*` = Prognose für heute,
   `frozen.todaySnapshotAt` setzen. `frozen.tomorrow*` und `frozen.snapshotAt` bleiben unverändert. Bei Fehlern
   bis zu 3 Wiederholungen im Abstand von 5 Minuten, danach bleibt `frozen.today*` vom Vorabend (Hinweis in
   `info.lastError`). Wird nach einem Neustart nicht nachgeholt (Prognose könnte schon Schnee-Korrekturen
   enthalten).
12. **Nachtpause** (optional, `nightPause`): Live-Abrufe, die zwischen `snapshotTime` und `morningTime` fällig
   würden, werden auf `morningTime` verschoben. Snapshots, `control.snapshotNow` und der Abruf beim Start sind
   nicht betroffen. Ist `morningTime` ungültig oder nicht vor `snapshotTime`, bleiben Morgen-Snapshot und
   Nachtpause aus (Hinweis in `info.lastError`).

## Grafana / InfluxDB (Phase 4)

Vorhanden: InfluxDB 2. Bisher schreibt der Adapter pvforecast die Prognose für 7 Tage als Zukunftswerte in
den Datenpunkt `pvforecast.0.summary.power`. Unser Adapter macht es genauso, damit in Grafana nur der
Datenpunkt (Measurement) getauscht werden muss.

So macht es pvforecast (geprüft im Quellcode `main.js`, `addToInfluxDB`, github.com/iobroker-community-adapters/ioBroker.pvforecast):
- Pro Zeitpunkt ein Aufruf `sendToAsync(influxInstance, 'storeState', { id: '<namespace>.summary.power',
  state: { ts: <ms>, val: <Wert>, ack: true, from: 'system.adapter.<namespace>' } })`, kein `q`.
- Instanzname ohne Präfix wird zu `influxdb.<n>` ergänzt; leere Instanz → nichts schreiben.
- Alle Zeitpunkte der Prognose (bis 7 Tage), bei jeder Aktualisierung erneut (alle 15 min). Alte Werte
  werden nicht gelöscht, gleiche Zeitstempel überschreiben sich in InfluxDB.
- Logging muss für die ID nicht aktiviert sein (Doku ioBroker.influxdb: storeState-IDs werden nicht gegen die
  ioBroker-Datenbank geprüft). Kein `rules: true` verwenden (Fehler bei IDs ohne Logging-Einstellungen).
- Einheit: pvforecast schreibt standardmässig kW. Bei Roland ist „Watt statt kW“ (`watt_kw`) aktiv → **W**,
  passt zu unserem `powerNow` in W.

Umsetzung bei uns (wenn `writeFutureToInflux` aktiv und `influxInstance` gesetzt):
- Die komplette 15-Min-Reihe aller gelieferten Tage (bis 7) als Zukunftswerte schreiben, getrennt für
  `live.powerNow`, `frozen.powerNow` und `active.powerNow` (die gleichen IDs, die `powerNow` laufend schreibt).
  `frozen` = eingefroren für heute/morgen, Live-Werte ab übermorgen. `active` im snowMode = eingefroren für
  heute, Live-Werte ab morgen. In Grafana `pvforecast.0.summary.power`
  durch `pvnode-snow.0.active.powerNow` ersetzen.
- Zeitstempel = Slot-Beginn in ms (siehe Logik 4), damit laufende Werte die Zukunftswerte exakt überschreiben.
- Bei snowMode-Wechsel die Reihe von `active.powerNow` sofort neu schreiben.
- Vor der Umsetzung prüfen: Werden `ack`/`from`/`q` in InfluxDB 2 als Fields oder als Tags gespeichert?
  Als Tags würden abweichende Werte (z.B. `from`) eigene Serien erzeugen statt zu überschreiben, also
  `ack`/`from` identisch zu den laufenden `setState`-Werten halten.

## Phasen

1. **API-Client**: Funktion, die die Prognose abruft, Header ausliest und die Antwort in eine interne
   Struktur `{ computedAt, nextPollAt, days: { 'YYYY-MM-DD': { kwh, series: [{ts, w}] } } }` umwandelt.
   Mit Unit-Tests (Mocha, wie vom Template vorgesehen) anhand einer Beispielantwort in
   `test/fixtures/forecast.json` (ohne API-Key!).
2. **Live-Abruf + Datenpunkte** `info.*`, `live.*`, Admin-Konfiguration. Test mit dev-server.
3. **Snapshot, Mitternachtswechsel, snowMode, active.*, powerNow**. Zeitlogik mit Unit-Tests absichern
   (inkl. Sommer-/Winterzeitwechsel).
4. **InfluxDB-Zukunftswerte** für Grafana.
5. **Später (nicht jetzt umsetzen)**: `snowMode` automatisch über `include=weather`
   (`snow_water_equivalent`) vorschlagen; Strings einzeln; Restertrag heute.
