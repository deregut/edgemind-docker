/** 主控臺: agents, a dispatched task and a group chat through the UI (mock LLM answers 「收到。」 to 純文字 prompts). */
import { expect, test } from "@playwright/test";
import { api, createProject, ensureSetup } from "./support/setup";

const SHOTS = process.env.E2E_SHOTS;

test("console: agents, task dispatch and a group chat", async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1360, height: 900 });
  const model = await ensureSetup(page);
  const stamp = Date.now();
  const pid = await createProject(page, `研究專案 ${stamp}`);
  const r = await api(page, "/agents", "POST", { name: `研究員${stamp % 1000}`, avatar: "🔎", description: "查資料並附來源", projectId: pid, modelId: model, permissionMode: "full", instructions: "純文字回覆" });
  const w = await api(page, "/agents", "POST", { name: `寫手${stamp % 1000}`, avatar: "✍️", description: "把研究寫成文案", modelId: model, permissionMode: "full", instructions: "純文字回覆" });

  // task via the dialog
  await page.goto("/console?tab=tasks");
  await page.getByRole("button", { name: "派發任務" }).click();
  await page.getByLabel("標題").fill("比較 A 與 B");
  await page.getByLabel("任務內容").fill("比較 A 和 B 的速度");
  await page.getByRole("button", { name: "派發", exact: true }).click();
  await expect(page.getByRole("button", { name: "比較 A 與 B" })).toBeVisible();
  await expect(page.getByRole("listitem").getByText("完成", { exact: true })).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "比較 A 與 B" }).click();
  await expect(page.getByText("收到。")).toBeVisible();
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/tasks.png`, fullPage: true });

  // group chat
  const g = await api(page, "/groups", "POST", { title: "產品會議", memberIds: [r.id, w.id], mode: "mention" });
  await page.goto(`/console?tab=groups&group=${g.id}`);
  await page.getByRole("button", { name: `@${r.name}` }).click();
  await page.getByPlaceholder(/輸入訊息/).pressSequentially("查一下競品");
  await page.getByPlaceholder(/輸入訊息/).press("Enter");
  await expect(page.getByText(`@${r.name} 查一下競品`)).toBeVisible();
  await expect(page.getByText("收到。")).toBeVisible({ timeout: 30_000 });
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/group.png`, fullPage: true });

  // overview
  await page.goto("/console");
  await expect(page.getByText(r.name).first()).toBeVisible();
  await expect(page.getByText("批准收件匣")).toBeVisible();
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/overview.png`, fullPage: true });

  // agents tab + dialog
  await page.goto("/console?tab=agents");
  await page.getByRole("button", { name: "新增 Agent" }).click();
  await page.getByLabel("類型").selectOption("remote");
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/agent-dialog.png` });
  await page.keyboard.press("Escape");

  await page.goto("/settings?tab=a2a");
  await page.getByRole("switch", { name: "啟用 A2A" }).click();
  // the legacy EdgeMind Agent API stays on by default, with its own switch
  await expect(page.getByRole("switch", { name: "啟用 EdgeMind Agent API" })).toBeChecked();
  await expect(page.getByText("/.well-known/agent-card.json")).toBeVisible();
  await page.getByRole("button", { name: "產生 token" }).click();
  await expect(page.getByText("只會顯示這一次")).toBeVisible();
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/a2a.png`, fullPage: true });
  // the card is served at the well-known path once enabled
  const card = await page.request.get("/api/a2a/agent-card.json");
  expect(card.status()).toBe(200);
  expect((await card.json()).supportedInterfaces[0]).toMatchObject({ protocolBinding: "JSONRPC", protocolVersion: "1.0" });
});
