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

async function fixture(t, query = "", options = {}, setup) {
  const page = await browser.newPage(options);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  t.after(async () => {
    await page.close();
    assert.deepEqual(errors, []);
  });
  page.setDefaultTimeout(6000);
  const state = { documents: [], fullReads: 0, offline: false, gitHosts: [], savedGitHost: null, gitSelection: null };
  const gitStatus = () => ({
    path: "projects/demo", branch: "main", branches: ["main"], upstream: "origin/main",
    ahead: 0, behind: 0, remote_host: "github.com", remote_transport: "https",
    credential_selection: state.gitSelection,
    clean: false, author_name: "", author_email: "",
    changes: state.changes ?? Array.from({ length: 80 }, (_, i) => ({
      path: `src/file-${i}.ts`, status: " M", related_path: null,
      conflicted: false, staged: false, unstaged: true,
    })),
  });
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
      case "/api/git/hosts": {
        if (request.method() === "POST") {
          const body = request.postDataJSON();
          state.savedGitHost = body;
          const previous = state.gitHosts.find((host) => host.host === body.host && host.account === body.account);
          if (body.set_default) state.gitHosts.forEach((host) => { if (host.host === body.host) host.is_default = false; });
          state.gitHosts = [...state.gitHosts.filter((host) => host !== previous), {
            host: body.host, provider: body.provider, account: body.account, username: body.username,
            auth_method: body.auth_method, is_default: body.set_default || previous?.is_default || !state.gitHosts.some((host) => host.host === body.host),
            token_set: Boolean(body.token) || previous?.token_set || false, ssh_key_set: false, ssh_public_key: "", known_hosts_set: false,
          }];
        }
        return reply({ hosts: state.gitHosts });
      }
      case "/api/workspace/git/repositories":
        return reply({ repositories: [{ path: "projects/demo", branch: "main" }] });
      case "/api/workspace/git/status":
        return reply({ status: gitStatus() });
      case "/api/workspace/git/diff":
        return reply({ patch: `@@ -1 +1 @@\n-before\n+${url.searchParams.get("scope")} ${url.searchParams.get("file")}\n` });
      case "/api/workspace/git/credential": {
        const { account } = request.postDataJSON();
        state.gitSelection = account === null ? null : { host: "github.com", account };
        return reply({ status: gitStatus() });
      }
      case "/api/workspace/git/history": return reply({ commits: [] });
      case "/api/workspace/git/tags": return reply({ tags: [] });
      case "/api/workspace/download":
        return route.fulfill({ path: "public/apple-touch-icon.png", contentType: "image/png" });
      case "/api/config": return reply({ workspace_root: "/demo" });
      case "/api/stats": return reply({ status: "ok" });
      default: return route.fulfill({ status: 503, json: { error: "Not configured" } });
    }
  });
  await setup?.(page);
  await page.goto(origin + "/" + query, { waitUntil: "networkidle" });
  return { page, state };
}

const button = (page, name) => page.getByRole("button", { name, exact: true });
async function voiceFixture(t) {
  let frames = 0, interrupted = false, batches = 0;
  const spoken = [];
  const { page } = await fixture(t, "", {}, async browserPage => {
    await browserPage.routeWebSocket(/\/api\/speech\/live\/stt$/, socket => socket.onMessage(data => {
      if (typeof data !== "string") frames++;
      else socket.send(JSON.stringify({ type: data, text: "Hello Hermes" }));
    }));
    await browserPage.routeWebSocket(/\/api\/speech\/live\/tts$/, socket => socket.onMessage(data => {
      spoken.push(JSON.parse(data).text);
      socket.send(JSON.stringify({ rate: 24000 }));
      for (let i = 0; i < 40; i++) socket.send(Buffer.alloc(2400));
      socket.send("done");
    }));
  });
  await page.evaluate(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      const ctx = new AudioContext();
      const out = ctx.createMediaStreamDestination();
      window.micTrack = out.stream.getAudioTracks()[0];
      window.talk = () => {
        const osc = ctx.createOscillator();
        osc.connect(out);
        osc.start();
        osc.stop(ctx.currentTime + 0.4);
      };
      return out.stream;
    };
  });
  await page.route("**/api/settings", route => route.fulfill({ json: { ok: true } }));
  await page.route("**/api/hermes/chat/prompt", route => route.fulfill({ json: { ok: true, cursor: 0 } }));
  await page.route("**/api/hermes/chat/interrupt", route => {
    interrupted = true;
    return route.fulfill({ json: { ok: true } });
  });
  await page.route("**/api/hermes/chat/events?*", async route => {
    if (new URL(route.request().url()).searchParams.get("wait") === "0") {
      return route.fulfill({ json: { ok: true, closed: true, cursor: 0, events: [] } });
    }
    if (batches++) await page.waitForRequest("**/api/hermes/chat/interrupt");
    return route.fulfill({ json: { ok: true, cursor: batches, events: [
      batches === 1 ? { seq: 1, type: "message.delta", payload: { text: "Hi there! More" } }
        : { seq: 2, type: "message.complete", payload: { status: "interrupted" } },
    ] } });
  });
  return { page, spoken, frames: () => frames, interrupted: () => interrupted };
}

