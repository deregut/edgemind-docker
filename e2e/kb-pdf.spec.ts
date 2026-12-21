/**
 * Knowledge-base PDF parsing in a real browser (pdfjs-dist + its worker): text comes out page by page, and a PDF with
 * an /OpenAction JavaScript action is parsed without running it (text extraction loads no scripting sandbox).
 * Imports the module through the Vite dev server, so it only runs against `vite dev` (the default), not E2E_WEB=preview.
 */
import { expect, test } from "@playwright/test";
import { ensureSetup } from "./support/setup";

test.skip(process.env.E2E_WEB === "preview", "imports /src through the Vite dev server");

/** A minimal one-page PDF whose catalog carries an OpenAction that would set a global if JavaScript ran. */
function pdfWithScript(text: string): string {
  const stream = `BT /F1 18 Tf 20 100 Td (${text}) Tj ET`;
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R /OpenAction << /S /JavaScript /JS (this.__pwned = 1; app.alert('x');) >> >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return out;
}

test("PDF text extraction works and embedded JavaScript does not run", async ({ page }) => {
  await ensureSetup(page);
  const dialogs: string[] = [];
  page.on("dialog", (d) => {
    dialogs.push(d.message());
    void d.dismiss();
  });
  const result = await page.evaluate(async (pdf) => {
    const { parseFile } = await import("/src/lib/kbparse.ts");
    const parsed = await parseFile(new File([pdf], "script.pdf", { type: "application/pdf" }));
    return { parsed, pwned: (globalThis as { __pwned?: number }).__pwned ?? null };
  }, pdfWithScript("Hello EdgeMind PDF"));
  expect(result.parsed.format).toBe("text");
  expect(result.parsed.segments).toEqual([{ text: "Hello EdgeMind PDF", page: 1 }]);
  expect(result.pwned).toBeNull();
  expect(dialogs).toEqual([]);
});
