import { expect, test } from "@playwright/test";

test("Einstellungen: ein ungültiges Feld in einem anderen Tab hält das Speichern nicht stumm auf", async ({ page }) => {
  await page.goto("/settings?tab=notifications");
  await page.getByLabel("Öffentliche Adresse von namarr").fill("namarr.local");
  await page.getByRole("tab", { name: "Metadaten" }).click();
  await page.getByRole("button", { name: "Speichern" }).click();
  // The browser refuses the address; the tab that holds it opens so the field and its message can be seen.
  await expect(page.getByRole("tab", { name: "Benachrichtigungen" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByLabel("Öffentliche Adresse von namarr")).toBeVisible();
  await expect(page.getByText("Gespeichert.")).toHaveCount(0);
});

test("Seerr: Felder und Teststatus sind auf Deutsch und Englisch per Tastatur erreichbar", async ({ page }) => {
  await page.goto("/settings");
  const panel = page.getByTestId("seerr-settings");
  await expect(panel).toBeVisible();
  await expect(page.locator('button[aria-controls="seerr-settings-content"]')).toHaveCount(0);
  await expect(panel.getByTestId("seerr-compact-controls")).toBeVisible();
  await page.setViewportSize({ width: 375, height: 812 });
  const controls = panel.getByTestId("seerr-compact-controls");
  expect(await controls.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await expect(panel.getByText("Noch nicht getestet.")).toBeVisible();
  await expect(panel.getByLabel("Seerr-IP/URL")).toBeVisible();
  await expect(panel.getByLabel("Seerr-API-Token")).toBeVisible();
  await expect(panel.locator('input[type="url"]')).toHaveCount(1);
  await expect(panel.locator('input[type="password"]')).toHaveCount(1);

  const germanTest = panel.getByRole("button", { name: "Seerr-Verbindung testen" });
  await germanTest.focus();
  await page.keyboard.press("Enter");
  const germanStatus = panel.getByRole("status", { name: "Status des Seerr-Verbindungstests" });
  await expect(germanStatus).toContainText("Seerr ist nicht konfiguriert");
  expect(await germanStatus.evaluate((el) => el.clientHeight)).toBeGreaterThan(10);

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.locator('button[lang="en"]:visible').first().click();
  await expect(page.locator('button[aria-controls="seerr-settings-content"]')).toHaveCount(0);
  await expect(panel.getByText("Not tested yet.")).toBeVisible();
  await expect(panel.getByLabel("Seerr IP/URL")).toBeVisible();
  await expect(panel.getByLabel("Seerr API token")).toBeVisible();
  await expect(panel.locator('input[type="url"]')).toHaveCount(1);
  await expect(panel.locator('input[type="password"]')).toHaveCount(1);
  const englishTest = panel.getByRole("button", { name: "Test Seerr connection" });
  await englishTest.focus();
  await page.keyboard.press("Enter");
  await expect(panel.getByRole("status", { name: "Seerr connection test status" })).toContainText("Seerr is not configured");
});

test("Seerr: Adresse und Token bleiben nach dem Neuladen gespeichert, der Schlüssel bleibt verborgen", async ({ page }) => {
  await page.goto("/settings");
  const panel = page.getByTestId("seerr-settings");
  const token = "w7-settings-secret-token";
  await panel.getByLabel("Seerr-IP/URL").fill("namarr.local");
  await page.getByRole("button", { name: "Speichern" }).click();
  await expect(page.getByText("Gespeichert.")).toHaveCount(0);

  await panel.getByLabel("Seerr-IP/URL").fill("https://seerr.example.test/base");
  await panel.getByLabel("Seerr-API-Token").fill(token);
  await page.getByRole("button", { name: "Speichern" }).click();
  await expect(page.getByText("Gespeichert.")).toBeVisible();

  await page.reload();
  const saved = page.getByTestId("seerr-settings");
  await expect(saved.getByLabel("Seerr-IP/URL")).toHaveValue("https://seerr.example.test/base");
  await expect(saved.getByLabel("Seerr-API-Token")).toHaveValue("");
  await expect(saved.getByTestId("seerr-stored-token")).toBeVisible();
  await expect(saved.getByTestId("seerr-stored-token")).not.toContainText(token);
  expect(await page.locator("body").textContent()).not.toContain(token);
  await saved.getByLabel("Seerr-IP/URL").clear();
  await saved.getByLabel("Seerr-API-Token").fill("-");
  await page.getByRole("button", { name: "Speichern" }).click();
  await expect(page.getByText("Gespeichert.")).toBeVisible();
  await page.reload();
  await expect(saved.getByLabel("Seerr-IP/URL")).toHaveValue("");
  await expect(saved.getByTestId("seerr-stored-token")).toHaveCount(0);
});

test("Die Filmauswahl enthält keine reinen Serienquellen", async ({ page }) => {
  await page.goto("/settings");
  const options = async (selector: string) => page.locator(selector).evaluateAll((nodes) => nodes.map((node) => node.textContent?.trim()));
  expect(await options("#s-series option")).toEqual(expect.arrayContaining(["TMDB", "TheTVDB", "TVmaze", "AniDB", "Seerr"]));
  expect(await options("#s-movies option")).toEqual(["TMDB", "TheTVDB", "Seerr"]);
});

test("Ein leeres Feld behält den TMDB-Schlüssel, ein Bindestrich löscht ihn", async ({ page }) => {
  await page.goto("/settings");
  const key = page.locator("#s-key");
  const field = key.locator("..");
  const save = page.getByRole("button", { name: "Speichern" });
  await key.fill("secret-key-123");
  await save.click();
  await expect(page.getByText("Gespeichert.").first()).toBeVisible();
  await page.reload();
  await expect(field.getByText(/Gespeichert:/).first()).toBeVisible();

  await key.fill("");
  await save.click();
  await expect(page.getByText("Gespeichert.").first()).toBeVisible();
  await page.reload();
  await expect(field.getByText(/Gespeichert:/).first()).toBeVisible();

  await key.fill("-");
  await save.click();
  await expect(page.getByText("Gespeichert.").first()).toBeVisible();
  await page.reload();
  await expect(field.getByText(/Gespeichert:/)).toHaveCount(0);
});

test("Eine Seerr-Adresse mit eingebettetem Token wird abgelehnt und bleibt nach dem Neuladen verborgen", async ({ page }) => {
  await page.goto("/settings");
  const panel = page.getByTestId("seerr-settings");
  const token = "w7-projection-secret";
  await panel.getByLabel("Seerr-IP/URL").fill("https://seerr.example.test/base");
  await panel.getByLabel("Seerr-API-Token").fill(token);
  await page.getByRole("button", { name: "Speichern" }).click();
  await expect(page.getByText("Gespeichert.").first()).toBeVisible();
  await page.reload();

  const saved = page.getByTestId("seerr-settings");
  await saved.getByLabel("Seerr-IP/URL").fill(`https://seerr.example.test/${token}`);
  await page.getByRole("button", { name: "Speichern" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Seerr-Adresse ist ungültig" })).toBeVisible();
  await page.reload();

  const reloaded = page.getByTestId("seerr-settings");
  await expect(reloaded.getByLabel("Seerr-IP/URL")).toHaveValue("https://seerr.example.test/base");
  expect(await page.locator("body").textContent()).not.toContain(token);
  expect(await reloaded.getByLabel("Seerr-IP/URL").inputValue()).not.toContain(token);
});

test("Seerr: Ein laufender Test passt aufs Handy und seine Antwort gilt nur bis zur nächsten Eingabe", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 812 });
  await page.goto("/settings");
  const panel = page.getByTestId("seerr-settings");
  const controls = panel.getByTestId("seerr-compact-controls");
  const status = panel.getByRole("status");
  const pending = Promise.withResolvers<void>();
  await page.route("**/_serverFn/**", async (route) => {
    if (route.request().method() === "POST") await pending.promise;
    await route.continue();
  });
  const reply = page.waitForResponse((response) => response.request().method() === "POST" && response.url().includes("/_serverFn/"));
  await panel.getByRole("button", { name: "Seerr-Verbindung testen" }).click();
  await expect(status).toContainText("werden getestet");
  expect.soft(await controls.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await panel.getByLabel("Seerr-IP/URL").fill("https://seerr.example.test");
  pending.resolve();
  await (await reply).finished();
  await page.waitForLoadState("networkidle");
  await expect(status).toContainText("Änderungen speichern");
});