test("live push-to-talk stays muted between holds and streams before release", async (t) => {
  const { page, frames, interrupted } = await voiceFixture(t);
  await button(page, "Live · push to talk").click();
  const hold = button(page, "Hold to talk");
  const enabled = () => page.evaluate(() => window.micTrack.enabled);
  await page.getByRole("status").filter({ hasText: "Muted · Hold to talk" }).waitFor();
  assert.equal(await enabled(), false);
  await page.evaluate(() => window.talk());
  await page.waitForTimeout(550);
  assert.equal(frames(), 0);
  await hold.hover();
  await page.mouse.down();
  assert.equal(await enabled(), true);
  await page.evaluate(() => window.talk());
  await page.getByText("Hearing speech…").waitFor();
  await page.mouse.move(0, 0);
  assert.ok(frames() > 0);
  await page.mouse.up();
  assert.equal(await enabled(), false);
  await page.getByText(/Speaking · Hold to interrupt/).waitFor();
  const sent = frames();
  await page.evaluate(() => window.talk());
  await page.waitForTimeout(550);
  assert.equal(frames(), sent);
  assert.equal(interrupted(), false);
  await hold.focus();
  await page.keyboard.down("Space");
  assert.equal(await enabled(), true);
  await page.evaluate(() => window.talk());
  await button(page, "Stop agent").waitFor({ state: "hidden" });
  assert.ok(interrupted());
  await page.keyboard.up("Space");
  assert.equal(await enabled(), false);
  await page.keyboard.down("Enter");
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  assert.equal(await enabled(), false);
  await page.keyboard.up("Enter");
  await button(page, "End live").click();
  assert.equal(await page.evaluate(() => window.micTrack.readyState), "ended");
});

