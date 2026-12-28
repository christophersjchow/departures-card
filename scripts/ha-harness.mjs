import { createHash, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { access, chmod, copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const harnessDir = join(repoRoot, "tests/home-assistant");
const dataDir = join(harnessDir, "data");
const authPath = join(dataDir, ".auth.json");
const baseUrl = (process.env.HA_HARNESS_URL ?? `http://127.0.0.1:${process.env.HA_HARNESS_PORT ?? "8123"}`).replace(/\/$/, "");
const clientId = `${baseUrl}/`;
const scenarios = JSON.parse(await readFile(join(harnessDir, "scenarios.json"), "utf8"));

function composeArgs() {
    const args = ["compose", "-f", join(harnessDir, "compose.yaml")];
    if (process.env.HA_HARNESS_INTEGRATION_PATH) {
        args.push("-f", join(harnessDir, "compose.integration.yaml"));
    }
    return args;
}

function run(command, args) {
    const result = spawnSync(command, args, { cwd: repoRoot, stdio: "inherit", env: process.env });
    if (result.error) {
        throw result.error;
    }
    if (result.status !== 0) {
        throw new Error(`${command} exited with status ${result.status}`);
    }
}

function entityId(scenario) {
    return `sensor.harness_${scenario.id.replaceAll("-", "_")}`;
}

function makeCard(layout, entities, title, extra = {}) {
    return {
        type: "custom:departures-card",
        title,
        entities,
        layout,
        departures: 2,
        ...extra,
    };
}

export async function writeDashboard() {
    const entities = scenarios.map(entityId);
    const views = [
        {
            title: "Full",
            path: "full",
            cards: [makeCard("full", entities, "Occupancy • All source states", { destination: "own_line" })],
        },
        {
            title: "Compact",
            path: "compact",
            cards: [makeCard("compact", entities, "Compact • All modes")],
        },
        {
            title: "Line",
            path: "line",
            cards: scenarios.map((scenario) => makeCard("line", [entityId(scenario)], scenario.name)),
        },
        {
            title: "Carriages",
            path: "carriages",
            cards: [makeCard("full", ["sensor.harness_many_seats"], "Train • Per-carriage detail")],
        },
        {
            title: "Decks",
            path: "decks",
            cards: [makeCard("full", ["sensor.harness_full"], "Ferry • Deck detail")],
        },
    ];

    const liveEntity = process.env.HA_HARNESS_LIVE_ENTITY;
    if (liveEntity) {
        views.push({
            title: "Live integration",
            path: "live-integration",
            cards: [makeCard("full", [liveEntity], "Live integration entity", { destination: "own_line" })],
        });
    }

    const dashboard = {
        title: "Departures Card Harness",
        views,
    };
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(dataDir, "departures-harness.yaml"), `${JSON.stringify(dashboard, null, 2)}\n`);
}

function fixtureState(scenario, index, now) {
    const offsetMinutes = 5 + index * 2;
    const scheduled = new Date(now + (offsetMinutes - 1) * 60_000).toISOString();
    const estimated = new Date(now + offsetMinutes * 60_000).toISOString();
    const next = {
        id: `harness:${scenario.id}:next`,
        line: scenario.mode === "train" ? "T9" : `${index + 1}`,
        mode: scenario.mode,
        headsign: "City Centre",
        scheduled,
        estimated,
        realtime: true,
        platform: scenario.mode === "train" ? "3" : undefined,
        occupancy: scenario.occupancy,
        occupancy_breakdowns: scenario.occupancy_breakdowns,
    };
    const laterAt = new Date(now + (offsetMinutes + 8) * 60_000).toISOString();
    const later = {
        id: `harness:${scenario.id}:later`,
        line: scenario.mode === "train" ? "T9" : `${index + 1}B`,
        mode: scenario.mode,
        headsign: "Harbour Loop",
        scheduled: laterAt,
        estimated: laterAt,
        occupancy: scenario.occupancy,
    };
    const departure = (item) => Object.fromEntries(Object.entries(item).filter(([, value]) => value !== undefined));

    return {
        state: estimated,
        attributes: {
            friendly_name: `${scenario.name} • ${scenario.mode}`,
            device_class: "timestamp",
            departures_version: 2,
            stop_name: `${scenario.mode} test stop`,
            stop_code: `H${String(index + 1).padStart(2, "0")}`,
            attribution: "Local Home Assistant harness fixture",
            departures: [departure(next), departure(later)],
        },
    };
}

async function request(path, options = {}) {
    return fetch(`${baseUrl}${path}`, options);
}

async function waitForHomeAssistant() {
    const deadline = Date.now() + 5 * 60_000;
    while (Date.now() < deadline) {
        try {
            const response = await request("/manifest.json");
            if (response.ok) {
                return;
            }
        } catch {
            // The container is still starting.
        }
        await new Promise((resolveWait) => setTimeout(resolveWait, 2_000));
    }
    throw new Error(`Home Assistant did not become ready at ${baseUrl} within five minutes`);
}

async function readSavedAuth() {
    try {
        return JSON.parse(await readFile(authPath, "utf8"));
    } catch {
        return undefined;
    }
}

async function saveAuth(auth) {
    await writeFile(authPath, `${JSON.stringify(auth, null, 2)}\n`, { mode: 0o600 });
    await chmod(authPath, 0o600);
}

async function finishOnboarding(auth) {
    const status = await request("/api/onboarding");
    if (!status.ok) {
        return;
    }
    const steps = await status.json();
    for (const step of ["core_config", "analytics", "integration"]) {
        if (steps.find((item) => item.step === step)?.done) {
            continue;
        }
        const headers = { Authorization: `Bearer ${auth.access_token}` };
        const response = await request(`/api/onboarding/${step}`, {
            method: "POST",
            headers: step === "integration" ? { ...headers, "Content-Type": "application/json" } : headers,
            body: step === "integration" ? JSON.stringify({ client_id: clientId, redirect_uri: clientId }) : undefined,
        });
        if (response.ok) {
            continue;
        }

        const after = await request("/api/onboarding");
        const afterSteps = after.ok ? await after.json() : [];
        if (!afterSteps.find((item) => item.step === step)?.done) {
            throw new Error(`Could not complete Home Assistant onboarding step ${step} (${response.status}): ${await response.text()}`);
        }
    }
}

async function ensureAuth() {
    const saved = await readSavedAuth();
    if (saved?.access_token) {
        const check = await request("/api/", { headers: { Authorization: `Bearer ${saved.access_token}` } });
        if (check.ok) {
            await finishOnboarding(saved);
            return saved;
        }
    }
    if (saved?.refresh_token) {
        const form = new URLSearchParams({ grant_type: "refresh_token", refresh_token: saved.refresh_token, client_id: clientId });
        const refreshed = await request("/auth/token", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: form,
        });
        if (refreshed.ok) {
            const tokens = await refreshed.json();
            const auth = { ...saved, access_token: tokens.access_token, refresh_token: tokens.refresh_token ?? saved.refresh_token };
            await saveAuth(auth);
            await finishOnboarding(auth);
            return auth;
        }
    }

    const onboardingStatus = await request("/api/onboarding");
    if (!onboardingStatus.ok) {
        throw new Error(
            "Home Assistant has already been set up but the harness has no working local login. Run `npm run ha:reset` to recreate the disposable instance.",
        );
    }
    const steps = await onboardingStatus.json();
    if (steps.some((step) => step.done)) {
        throw new Error("The Home Assistant instance is partially configured. Run `npm run ha:reset` to recreate the disposable instance.");
    }

    const username = "departures_harness";
    const password = randomBytes(24).toString("base64url");
    const created = await request("/api/onboarding/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Departures Card Harness", username, password, client_id: clientId, language: "en" }),
    });
    if (!created.ok) {
        throw new Error(`Could not create the local Home Assistant test user (${created.status}): ${await created.text()}`);
    }
    const { auth_code: authCode } = await created.json();
    const form = new URLSearchParams({ grant_type: "authorization_code", code: authCode, client_id: clientId });
    const tokenResponse = await request("/auth/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: form,
    });
    if (!tokenResponse.ok) {
        throw new Error(`Could not get a local Home Assistant access token (${tokenResponse.status}): ${await tokenResponse.text()}`);
    }
    const tokens = await tokenResponse.json();
    const auth = { username, password, access_token: tokens.access_token, refresh_token: tokens.refresh_token };
    await saveAuth(auth);
    await finishOnboarding(auth);
    return auth;
}

