# Home Assistant screenshot and integration harness

The local harness runs the built card in a disposable Home Assistant Core container. It seeds predictable departures
entities for occupancy states and transport modes, then captures mobile and tablet screenshots in light and dark
appearance. It can also mount a local checkout of the Transport NSW integration so the card can be checked against
real entities.

## Requirements

- Docker Engine or Docker Desktop
- Node 22.13 or newer and `npm install`
- Chromium installed with `npm run ha:install-browser`

## Capture the fixture dashboard

```sh
npm run ha:install-browser
npm run ha:up
npm run ha:screenshots
```

The first start creates a local Home Assistant admin account and saves its generated credentials and access token in
`tests/home-assistant/data/.auth.json` with owner-only file permissions. The Home Assistant config, dashboard, and
auth data are ignored by Git. The test UI is available at <http://127.0.0.1:8123>.

The seeded sensors cover every normalized occupancy level; all vehicle modes supported by the card; eight train
carriages; and ferry deck details in the typed breakdown format. Screenshots include full, compact, and line layouts,
the train carriage and ferry deck popups, mobile and tablet widths, and light and dark appearance. Files and a manifest are written to
`artifacts/ha-screenshots/`.

The instance keeps its config between runs. `npm run ha:down` removes the test container, leaving its config in place.
`npm run ha:reset` removes the container and disposable local config, including the generated account. Use reset when
onboarding or test data gets stuck. Set `HA_HARNESS_PORT` if port 8123 is already in use.

## Test a real integration checkout

Point the harness at the integration's domain folder. The path should contain that integration's `manifest.json` and
Python module files. For the Transport NSW Timetables repository, use its `custom_components/transportnsw_timetables`
directory:

```sh
export HA_HARNESS_INTEGRATION_PATH=/absolute/path/to/custom_components/transportnsw_timetables
npm run ha:up
```

This mounts the integration read-only into the test instance. Add it through Home Assistant's normal integration
setup flow and enter any API credentials in the local test UI; they are saved only in the ignored harness data. To
show one of its sensors on a dedicated dashboard view and include it in screenshots, set the entity id when regenerating
the dashboard. Keep the integration path exported so the next `ha:up` recreates the container with the integration
still mounted:

```sh
export HA_HARNESS_LIVE_ENTITY=sensor.example_departures
npm run ha:dashboard
npm run ha:up
npm run ha:screenshots
```

The screenshot command checks that the selected entity exists and exposes `departures_version: 2` with a departures
list before capturing it. If the integration uses a different local checkout or entity id, change those environment
values. Do not put API keys or Home Assistant tokens in the repository.

## Change fixtures

Edit `tests/home-assistant/scenarios.json` to add occupancy and mode cases. The setup script generates upcoming
timestamps at runtime, so fixtures remain visible regardless of the date. The card's ordinary unit tests continue to
run separately with `npm test` or `npm run check`.