test("live conversation sends speech, streams before completion and interrupts on new speech", async (t) => {
  const { page, frames, spoken, interrupted } = await voiceFixture(t);
  await button(page, "Voice settings").click();
  await page.getByLabel("Hands-free Live").check();
  await button(page, "Live · auto-send").click();
  await page.getByText(/Listening · Auto-send/).waitFor();
  await page.evaluate(() => window.talk());
  await page.getByText(/Speaking · Interrupt/).waitFor();
  assert.ok(frames() > 12);
  assert.deepEqual(spoken, ["Hi there!"]);
  await page.evaluate(() => window.talk());
  await button(page, "Stop agent").waitFor({ state: "hidden" });
  assert.ok(interrupted());
  await button(page, "End live").click();
  assert.equal(await page.evaluate(() => window.micTrack.readyState), "ended");
});
test("Projects tracks local changes and opens the matching repository", async (t) => {
  const { page, state } = await fixture(t, "?tab=project", { viewport: { width: 1600, height: 900 } });
  state.changes = [{ path: "result.png", status: " M", staged: false, unstaged: true }];
  await page.locator(".project-tree-name").click();
  await page.locator(".git-summary", { hasText: "main · 1 changed" }).waitFor();
  assert.equal(await page.locator(".project-tree .git-marker").textContent(), "M");
  assert.equal(await page.locator(".activity-bar .git-count").textContent(), "1");
  await page.getByLabel("Changed only").check();
  state.changes = [
    { path: "new.ts", status: "??", unstaged: true },
    { path: "gone.ts", status: " D", unstaged: true },
    { path: "src/after.ts", related_path: "before.ts", status: "R ", staged: true },
    { path: "added.ts", status: "A ", staged: true },
  ];
  await page.locator(".git-summary", { hasText: "4 changed" }).waitFor({ timeout: 9000 });
  assert.deepEqual(await page.locator(".project-tree .git-marker").allTextContents(), ["?", "D", "R", "A"]);
  assert.match(await page.locator(".project-tree").innerText(), /before.ts → src\/after.ts/);
  await page.getByText("gone.ts", { exact: true }).click();
  await page.getByText("+unstaged gone.ts", { exact: true }).waitFor();
  assert.ok((await page.locator(".git-diff pre").boundingBox()).y < page.viewportSize().height / 2);
  assert.equal(await button(page, "Open file").count(), 0);
  await button(page, "Back to changes").click();
  await page.locator(".git-summary").click();
  await page.locator(".source-control-change-list li").first().waitFor();
  assert.equal(await page.getByLabel("Git repository").inputValue(), "projects/demo");
  await page.getByLabel("Select added.ts").check();
  await button(page, "added.ts").click();
  await page.getByText("+staged added.ts", { exact: true }).waitFor();
  await button(page, "Back to changes").click();
  assert.ok(await page.getByLabel("Select added.ts").isChecked());
});

test("Files shows changes from collapsed projects down to files before any selection", async (t) => {
  const { page } = await fixture(t, "?tab=project");
  const root = "projects/desk-robot";
  const tree = {
    "": ["projects", "wiki"],
    projects: ["desk-robot", "clean"],
    "projects/clean": [],
    [root]: ["docs"],
    [`${root}/docs`]: ["changed.md", "clean.md"],
  };
  await page.route("**/api/workspace/list**", route => {
    const path = new URL(route.request().url()).searchParams.get("path") || "";
    return route.fulfill({ json: { ok: true, path, items: tree[path].map(name => ({
      name, path: path ? `${path}/${name}` : name, is_dir: !name.endsWith(".md"),
    })) } });
  });
  await page.route("**/api/workspace/git/repositories", route => route.fulfill({ json: {
    ok: true, repositories: [{ path: root }, { path: "projects/clean" }],
  } }));
  let dirty = true;
  await page.route("**/api/workspace/git/status**", route => {
    const path = new URL(route.request().url()).searchParams.get("path");
    return route.fulfill({ json: { ok: true, status: { path, branch: "main",
      changes: dirty && path === root ? [{ path: "docs/changed.md", status: " M", unstaged: true }] : [] } } });
  });
  await page.reload();
  const row = path => page.locator(`.project-tree-row[title="${path}"]`);
  await row("projects").locator(".git-tree-dot").waitFor();
  assert.equal(await row("wiki").locator(".git-tree-dot").count(), 0);
  await page.getByLabel("Changed only").check();
  await page.getByText("desk-robot/docs/changed.md", { exact: true }).click();
  await page.getByText("+unstaged docs/changed.md", { exact: true }).waitFor();
  await button(page, "Back to changes").click();
  await page.getByLabel("Changed only").uncheck();
  for (const path of ["projects", root, `${root}/docs`]) {
    await row(path).locator(".git-tree-dot").waitFor();
    await row(path).click();
  }
  await row(`${root}/docs/changed.md`).locator(".git-tree-dot").waitFor();
  assert.equal(await page.locator(".git-tree-dot").count(), 4);
  await row("projects/clean").click();
  await page.locator(".git-summary", { hasText: "clean · main · 0 changed" }).waitFor();
  assert.equal(await page.locator(".git-tree-dot").count(), 4);
  dirty = false;
  await button(page, "Refresh folder").click();
  await page.locator(".git-tree-dot").first().waitFor({ state: "hidden" });
});

