import { test, expect, type Page } from "@playwright/test";
import { loginViaUi, registerViaUi, expectNoHorizontalOverflow, apiLogin, PB } from "./helpers";

async function persistedAuthToken(page: Page) {
  return page.evaluate(() => {
    const raw = localStorage.getItem("footfive_auth");
    if (!raw) return "";
    try {
      return String(JSON.parse(raw).token || "");
    } catch {
      return raw;
    }
  });
}

test.describe("auth", () => {
  test("login valid user and session survives refresh", async ({ page }) => {
    await loginViaUi(page, "e2e_user_a@test.local", "testpass99");
    await expect(page).not.toHaveURL(/\/login$/, { timeout: 20000 });
    await expectNoHorizontalOverflow(page);
    await page.reload();
    await expect(page).not.toHaveURL(/\/login$/);
  });

  test("one visible logout click stays logged out after reload and /my-team", async ({ page }) => {
    await loginViaUi(page, "e2e_user_a@test.local", "testpass99");
    await expect(page).toHaveURL(/\/live$/, { timeout: 20000 });
    const logout = page.getByRole("button", { name: "Log out", exact: true });
    await expect(logout).toHaveCount(1);
    await expect(logout).toBeVisible();
    expect(await persistedAuthToken(page)).not.toBe("");
    await logout.click();

    await expect(page).toHaveURL(/\/login$/);
    await expect(page.getByTestId("login-form")).toBeVisible();
    await expect(page.getByRole("button", { name: "Log out", exact: true })).toHaveCount(0);
    expect(await persistedAuthToken(page)).toBe("");

    await page.reload();
    await expect(page).toHaveURL(/\/login$/);
    await expect(page.getByTestId("login-form")).toBeVisible();
    await expect(page.getByRole("button", { name: "Log out", exact: true })).toHaveCount(0);
    expect(await persistedAuthToken(page)).toBe("");

    await page.goto("/my-team");
    await expect(page).toHaveURL(/\/login$/);
    await expect(page.getByTestId("login-form")).toBeVisible();
    await expect(page.getByRole("button", { name: "Log out", exact: true })).toHaveCount(0);
    expect(await persistedAuthToken(page)).toBe("");
  });

  test("another PocketBase app on the same origin cannot take over the session", async ({ page, context }) => {
    await loginViaUi(page, "e2e_user_a@test.local", "testpass99");
    await expect(page).toHaveURL(/\/live$/, { timeout: 20000 });
    const token = await persistedAuthToken(page);
    const other = await context.newPage();
    await other.goto("/assets/arena-bg.jpg"); // same origin, without our app
    await other.evaluate(() => localStorage.setItem("pocketbase_auth", JSON.stringify({ token: "x.y.z", record: { id: "someone-else" } })));
    await page.bringToFront();
    const ok = await page.waitForResponse((r) => r.url().endsWith("/api/footfive/live"), { timeout: 15000 });
    expect(ok.status()).toBe(200);
    expect(await persistedAuthToken(page)).toBe(token);
    await expect(page).toHaveURL(/\/live$/);
  });

  test("a session the server refuses mid-visit goes to the login page", async ({ page }) => {
    await loginViaUi(page, "e2e_user_a@test.local", "testpass99");
    await expect(page).toHaveURL(/\/live$/, { timeout: 20000 });
    await page.route("**/api/footfive/live", (r) => r.fulfill({ status: 401, json: { message: "The request requires valid record authorization token." } }));
    await expect(page).toHaveURL(/\/login$/, { timeout: 20000 });
    await expect(page.getByTestId("login-form")).toBeVisible();
    await page.unroute("**/api/footfive/live");
    await loginViaUi(page, "e2e_user_a@test.local", "testpass99");
    await expect(page).toHaveURL(/\/live$/, { timeout: 20000 });
  });

  test("reject invalid login", async ({ page }) => {
    await loginViaUi(page, "e2e_user_a@test.local", "wrong-password-xx");
    await expect(page.getByTestId("login-error")).toBeVisible({ timeout: 10000 });
  });

  test("disabled account cannot login via API", async ({ request }) => {
    const r = await apiLogin(request, "e2e_disabled@test.local", "testpass99");
    expect(r.ok).toBe(false);
  });

  test("register new user", async ({ page }) => {
    const email = `e2e_reg_${Date.now()}@test.local`;
    await registerViaUi(page, email, "testpass99", "NewReg");
    await page.waitForTimeout(1500);
    expect(page.url()).not.toMatch(/\/register$/);
  });

  test("normal user cannot open admin", async ({ page }) => {
    await loginViaUi(page, "e2e_user_a@test.local", "testpass99");
    await expect(page).not.toHaveURL(/\/login$/);
    await page.goto("/admin");
    // Admin gate blocks the normal user — accept current App.tsx gate copy
    // ("Administrator access required") plus legacy/API error phrasings.
    await expect(page.locator("body")).toContainText(
      /Admin only|administrator access|access required|denied|forbidden/i,
      { timeout: 15000 },
    );
  });

  test("admin can access console", async ({ page }) => {
    await loginViaUi(page, "e2e_admin@test.local", "adminpass99");
    await expect(page).not.toHaveURL(/\/login$/);
    await page.goto("/admin");
    await expect(page.locator("body")).toContainText(/Administration|System health|Users/i, {
      timeout: 20000,
    });
    await expect(page.getByTestId("admin-health")).toBeVisible({ timeout: 15000 });
    await expectNoHorizontalOverflow(page);
  });
});

test.describe("password change", () => {
  test("temp password forces change flow", async ({ page, request }) => {
    const admin = await apiLogin(request, "e2e_admin@test.local", "adminpass99");
    test.skip(!admin.ok, "admin not available");
    const email = `e2e_tmp_${Date.now()}@test.local`;
    const created = await request.post(`${PB}/api/footfive/admin/users`, {
      headers: { Authorization: admin.token },
      data: {
        email,
        password: "temppass99",
        display_name: "TempUser",
        reason: "e2e",
      },
    });
    expect(created.ok()).toBe(true);
    const { id } = await created.json();
    const reset = await request.post(`${PB}/api/footfive/admin/users/${id}/password`, {
      headers: { Authorization: admin.token },
      data: {
        password: "temppass99",
        mustChange: true,
        reason: "e2e force change",
      },
    });
    expect(reset.ok()).toBe(true);

    await loginViaUi(page, email, "temppass99");
    await expect(page).toHaveURL(/change-password/, { timeout: 15000 });
    await page.getByTestId("current-password").fill("temppass99");
    await page.getByTestId("new-password").fill("newpass99");
    await page.getByTestId("confirm-password").fill("newpass99");
    await page.getByTestId("change-password-submit").click();
    await expect(page).toHaveURL(/\/live$/, { timeout: 15000 });
  });
});
