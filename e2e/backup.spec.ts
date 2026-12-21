/**
 * 設定 → 備份與還原 in a real browser: download a full backup (zip assembled in the page, objects straight from S3),
 * change the data, then restore the zip in replace mode with the typed confirmation and the backup passphrase.
 */
import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { unzipSync } from "fflate";
import { api, createProject, ensureSetup } from "./support/setup";

const PASS = "e2e-backup-passphrase";

test("export a full backup and restore it (replace)", async ({ page }, info) => {
  // Use the download fallback instead of the File System Access save dialog.
  await page.addInitScript(() => {
    delete (window as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker;
  });
  await ensureSetup(page);
  const stamp = Date.now();
  const pid = await createProject(page, `備份專案 ${stamp}`);
  await api(page, `/projects/${pid}/files/text`, "POST", { path: "notes/backup.md", text: `備份內容 ${stamp}` });
  const { secrets } = await api(page, "/secrets");
  for (const s of secrets) await api(page, `/secrets/${s.id}`, "DELETE");
  await api(page, "/secrets", "POST", { name: "BACKUP_E2E_KEY", value: "backup-e2e-secret-value", allowedDomains: ["api.example.com"] });

  // ---- export
  await page.goto("/settings?tab=backup");
  await page.locator("#bk-pass").fill(PASS);
  await page.getByLabel("再次輸入備份密碼").fill(PASS);
  const downloadP = page.waitForEvent("download");
  await page.getByRole("button", { name: "下載備份" }).click();
  const download = await downloadP;
  expect(download.suggestedFilename()).toMatch(/^edgemind-backup-\d{8}-\d{4}\.zip$/);
  const zipPath = info.outputPath("backup.zip");
  await download.saveAs(zipPath);
  const entries = unzipSync(new Uint8Array(readFileSync(zipPath)));
  const manifest = JSON.parse(new TextDecoder().decode(entries["manifest.json"]));
  expect(manifest.format).toBe("edgemind-backup");
  expect(Object.keys(entries).some((k) => k.startsWith("objects/projects/") && k.endsWith("notes/backup.md"))).toBe(true);
  expect(Object.keys(entries).some((k) => k.startsWith("conversations/") || k.startsWith("data/"))).toBe(true);
  const allText = Object.entries(entries).filter(([k]) => !k.startsWith("objects/")).map(([, v]) => new TextDecoder().decode(v)).join("\n");
  expect(allText).not.toContain("backup-e2e-secret-value");

  // ---- change the data
  await api(page, `/projects/${pid}`, "DELETE");
  for (const s of (await api(page, "/secrets")).secrets) await api(page, `/secrets/${s.id}`, "DELETE");
  const extra = await createProject(page, `還原後應消失 ${stamp}`);

  // ---- restore (replace)
  await page.goto("/settings?tab=backup");
  await page.locator('input[type="file"]').setInputFiles(zipPath);
  await expect(page.getByRole("cell", { name: "專案" })).toBeVisible();
  await page.getByText("取代", { exact: true }).click();
  await page.getByLabel(/請輸入「清除並還原」確認/).fill("清除並還原");
  await page.locator("#bk-ipass").fill(PASS);
  await page.getByRole("button", { name: "開始還原" }).click();
  await expect(page.getByText("還原結果")).toBeVisible({ timeout: 60_000 });

  const projects: any[] = await api(page, "/projects");
  const list = Array.isArray(projects) ? projects : (projects as any).projects;
  expect(list.some((p: any) => p.id === pid)).toBe(true);
  expect(list.some((p: any) => p.id === extra)).toBe(false);
  const files: any = await api(page, `/projects/${pid}/files`);
  const file = (Array.isArray(files) ? files : files.files).find((f: any) => f.path === "notes/backup.md");
  expect(await api(page, `/files/${file.id}/content`).then((r: any) => r.text ?? r)).toContain(`備份內容 ${stamp}`);
  expect((await api(page, "/secrets")).secrets.map((s: any) => s.name)).toEqual(["BACKUP_E2E_KEY"]);
  // still logged in after replace (the password and sessions are not part of a backup)
  expect((await api(page, "/status")).authenticated).toBe(true);
});