test("Projects scopes folder counts to the nested repo and reports unavailable status", async (t) => {
  const { page } = await fixture(t, "?tab=project");
  const root = "projects/demo/nested";
  await page.route("**/api/workspace/list**", route => {
    const path = new URL(route.request().url()).searchParams.get("path") || "";
    const name = path === "" ? "projects" : path === "projects" ? "demo" : path === "projects/demo" ? "nested" : "src";
    return route.fulfill({ json: { ok: true, path, items: [{ name, is_dir: true, path: path ? `${path}/${name}` : name }] } });
  });
  await page.route("**/api/workspace/git/repositories", route => route.fulfill({ json: {
    ok: true, repositories: [{ path: "projects/demo" }, { path: root }],
  } }));
  let unavailable = false;
  await page.route("**/api/workspace/git/status**", route => {
    const path = new URL(route.request().url()).searchParams.get("path");
    if (unavailable) return route.fulfill({ status: 503, json: { error: "Unavailable" } });
    return route.fulfill({ json: { ok: true, status: { path, branch: "main",
      changes: path === root ? [{ path: "src/a.ts", status: "MM" }] : [] } } });
  });
  await button(page, "Refresh folder").click();
  for (const name of ["projects", "demo", "nested"]) {
    await page.locator(".project-tree-name").filter({ hasText: name }).click();
  }
  await page.locator(".git-summary", { hasText: "nested · main · 1 changed" }).waitFor();
  await page.locator('.project-tree-row[title="projects/demo/nested/src"] small').waitFor();
  await page.getByLabel("Changed only").check();
  await page.getByText("src/a.ts", { exact: true }).waitFor();
  await page.getByLabel("Changed only").uncheck();
  assert.equal(await page.locator(`.project-tree-row[title="${root}"]`).getAttribute("aria-expanded"), "true");
  unavailable = true;
  await button(page, "Refresh folder").click();
  await button(page, "Git unavailable · Retry").waitFor();
  assert.equal(await page.locator(".activity-bar .git-count").textContent(), "!");
  unavailable = false;
  await button(page, "Git unavailable · Retry").click();
  await page.locator(".git-summary", { hasText: "1 changed" }).waitFor();
});

test("source control keeps sections separate and opens Git credentials directly", async (t) => {
  const { page, state } = await fixture(t, "?tab=source-control", { viewport: { width: 1600, height: 800 } });
  await page.getByLabel("Git repository").selectOption("projects/demo");
  await page.locator(".source-control-change-list li").last().waitFor();
  const geometry = await page.evaluate(() => {
    const changes = document.querySelector(".source-control-changes").getBoundingClientRect();
    const commit = document.querySelector(".source-control-commit").getBoundingClientRect();
    const history = document.querySelector(".source-control-history").getBoundingClientRect();
    const list = document.querySelector(".source-control-change-list");
    return { top: history.top, changesBottom: changes.bottom, commitBottom: commit.bottom,
      scrollHeight: list.scrollHeight, clientHeight: list.clientHeight };
  });
  assert.ok(geometry.top >= Math.max(geometry.changesBottom, geometry.commitBottom));
  assert.ok(geometry.scrollHeight > geometry.clientHeight);
  await button(page, "Git credentials").click();
  const dialog = page.getByRole("dialog", { name: "Git host credentials" });
  await dialog.waitFor();
  assert.match(page.url(), /tab=source-control/);
  assert.ok((await dialog.boundingBox()).width >= 600);
  await dialog.getByLabel("Host", { exact: true }).fill("github.com");
  await dialog.getByLabel("Access token", { exact: true }).fill("test-token");
  await dialog.getByRole("button", { name: "Save Git host" }).click();
  await dialog.getByText("Git host saved.").waitFor();
  assert.equal(state.savedGitHost.token, "test-token");
  assert.equal(await dialog.getByLabel("Access token", { exact: true }).inputValue(), "");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await button(page, "Git credentials").click();
  await dialog.getByText("github.com", { exact: false }).first().waitFor();
  await dialog.getByRole("button", { name: "Edit" }).click();
  assert.equal(await dialog.getByLabel("Host", { exact: true }).inputValue(), "github.com");
  await dialog.getByLabel("Access token", { exact: true }).fill("unsaved-token");
  await dialog.getByRole("button", { name: "Close Git credentials" }).click();
  await button(page, "Git credentials").click();
  assert.equal(await dialog.getByLabel("Access token", { exact: true }).inputValue(), "");
  await page.setViewportSize({ width: 375, height: 667 });
  const mobile = await dialog.boundingBox();
  assert.ok(mobile.width <= 375 && mobile.width >= 300);
  assert.ok(mobile.height <= 667);
  await dialog.getByLabel("Authentication").selectOption("ssh");
  await dialog.getByLabel("Verified known_hosts entry").scrollIntoViewIfNeeded();
  assert.equal(await dialog.getByLabel("Verified known_hosts entry").isVisible(), true);
});