async function seedEntities(auth) {
    const now = Date.now();
    for (const [index, scenario] of scenarios.entries()) {
        const state = fixtureState(scenario, index, now);
        const response = await request(`/api/states/${entityId(scenario)}`, {
            method: "POST",
            headers: { Authorization: `Bearer ${auth.access_token}`, "Content-Type": "application/json" },
            body: JSON.stringify(state),
        });
        if (!response.ok) {
            throw new Error(`Could not seed ${entityId(scenario)} (${response.status}): ${await response.text()}`);
        }
    }
}

async function start() {
    if (process.env.HA_HARNESS_INTEGRATION_PATH) {
        await access(process.env.HA_HARNESS_INTEGRATION_PATH);
    }
    run("npm", ["run", "build"]);
    await writeDashboard();
    const bundlePath = join(repoRoot, "dist/departures-card.js");
    const bundle = await readFile(bundlePath);
    const buildHash = createHash("sha256").update(bundle).digest("hex").slice(0, 12);
    const configTemplate = await readFile(join(harnessDir, "configuration.yaml"), "utf8");
    await writeFile(join(dataDir, "configuration.yaml"), configTemplate.replace("__CARD_BUILD_HASH__", buildHash));
    const wwwDir = join(dataDir, "www");
    await mkdir(wwwDir, { recursive: true });
    await copyFile(bundlePath, join(wwwDir, "departures-card.js"));
    run("docker", [...composeArgs(), "up", "-d", "--force-recreate"]);
    await waitForHomeAssistant();
    const auth = await ensureAuth();
    await seedEntities(auth);
    console.log(`Home Assistant harness is ready at ${baseUrl}. Seeded ${scenarios.length} departures entities.`);
    if (process.env.HA_HARNESS_LIVE_ENTITY) {
        console.log(`A live integration view was added for ${process.env.HA_HARNESS_LIVE_ENTITY}.`);
    }
}

async function main() {
    const command = process.argv[2] ?? "help";
    if (command === "up") {
        await start();
    } else if (command === "dashboard") {
        await writeDashboard();
        console.log("Generated the Home Assistant test dashboard in tests/home-assistant/data/departures-harness.yaml.");
    } else if (command === "down") {
        run("docker", [...composeArgs(), "down"]);
    } else if (command === "reset") {
        run("docker", [...composeArgs(), "down"]);
        await rm(dataDir, { recursive: true, force: true });
        console.log("Removed the disposable Home Assistant harness data.");
    } else {
        console.log("Usage: npm run ha:up | ha:dashboard | ha:down | ha:reset");
    }
}

await main();
