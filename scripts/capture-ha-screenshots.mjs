import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = join(repoRoot, "tests/home-assistant/data");
const outputDir = join(repoRoot, "artifacts/ha-screenshots");
const authPath = join(dataDir, ".auth.json");
const baseUrl = (process.env.HA_HARNESS_URL ?? `http://127.0.0.1:${process.env.HA_HARNESS_PORT ?? "8123"}`).replace(/\/$/, "");
const profiles = [
    { id: "mobile-light", width: 390, height: 844, colorScheme: "light" },
    { id: "mobile-dark", width: 390, height: 844, colorScheme: "dark" },
    { id: "tablet-light", width: 1024, height: 768, colorScheme: "light" },
    { id: "tablet-dark", width: 1024, height: 768, colorScheme: "dark" },
];

async function logInIfNeeded(page, auth) {
    await page.goto(`${baseUrl}/departures-harness/full`, { waitUntil: "domcontentloaded" });
    const passwordInput = page.locator('input[type="password"]');
    await passwordInput.first().waitFor({ state: "visible", timeout: 30_000 });
    const usernameInput = page.locator('input[name="username"]');
    await usernameInput.fill(auth.username);
    await passwordInput.first().fill(auth.password);
    const submit = page.getByRole("button", { name: /log in|sign in/i });
    if (await submit.count()) {
        await submit.first().click();
    } else {
        await passwordInput.first().press("Enter");
    }
    await page.locator("departures-card ha-card").first().waitFor({ state: "visible", timeout: 90_000 });
}

async function goToView(page, path) {
    await page.goto(`${baseUrl}/departures-harness/${path}`, { waitUntil: "domcontentloaded" });
    await page.locator("departures-card ha-card").first().waitFor({ state: "visible", timeout: 90_000 });
    await page.evaluate(() => document.fonts.ready.then(() => true));
    await page.addStyleTag({
        content: "*,*::before,*::after{animation:none!important;transition:none!important;scroll-behavior:auto!important}",
    });
}

async function checkMobileCarriageRows(page) {
    const problems = await page.locator("departures-card").evaluate((card) => {
        const root = card.shadowRoot;
        if (!root) return ["card has no shadow root"];
        const failures = [];
        for (const indicator of root.querySelectorAll(".next .occupancy-carriage-indicator")) {
            const row = indicator.closest(".next");
            const metadata = indicator.closest(".meta");
            const countdown = row?.querySelector(".countdown");
            if (!row || !metadata || !countdown) continue;
            const indicatorBox = indicator.getBoundingClientRect();
            const metaBox = metadata.getBoundingClientRect();
            const timeBox = countdown.getBoundingClientRect();
            const icons = [...indicator.querySelectorAll(".occupancy-carriage-icon")];
            if (indicatorBox.right > timeBox.left + 0.5 || metaBox.right > timeBox.left + 0.5) {
                failures.push("train carriage occupancy overlaps the countdown");
            }
            const clipped = icons.filter((icon) => icon.getBoundingClientRect().right > indicatorBox.right + 0.5);
            if (clipped.length) {
                failures.push(
                    `${clipped.length}/${icons.length} train carriage icons are clipped (indicator ${indicatorBox.width.toFixed(1)}px; last icon ends ${(icons.at(-1)?.getBoundingClientRect().right ?? 0).toFixed(1)}px)`,
                );
            }
        }
        for (const details of root.querySelectorAll(".c-row-details")) {
            const indicator = details.querySelector(".occupancy-carriage-indicator");
            if (!indicator) continue;
            const detailBox = details.getBoundingClientRect();
            const indicatorBox = indicator.getBoundingClientRect();
            const icons = [...indicator.querySelectorAll(".occupancy-carriage-icon")];
            if (icons.some((icon) => icon.getBoundingClientRect().right > indicatorBox.right + 0.5)) {
                failures.push("one or more compact train carriage icons are clipped");
            }
            if (indicatorBox.right > detailBox.right + 0.5) {
                failures.push("compact train carriage occupancy overflows its row");
            }
        }
        return failures;
    });
    if (problems.length) {
        throw new Error(`Mobile carriage layout check failed: ${[...new Set(problems)].join("; ")}`);
    }
}

