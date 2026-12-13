import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium } from "playwright";
import { preview } from "vite";

let browser, server, origin;
before(async () => {
  server = await preview({ preview: { host: "127.0.0.1", port: 0 }, logLevel: "error" });
  origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  await server?.close();
});

async function fixture(t, query = "", options = {}) {
  const page = await browser.newPage(options);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  t.after(async () => {
    await page.close();
    assert.deepEqual(errors, []);
  });
  page.setDefaultTimeout(6000);
  const state = { documents: [], fullReads: 0, offline: false };
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (!/^\/(api|llm|hermes-gw)\//.test(url.pathname)) return route.continue();
    if (state.offline) return route.fulfill({ status: 503, json: { error: "Unavailable" } });
    const reply = (data) => route.fulfill({ json: { ok: true, ...data } });
    switch (url.pathname) {
      case "/api/workbench/documents/sync": {
        state.chat = url.searchParams.get("chat_id");
        const id = url.searchParams.get("id");
        return reply({ documents: id ? state.documents.filter((doc) => doc.id === id)
          : state.documents.map(({ content, versions, ...metadata }) => metadata) });
      }
      case "/api/workbench/documents": {
        if (request.method() === "GET") {
          state.fullReads++;
          return reply({ documents: state.documents });
        }
        const body = request.postDataJSON();
        const document = { ...body, id: body.id ?? "a".repeat(32), revision: (body.revision ?? 0) + 1, updated_at: 1 };
        state.documents = [document, ...state.documents.filter((doc) => doc.id !== document.id)];
        return reply({ document });
      }
      case "/api/workspace/list":
        return reply({ path: "", items: [{ name: "result.png", path: "projects/demo/result.png", is_dir: false }] });
      case "/api/workspace/status":
        return reply({ path: url.searchParams.get("path"), size_bytes: 100, modified_ts: 1 });
      case "/api/workspace/download":
        return route.fulfill({ path: "public/apple-touch-icon.png", contentType: "image/png" });
      case "/api/config": return reply({ workspace_root: "/demo" });
      case "/api/stats": return reply({ status: "ok" });
      default: return route.fulfill({ status: 503, json: { error: "Not configured" } });
    }
  });
  await page.goto(origin + "/" + query, { waitUntil: "networkidle" });
  return { page, state };
}

const button = (page, name) => page.getByRole("button", { name, exact: true });
test("workspace links, Back, Forward, reload and pinned commands", async (t) => {
  const { page } = await fixture(t, "?tab=settings&keep=1#here");
  await button(page, "Documents").click();
  assert.match(page.url(), /tab=documents&keep=1#here/);
  await page.goBack();
  await page.getByText("Deployment checks").waitFor();
  await page.goForward();
  await page.reload();
  await button(page, "Related work").waitFor();
  await page.keyboard.press("Control+k");
  await button(page, "Pin Operations").click();
  await page.getByLabel("Search commands").fill("usage");
  await page.keyboard.press("Enter");
  await page.getByLabel("Search activity").waitFor();
  await button(page, "Close canvas").click();
  assert.equal(page.url(), `${origin}/?keep=1#here`);
  await page.reload();
  await button(page, "Commands").click();
  await button(page, "Unpin Operations").waitFor();
});

test("metadata polling announces every new item without fetching the library", async (t) => {
  const { page, state } = await fixture(t);
  assert.ok(state.chat);
  state.documents = ["First", "Second"].map((title, i) => ({
    title, chat_id: state.chat, id: String(i).repeat(32), created_by_ai: true, revision: 1, content: title,
  }));
  await page.getByText("2 new Canvas items").waitFor();
  assert.equal(state.fullReads, 0);
  await button(page, "Open Second in Canvas").click();
  await page.locator('input[aria-label="Document title"]').waitFor();
  assert.equal(await page.getByLabel("Document title").inputValue(), "Second");
  await button(page, "Open First in Canvas").waitFor();
});

test("spreadsheet focus preserves cached results and edited inputs recalculate totals", async (t) => {
  const { page } = await fixture(t, "?tab=documents");
  await button(page, "+ New").click();
  await button(page, "Spreadsheet").click();
  await button(page, "Create spreadsheet").click();
  await page.getByLabel("D2 cell", { exact: true }).focus();
  await page.getByLabel("Cell value or formula").focus();
  await page.getByLabel("Cell value or formula").blur();
  assert.equal(await page.getByLabel("D2 cell", { exact: true }).inputValue(), "10");
  const units = page.getByLabel("B2 cell", { exact: true });
  await units.fill("4");
  await units.blur();
  assert.equal(await page.getByLabel("D2 cell", { exact: true }).inputValue(), "20");
});

test("form saves and opens again with the recorded answer", async (t) => {
  const { page } = await fixture(t, "?tab=documents");
  await button(page, "+ New").click();
  await button(page, "Questions and forms").click();
  await button(page, "Create form").click();
  await page.getByLabel("Question 1 wording").fill("Which project?");
  await button(page, "Answer").click();
  await page.getByLabel("Which project?").fill("Demo");
  const saved = page.waitForResponse((r) => r.request().method() === "POST" && r.url().endsWith("/api/workbench/documents"));
  await button(page, "Save").click();
  await saved;
  await button(page, "Related work").click();
  await button(page, "Recent").click();
  await button(page, "Pin Untitled form").click();
  await page.reload({ waitUntil: "networkidle" });
  await button(page, "Related work").click();
  await button(page, "Pinned").click();
  await page.getByText("Untitled form", { exact: true }).click();
  assert.equal(await page.getByLabel("Which project?").inputValue(), "Demo");
});

test("Canvas sync failure recovers without losing a draft", async (t) => {
  const { page, state } = await fixture(t);
  const draft = page.getByLabel("Agent chat input");
  await draft.fill("keep this");
  state.offline = true;
  const warning = page.locator(".service-issues summary").filter({ hasText: "Workspace" });
  await warning.waitFor();
  state.offline = false;
  await warning.waitFor({ state: "hidden" });
  assert.equal(await draft.inputValue(), "keep this");
});

test("touch tablet opens workspaces; phone keeps Help and compact voice controls", async (t) => {
  const { page } = await fixture(t, "?tab=settings", { hasTouch: true, viewport: { width: 820, height: 900 } });
  await page.getByText("Deployment checks").waitFor();
  await page.setViewportSize({ width: 375, height: 667 });
  await button(page, "Voice settings").waitFor();
  assert.equal(await page.getByLabel("Speech engine").count(), 0);
  assert.ok((await page.getByRole("log").boundingBox()).height > 270);
  await button(page, "Voice settings").click();
  await page.getByLabel("Speech engine").waitFor();
  await button(page, "Help").click();
  await button(page, "Close help").click();
});

test("workspace image output decodes and project instructions survive reload", async (t) => {
  const { page } = await fixture(t, "?tab=project");
  await page.locator(".project-tree-name").filter({ hasText: "result.png" }).click();
  await page.locator(".workspace-file-preview img").evaluate((image) => image.decode());
  await page.getByText("Project instructions: projects/demo").click();
  await page.getByLabel("Instructions", { exact: true }).fill("Always preserve originals");
  await button(page, "Save instructions").click();
  await page.reload();
  await page.locator(".project-tree-name").filter({ hasText: "result.png" }).click();
  await page.getByText(/Project instructions: projects\/demo.*included/).waitFor();
});
