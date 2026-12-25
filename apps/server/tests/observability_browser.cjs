// Invoked by observability_live.py with a disposable, seeded SQL session over stdin.
const { chromium } = require("../../web/astryx/node_modules/@playwright/test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const [url, session, csrf] = JSON.parse(fs.readFileSync(0, "utf8"));
assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
const routes = {
  overview: "GetOverview", endpoints: "ListEndpoints", traces: "ListTraces", logs: "ListLogs",
  postgres: "GetDependency", redis: "GetDependency", incidents: "ListIncidents", alerts: "ListAlertRules",
};
async function exercise(browser, width) {
  const context = await browser.newContext({ viewport: {width, height: 960} });
  try {
    await context.addCookies([
      { name: "wb_session", value: session, httpOnly: true, url },
      { name: "XSRF-TOKEN", value: csrf, url },
    ]);
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const failures = [];
    page.on("pageerror", () => failures.push("script error"));
    page.on("response", res => {
      if (res.url().includes("/ObservabilityService/") && !res.ok())
        failures.push(res.url().split("/").pop().split("?")[0] + " " + res.status());
    });
    const button = name => page.getByRole("button", { name, exact: true }).first();
    const ready = method => page.waitForResponse(r => r.url().endsWith("/" + method));
    const name = "Browser " + width;
    for (const [route, method] of Object.entries(routes)) {
      console.log(width, route);
      const [response] = await Promise.all([ready(method), page.goto(url + "/admin/monitor/" + route)]);
      assert.equal(response.status(), 200, method);
      await page.locator(".mon-title h1").waitFor();
      await page.waitForLoadState("networkidle");
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), route + " overflow");
      if (route === "overview" || route === "endpoints") {
        const panel = page.locator(".mon-panel").filter({ has: page.getByRole("table", { name: "接口排行" }) });
        const userRow = panel.getByRole("row").filter({ has: button("IamService/ListUsers") });
        // Navigation itself emits session and menu calls. Traceway can expose
        // their counts before it flushes their histograms. The seeded request
        // must stay readable even then, and the notice must clear after ingest.
        for (let attempt = 0; ; attempt++) {
          await userRow.waitFor();
          assert.match(await userRow.locator('td[data-label="P95"]').innerText(), /\d ms/);
          if (!await panel.getByText(/仅返回部分数据/).count()) break;
          assert.ok(attempt < 4, route + " ranking still partial after ingestion");
          assert.ok((await panel.locator('td[data-label="P95"]').allInnerTexts()).includes("—"));
          await page.waitForTimeout(4000);
          const [updated] = await Promise.all([ready("ListEndpoints"), button("刷新").click()]);
          assert.equal(updated.status(), 200);
          await page.waitForLoadState("networkidle");
        }
      }
      if (route === "overview") {
        await page.locator(".wb-monitor").getByText(/P95/).first().waitFor();
        const chart = page.locator(".wb-monitor details").filter({hasText:/查看.+数据/}).first();
        const summary = chart.locator("summary");
        await summary.press("Enter");
        await chart.locator("table tbody tr").first().waitFor();
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
          "expanded chart overflow");
        await summary.press("Enter");
        if (process.env.WEARBASE_MONITOR_CAPTURE === "1")
          await page.screenshot({ path: "overview-" + width + ".png", fullPage: true });
      }
      if (route === "endpoints") {
        await Promise.all([ready("GetEndpoint"), button("IamService/ListUsers").click()]);
        await button("接口列表").click();
      }
      if (route === "traces") {
        await button("查看详情").click();
        await button("关联日志").waitFor();
        if (process.env.WEARBASE_MONITOR_CAPTURE === "1")
          await page.screenshot({path:"trace-" + width + ".png", fullPage:true});
        await button("关联日志").click();
        await button("返回调用链").click();
        await button("返回列表").click();
      }
      if (route === "logs") {
        await button("查看详情").click();
        await button("查看调用链").waitFor();
      }
      if (route === "alerts") {
        await button("新建规则").click();
        await page.locator('input[name="name"]').fill(name);
        await page.locator('input[name="threshold"]').fill("500");
        await button("试算并复核").click();
        await button("确认保存").click();
        const row = page.locator("tr").filter({hasText:name});
        for (const action of ["启用", "停用"]) {
          await row.getByRole("button", { name:action, exact:true }).click();
          await button("试算并复核").click();
          await button("确认" + action + "规则").click();
        }
        await row.getByRole("button", {name:"启用", exact:true}).waitFor();
        await button("告警历史").click();
        await page.locator("tr").filter({hasText:name}).first().waitFor();
        if (process.env.WEARBASE_MONITOR_CAPTURE === "1")
          await page.screenshot({path:"history-" + width + ".png", fullPage:true});
      }
      assert.deepEqual(failures, []);
    }
  } finally { await context.close(); }
}

(async () => {
  const browser = await chromium.launch({channel: "chrome"});
  try {
    for (const width of [1440, 390, 320]) await exercise(browser, width);
  } finally { await browser.close(); }
})().catch(err => {
  console.error(err.name, String(err.message).split("\n").slice(0,4).join("\n"));
  process.exitCode = 1;
});
