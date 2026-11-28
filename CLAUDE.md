# Projekt: ioBroker-Adapter `pvnode-snow`

Eigener ioBroker-Adapter für PV-Prognosen von pvnode (API v2). Ziel: Die Prognose wird zu einem
konfigurierbaren Zeitpunkt (Standard 20:00) eingefroren, damit Echtzeit-Korrekturen von pvnode
(die Schnee auf den Modulen/am Boden fälschlich als Bewölkung interpretieren) die Tageskurve und den
Tagesertrag nicht mehr verschlechtern. Die Live-Werte bleiben zum Vergleich erhalten.

## Arbeitsweise (wichtig)

- Der Entwickler (Roland) ist Einsteiger in Adapter-Entwicklung und Claude Code. Erkläre kurz auf Deutsch,
  was du tust und warum, bevor du grössere Änderungen machst.
- Arbeite strikt phasenweise (siehe unten). Nach jeder Phase: zusammenfassen, wie man es testet, und auf
  Freigabe warten.
- Kleine, nachvollziehbare Commits mit deutschen Commit-Messages.
- Code und Code-Kommentare auf Englisch (ioBroker-Konvention). Admin-UI-Texte in Deutsch und Englisch.
- JavaScript (kein TypeScript), Node.js >= 20, keine unnötigen Abhängigkeiten. HTTP mit dem eingebauten
  `fetch` von Node.
- Der API-Key darf NIE im Code, in Tests, Logs oder Commits landen. Er gehört verschlüsselt in die
  Adapter-Konfiguration (`encryptedNative` + `protectedNative` in io-package.json).
- Wenn etwas in dieser Spezifikation unklar ist oder sich mit der echten API-Antwort widerspricht:
  nachfragen statt raten.

## pvnode API v2 (Stand Doku 11/2026)

- Base URL: `https://api.pvnode.com/v2`
- Auth: Header `Authorization: Bearer <API_KEY>`
- Endpoint: `GET /v2/forecast/{site_id}`
  - `forecast_days` (Horizont, max. 7, durch Plan begrenzt) – wir verwenden 2 (heute + morgen),
    konfigurierbar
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
| `siteId` | Text | `site_EXAMPLE` |
| `snapshotTime` | Uhrzeit HH:MM | `20:00` |
| `forecastDays` | Zahl 1–7 | `2` |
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
│   ├── todayJson, tomorrowJson     (string, JSON-Array [{ts, w}] im 15-Min-Raster)
├── frozen.                  ← nur beim Snapshot bzw. um Mitternacht
│   ├── snapshotAt                  (string, Zeitpunkt des Snapshots)
│   ├── todayKwh, tomorrowKwh       (number, kWh)  ← tomorrowKwh um 20:00 ist der Wert fürs Batteriemanagement
│   ├── powerNow                    (number, W)
│   ├── todayJson, tomorrowJson     (string)
└── active.                  ← snowMode ? frozen : live
    ├── todayKwh, tomorrowKwh, powerNow, todayJson, tomorrowJson
```

Alle Werte mit `ack: true`, korrekten Rollen (`value.power`, `value.energy`, `json`, `switch`, `button`)
und Einheiten.

## Logik

1. **Live-Abruf**: Beim Start und danach jeweils zu `next_poll_at` (frühestens nach `minPollMinutes`).
   Schreibt `live.*`. Wenn `snowMode` aus ist, auch `active.*`.
2. **Snapshot** zur `snapshotTime` (und bei `control.snapshotNow`): frischer Abruf, dann
   `frozen.tomorrow*` = Prognose für morgen, `frozen.snapshotAt` setzen. `frozen.today*` wird dabei
   NICHT verändert. Schlägt der Abruf fehl: bis zu 3 Wiederholungen im Abstand von 5 Minuten, sonst
   die zuletzt erfolgreichen Live-Daten für morgen übernehmen und in `info.lastError` vermerken.
3. **Mitternacht (00:00 lokal)**: `frozen.today*` = bisheriges `frozen.tomorrow*`; `frozen.tomorrow*`
   leeren bis zum nächsten Snapshot.
4. **powerNow**: Alle 15 Minuten (zur Viertelstunde) aus der jeweiligen JSON-Reihe den Wert des aktuellen
   Slots setzen – für live, frozen und active. So entsteht in InfluxDB/Grafana die Kurve auch ohne
   Zukunftswerte.
5. **snowMode-Wechsel**: `active.*` sofort aus der gewählten Quelle neu befüllen.
6. **Erster Start ohne Snapshot**: `frozen.today*` einmalig aus dem ersten Live-Abruf befüllen und das in
   `info.lastError` vermerken.
7. **Neustart**: Snapshot-Daten aus den eigenen Datenpunkten wiederherstellen, nicht neu abrufen.
8. Zeitsteuerung mit `adapter.setTimeout`/`clearTimeout` (bzw. Scheduling, das beim `unload` sauber
   aufgeräumt wird). Keine hängenden Timer.

## Grafana / InfluxDB (Phase 4)

Wenn `writeFutureToInflux` aktiv ist: die komplette 15-Min-Reihe (heute + morgen) als Zeitreihe mit
Zukunfts-Zeitstempeln via `sendTo(influxInstance, 'storeState', …)` in InfluxDB schreiben – getrennt für
`live.powerNow` und `frozen.powerNow`. Gleiche Zeitstempel überschreiben sich in InfluxDB, Wiederholungen
sind also unproblematisch. Das genaue Nachrichtenformat und die Voraussetzungen (z.B. ob Logging für den
Datenpunkt aktiviert sein muss) in der Doku des ioBroker.influxdb-Adapters prüfen, bevor du es umsetzt.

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
