// Browser smoke tests: the app loads from the binary without errors, every view has a URL, and
// unknown URLs 404. (Live trains need Trafikverket, so they aren't checked here.)
import { expect, test } from "@playwright/test";

test("map loads without errors", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Tuff" })).toBeVisible();
  await expect(page.getByRole("application", { name: "Karta" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Tåg i trafik" })).toBeVisible();
  expect(errors).toEqual([]);
});

async function mockClipboard(page: import("@playwright/test").Page) {
  await page.addInitScript(() => {
    (window as unknown as { __copied: string[] }).__copied = [];
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (text: string) => {
          (window as unknown as { __copied: string[] }).__copied.push(text);
        },
      },
      configurable: true,
    });
  });
}

test("a train has its own URL and shareable direct link", async ({ page }) => {
  await mockClipboard(page);
  await page.goto("/tag/538?visa=gods");
  await expect(page).toHaveTitle(/Tåg 538/);
  const card = page.getByRole("region", { name: "Tåg 538" });
  await expect(card).toBeVisible();
  // sharing copies a clean direct link without unrelated list filters
  await card.getByRole("button", { name: "Dela länk" }).first().click();
  await expect(page.getByRole("status")).toHaveText("Länken är kopierad");
  const copied = await page.evaluate(() => (window as unknown as { __copied: string[] }).__copied);
  expect(copied.map(u => new URL(u).pathname + new URL(u).search)).toEqual(["/tag/538"]);
  // closing it goes back to the map, which stays where it was
  await card.getByRole("button", { name: "Stäng" }).click();
  await expect(page).toHaveURL("/?visa=gods");
  await expect(page.getByRole("application", { name: "Karta" })).toBeVisible();
});

test("a station has its own URL, tab state and direct link", async ({ page }) => {
  await mockClipboard(page);
  await page.goto("/station/Cst?visa=gods&tab=ankomster");
  const board = page.getByRole("region", { name: /^Station/ });
  await expect(board.getByRole("tab", { name: "Ankomster" })).toHaveAttribute("aria-selected", "true");
  // sharing keeps the selected tab (?tab=ankomster) and strips list filters (?visa=gods)
  await board.getByRole("button", { name: "Dela länk" }).click();
  await expect(page.getByRole("status")).toHaveText("Länken är kopierad");
  const copied = await page.evaluate(() => (window as unknown as { __copied: string[] }).__copied);
  expect(copied.map(u => new URL(u).pathname + new URL(u).search)).toEqual(["/station/Cst?tab=ankomster"]);
  await board.getByRole("tab", { name: "Avgångar" }).click();
  await expect(page).toHaveURL("/station/Cst?visa=gods");
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL("/?visa=gods");
});

test("a disruption has its own URL and direct link", async ({ page }) => {
  await mockClipboard(page);
  await page.goto("/storning/O261229-001?visa=gods");
  await expect(page).toHaveTitle(/Störning/);
  const card = page.getByRole("region", { name: /^Störning/ });
  await expect(card).toBeVisible();
  await card.getByRole("button", { name: "Dela länk" }).first().click();
  await expect(page.getByRole("status")).toHaveText("Länken är kopierad");
  const copied = await page.evaluate(() => (window as unknown as { __copied: string[] }).__copied);
  expect(copied.map(u => new URL(u).pathname + new URL(u).search)).toEqual(["/storning/O261229-001"]);
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL("/?visa=gods");
});

test("filters and sorting live in the URL", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("tab", { name: /Godståg/ }).click();
  await expect(page).toHaveURL("/?visa=gods");
  const sorting = page.getByRole("group", { name: "Sortering" });
  await sorting.getByRole("button", { name: "Mest sena" }).click();
  await expect(page).toHaveURL("/?visa=gods&sort=sena");
  // ...and are read from it
  await page.goto("/?visa=person&sort=snabbast");
  await expect(page.getByRole("tab", { name: /Persontåg/ })).toHaveAttribute("aria-selected", "true");
  await expect(sorting.getByRole("button", { name: "Snabbast" })).toHaveAttribute("aria-pressed", "true");
});

test("search: / focuses it, and any train number can be looked up", async ({ page }) => {
  await page.goto("/?visa=gods");   // a search looks past the filters
  await page.getByRole("heading", { name: "Tuff" }).waitFor();
  await page.keyboard.press("/");
  const search = page.getByRole("combobox", { name: /Sök/ });
  await expect(search).toBeFocused();
  await page.keyboard.type("538");
  await expect(page.getByRole("option", { name: /538/ })).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL("/tag/538?visa=gods");
});

test("the theme button switches light and dark, and the choice is kept", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/");
  const html = page.locator("html");
  await expect(html).toHaveAttribute("data-theme", "light");
  await page.getByRole("button", { name: "Tema: följer systemet" }).click();
  await expect(html).toHaveAttribute("data-theme", "dark");
  await expect(page.getByRole("status")).toHaveText("Mörkt tema");
  await page.reload();
  await expect(html).toHaveAttribute("data-theme", "dark");
  await page.getByRole("button", { name: "Tema: mörkt" }).click();
  await expect(html).toHaveAttribute("data-theme", "light");
  // the third press hands it back to the system
  await page.getByRole("button", { name: "Tema: ljust" }).click();
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(html).toHaveAttribute("data-theme", "dark");
});

test("unknown URL shows the not-found page", async ({ page }) => {
  await page.goto("/this/does/not/exist");
  await expect(page.getByRole("heading", { name: "Hittades inte" })).toBeVisible();
});

test("api health", async ({ request }) => {
  expect((await request.get("/readyz")).ok()).toBe(true);
});