test("project toolbar stays compact and opens credentials without leaving Projects", async (t) => {
  const { page } = await fixture(t, "?tab=project", { viewport: { width: 1100, height: 750 } });
  const toolbar = page.locator(".project-browser-toolbar");
  await toolbar.waitFor();
  const columns = await toolbar.evaluate((element) => getComputedStyle(element).gridTemplateColumns.split(" ").length);
  assert.equal(columns, 2);
  assert.ok((await page.getByRole("tree", { name: "Files and folders" }).boundingBox()).height >= 80);
  await toolbar.getByRole("button", { name: "Git credentials" }).click();
  await page.getByRole("dialog", { name: "Git host credentials" }).waitFor();
  assert.match(page.url(), /tab=project/);
});

test("multiple Git accounts can be saved and selected per repository", async (t) => {
  const { page, state } = await fixture(t, "?tab=source-control", { viewport: { width: 1600, height: 900 } });
  await page.getByLabel("Git repository").selectOption("projects/demo");
  await button(page, "Git credentials").click();
  const dialog = page.getByRole("dialog", { name: "Git host credentials" });
  for (const account of ["personal", "work"]) {
    await dialog.getByLabel("Host", { exact: true }).fill("github.com");
    await dialog.getByLabel("Account name").fill(account);
    await dialog.getByLabel("Access token", { exact: true }).fill(`${account}-token`);
    await dialog.getByRole("button", { name: "Save Git host" }).click();
    await dialog.getByText("Git host saved.").waitFor();
  }
  assert.equal(state.gitHosts.length, 2);
  await dialog.locator(".project-git-host").filter({ hasText: "work" }).getByRole("button", { name: "Edit" }).click();
  await dialog.getByLabel("Use as the default account for this host").check();
  await dialog.getByRole("button", { name: "Save Git host" }).click();
  await dialog.getByText("Git host saved.").waitFor();
  assert.equal(state.gitHosts.find((host) => host.account === "work").is_default, true);
  await dialog.getByRole("button", { name: "Close Git credentials" }).click();
  const picker = page.getByLabel("Git account for repository");
  await picker.focus();
  await picker.getByRole("option", { name: "work (host default)" }).waitFor({ state: "attached" });
  await picker.selectOption("account:work");
  await page.getByText("Git account selection saved.").waitFor();
  assert.deepEqual(state.gitSelection, { host: "github.com", account: "work" });
  await page.reload({ waitUntil: "networkidle" });
  await page.getByLabel("Git repository").selectOption("projects/demo");
  assert.equal(await page.getByLabel("Git account for repository").inputValue(), "account:work");
});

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