async function currentApiToken() {
    const current = JSON.parse(await readFile(authPath, "utf8"));
    const check = await fetch(`${baseUrl}/api/`, { headers: { Authorization: `Bearer ${current.access_token}` } });
    if (check.ok) {
        return current;
    }
    if (!current.refresh_token) {
        throw new Error("The saved Home Assistant session expired. Run `npm run ha:up` to renew it.");
    }

    const clientId = `${baseUrl}/`;
    const form = new URLSearchParams({ grant_type: "refresh_token", refresh_token: current.refresh_token, client_id: clientId });
    const response = await fetch(`${baseUrl}/auth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: form,
    });
    if (!response.ok) {
        throw new Error(`Could not refresh the Home Assistant session (${response.status}). Run npm run ha:up to reconnect it.`);
    }
    const tokens = await response.json();
    const updated = { ...current, access_token: tokens.access_token, refresh_token: tokens.refresh_token ?? current.refresh_token };
    await writeFile(authPath, `${JSON.stringify(updated, null, 2)}\n`, { mode: 0o600 });
    await chmod(authPath, 0o600);
    return updated;
}

async function checkLiveEntity(auth, entityId) {
    const response = await fetch(`${baseUrl}/api/states/${encodeURIComponent(entityId)}`, {
        headers: { Authorization: `Bearer ${auth.access_token}` },
    });
    if (!response.ok) {
        throw new Error(`Home Assistant cannot read ${entityId} (${response.status}). Check the entity id and integration setup.`);
    }
    const entity = await response.json();
    if (entity.attributes?.departures_version !== 2 || !Array.isArray(entity.attributes.departures)) {
        throw new Error(`${entityId} does not expose the departures format (departures_version: 2 and a departures list).`);
    }
    return entity.attributes.departures.length;
}

async function captureProfile(profile) {
    const context = await browser.newContext({
        viewport: { width: profile.width, height: profile.height },
        colorScheme: profile.colorScheme,
        deviceScaleFactor: profile.width < 500 ? 2 : 1,
        isMobile: profile.width < 500,
        hasTouch: true,
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await logInIfNeeded(page, auth);

    for (const [path, name] of [
        ["full", "full"],
        ["compact", "compact"],
        ["line", "line"],
        ["carriages", "carriages"],
        ["decks", "decks"],
    ]) {
        await goToView(page, path);
        if (profile.width < 500 && (path === "full" || path === "compact")) {
            await checkMobileCarriageRows(page);
        }
        const file = `${name}-${profile.id}.png`;
        if (path === "line") {
            await page.screenshot({ path: join(outputDir, file), fullPage: true, animations: "disabled" });
        } else {
            const card = page.locator("departures-card").first();
            const bounds = await card.boundingBox();
            if (bounds && bounds.y + bounds.height > profile.height - 100) {
                await page.setViewportSize({ width: profile.width, height: Math.ceil(bounds.y + bounds.height + 140) });
            }
            await card.screenshot({ path: join(outputDir, file), animations: "disabled" });
        }
        screenshots.push({ file, view: path, profile: profile.id });
    }

    const liveEntity = process.env.HA_HARNESS_LIVE_ENTITY;
    if (liveEntity) {
        await goToView(page, "live-integration");
        const file = `live-integration-${profile.id}.png`;
        await page
            .locator("departures-card")
            .first()
            .screenshot({ path: join(outputDir, file), animations: "disabled" });
        screenshots.push({ file, view: "live-integration", entity: liveEntity, profile: profile.id });
    }

    if (errors.length) {
        await context.close();
        throw new Error(`Home Assistant raised browser errors while capturing ${profile.id}:\n${errors.join("\n")}`);
    }
    await context.close();
}

let auth;
try {
    auth = await currentApiToken();
} catch (error) {
    if (error.code === "ENOENT") {
        throw new Error("No harness login found. Run `npm run ha:up` before capturing screenshots.", { cause: error });
    }
    throw error;
}
const liveEntity = process.env.HA_HARNESS_LIVE_ENTITY;
if (liveEntity) {
    const count = await checkLiveEntity(auth, liveEntity);
    console.log(`Verified ${liveEntity}: departures-format sensor with ${count} departure(s).`);
}
const screenshots = [];
const browser = await chromium.launch({ headless: true });
try {
    await mkdir(outputDir, { recursive: true });
    for (const profile of profiles) {
        await captureProfile(profile);
    }

    const context = await browser.newContext({ viewport: { width: 1024, height: 768 }, colorScheme: "light" });
    const page = await context.newPage();
    await logInIfNeeded(page, auth);
    await goToView(page, "carriages");
    await page.locator("departures-card button.next").first().click();
    await page.locator("departures-card .details[popover]:popover-open").waitFor({ state: "visible", timeout: 10_000 });
    const popupFile = "carriage-occupancy-popup-tablet-light.png";
    await page.screenshot({ path: join(outputDir, popupFile), fullPage: false, animations: "disabled" });
    screenshots.push({ file: popupFile, view: "carriages", profile: "tablet-light", detail: "per-carriage occupancy popup" });
    await context.close();

    const deckContext = await browser.newContext({ viewport: { width: 1024, height: 768 }, colorScheme: "light" });
    const deckPage = await deckContext.newPage();
    await logInIfNeeded(deckPage, auth);
    await goToView(deckPage, "decks");
    await deckPage.locator("departures-card button.next").first().click();
    await deckPage.locator("departures-card .details[popover]:popover-open").waitFor({ state: "visible", timeout: 10_000 });
    const deckPopupFile = "ferry-deck-occupancy-popup-tablet-light.png";
    await deckPage.screenshot({ path: join(outputDir, deckPopupFile), fullPage: false, animations: "disabled" });
    screenshots.push({ file: deckPopupFile, view: "decks", profile: "tablet-light", detail: "ferry deck occupancy popup" });
    await deckContext.close();

    await writeFile(join(outputDir, "manifest.json"), `${JSON.stringify(screenshots, null, 2)}\n`);
    console.log(`Saved ${screenshots.length} Home Assistant screenshots to artifacts/ha-screenshots.`);
} finally {
    await browser.close();
}