test("confirmed writes open the current patch and project tools preserve chat and review", async (t) => {
  const { page } = await fixture(t, "?tab=project", { viewport: { width: 1600, height: 900 } });
  await page.route("**/api/settings", route => route.fulfill({ json: { ok: true } }));
  await page.route("**/api/hermes/chat/prompt", route => route.fulfill({ json: { ok: true, cursor: 0, status: "streaming" } }));
  const write = { name: "patch", result: { success: true, files_modified: ["/demo/projects/demo/src/file-7.ts"] } };
  await page.route("**/api/hermes/chat/events?*", route => route.fulfill({ json: {
    ok: true, closed: true, cursor: 3, events: [
      { seq: 1, type: "tool.complete", payload: { ...write, tool_id: "a" } },
      { seq: 2, type: "tool.complete", payload: { ...write, tool_id: "b" } },
      { seq: 3, type: "message.complete", payload: { text: "Done" } },
    ],
  } }));
  const draft = page.getByLabel("Agent chat input");
  await draft.fill("Update the file");
  await draft.press("Enter");
  await page.getByText("1 file touched").waitFor();
  await draft.fill("Keep this draft");
  await button(page, "projects/demo/src/file-7.ts").click();
  const patch = page.getByText("+unstaged src/file-7.ts", { exact: true });
  await patch.waitFor();
  const diff = await page.locator(".git-diff").boundingBox();
  assert.ok(diff.height > 450 && diff.y < 260);
  const tabs = page.getByRole("navigation", { name: "Project tools" });
  await tabs.getByText("Terminal").click();
  await button(page, "New shell").waitFor();
  await tabs.getByText("Files").click();
  await page.locator(".project-tree").waitFor();
  await tabs.getByText("Changes").click();
  await patch.waitFor();
  assert.equal(await draft.inputValue(), "Keep this draft");
});

test("approval shows the exact command and sends only the chosen scope", async (t) => {
  const { page } = await fixture(t, "?tab=terminal");
  let answer;
  await page.route("**/api/hermes/chat/events?*", route => route.fulfill({ json: {
    ok: true, closed: true, cursor: 1, events: [{ seq: 1, type: "approval.request",
      payload: { id: "req", command: "npm test -- --watch=false", choices: ["once", "deny"] } }],
  } }));
  await page.route("**/api/hermes/chat/respond", route => {
    answer = route.request().postDataJSON();
    return route.fulfill({ json: { ok: true } });
  });
  await page.reload();
  await page.locator(".terminal-approval").waitFor();
  assert.equal(await page.locator(".hermes-request-card pre").textContent(), "npm test -- --watch=false");
  assert.equal(await button(page, "Always allow").count(), 0);
  await button(page, "Allow once").click();
  await page.getByText(/terminal · Allowed once/).waitFor();
  await page.locator(".terminal-approval").waitFor({ state: "hidden" });
  assert.deepEqual(answer.result, { choice: "once" });
  assert.equal(answer.request_id, "req");
});

test("OpenUI guidance is per message and regeneration reuses the original mode", async (t) => {
  const { page } = await fixture(t);
  const prompts = [];
  await page.route("**/api/settings", route => route.fulfill({ json: { ok: true } }));
  await page.route("**/api/hermes/chat/prompt", route => {
    prompts.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true, cursor: 0, status: "streaming" } });
  });
  await page.route("**/api/hermes/chat/events?*", route => route.fulfill({ json: {
    ok: true, closed: true, cursor: 1,
    events: [{ seq: 1, type: "message.complete", payload: { text: "Done" } }],
  } }));
  const picker = page.getByLabel("OpenUI for this message");
  const draft = page.getByLabel("Agent chat input");
  const regenerate = button(page, "Regenerate response");
  async function send() {
    await draft.fill("Compare A and B");
    await draft.press("Enter");
    await regenerate.waitFor();
    assert.equal(await picker.inputValue(), "auto");
    return prompts.at(-1).text;
  }
  const auto = await send();
  assert.match(auto, /openui-lang-authoring/);
  await picker.selectOption("off");
  const plain = await send();
  assert.match(plain, /Canvas conversation ID:.*[\s\S]*Compare A and B$/);
  assert.doesNotMatch(plain, /OpenUI/i);
  assert.ok(auto.startsWith(plain) && auto.length - plain.length < 400);
  await picker.selectOption("on");
  const full = await send();
  assert.ok(full.startsWith(plain));
  assert.equal(full.match(/## Component Signatures/g)?.length, 1);
  await regenerate.click();
  await regenerate.waitFor();
  assert.equal(prompts.length, 4);
  assert.equal(prompts.at(-1).text, full);
  assert.equal(await send(), auto);
  assert.ok(prompts.at(-1).messages.every(message => !/openui/i.test(message.content)));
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
