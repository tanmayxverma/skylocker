/*
 * React Drive integration under Happy DOM and Vite's SSR loader. No real
 * authentication or network. Set SKYLOCKER_DOM_TEST_DEPS to the path of an
 * optional test dependency directory containing node_modules/happy-dom.
 * This does not replace real-browser keyboard and accessibility verification.
 */
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { createRequire } = require("node:module");
const requireWeb = createRequire(path.resolve(__dirname, "../package.json"));
const deps = process.env.SKYLOCKER_DOM_TEST_DEPS;
const requireDom = deps ? createRequire(path.join(deps, "package.json")) : requireWeb;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const defer = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const file = (id, folderId, name) => ({ id, folderId, name, size: 4, status: "saved", sha256: null, mimeType: "text/plain", createdAt: 1700000000000 });
const folder = (id, name, encrypted = false) => ({ id, name, parentId: null, createdAt: 1700000000000, fileCount: 1, subfolderCount: 0, encrypted });

async function main() {
  const { Window } = await import(pathToFileURL(requireDom.resolve("happy-dom")).href);
  const window = new Window({ url: "http://127.0.0.1:31987/", settings: { disableJavaScriptFileLoading: true, disableCSSFileLoading: true, disableIframePageLoading: true, disableComputedStyleRendering: true } });
  const nodeFetch = globalThis.fetch;
  for (const name of ["document","navigator","localStorage","sessionStorage","HTMLElement","HTMLInputElement","HTMLDialogElement","HTMLButtonElement","Element","Node","Event","MouseEvent","KeyboardEvent","DOMException","MutationObserver","File","FileList","Blob","FormData","URL","CustomEvent","ResizeObserver","IntersectionObserver","getComputedStyle","requestAnimationFrame","cancelAnimationFrame"]) {
    if (name in window) Object.defineProperty(globalThis, name, { configurable: true, value: typeof window[name] === "function" && /^[a-z]/.test(name) ? window[name].bind(window) : window[name] });
  }
  Object.defineProperty(globalThis, "window", { configurable: true, value: window });
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, value: true });
  process.env.VITE_CLOUD_ENABLED = "true";

  const folders = [folder(1, "Work alpha"), folder(2, "Work beta")];
  let allFiles = [file(1, null, "alpha-only.data"), file(2, 2, "beta-only.data")];
  let slowFile = null;
  const initiated = [];
  const pending = new Map();
  let nextUpload = 100;

  const mockFetch = async (input, init = {}) => {
    const url = new URL(String(input), "http://127.0.0.1:31987/");
    assert.equal(url.origin, "http://127.0.0.1:31987", "Unexpected external fetch");
    const reply = (json, status = 200) => new Response(JSON.stringify(json), { status, headers: { "Content-Type": "application/json" } });
    switch (url.pathname) {
      case "/api/warnings": return reply({ warnings: [] });
      case "/api/folders/trash": return reply({ folders: [] });
      case "/api/folders": return reply({ folders });
      case "/api/files": {
        const filter = url.searchParams.get("folderId");
        const files = filter && filter !== "root" && filter !== "trash" ? allFiles.filter(f => f.folderId === Number(filter)) : allFiles;
        return reply({ files, savedBytes: 8, trashBytes: 0, pendingBytes: 0, usedBytes: 8, quotaBytes: 0, remainingBytes: Number.MAX_SAFE_INTEGER, fileCount: allFiles.length, trashCount: 0, maxFileSize: 8 * 1024**3 });
      }
      case "/api/uploads": return reply({ uploads: [] });
      case "/api/activity": return reply({ activity: [] });
      case "/api/shares": return reply({ links: [] });
      case "/api/uploads/check-duplicate":
        return reply({ duplicate: null });
      case "/api/uploads/init": {
        const body = JSON.parse(init.body);
        initiated.push(body);
        if (body.name === "bad.data") return reply({ error: "Synthetic invalid file" }, 400);
        if (body.name === "limit.data") return reply({ error: "Synthetic rate limit" }, 429);
        const uploadId = String(nextUpload++);
        pending.set(uploadId, { ...body, uploadId });
        return reply({ uploadId, fileId: Number(uploadId), chunkSize: 1024, receivedBytes: 0, stage: "uploading" }, 201);
      }
    }
    const match = /^\/api\/uploads\/([^/]+)(?:\/(chunk|complete))?$/.exec(url.pathname);
    if (match) {
      const upload = pending.get(match[1]);
      assert.ok(upload, "Unexpected synthetic upload");
      if (match[2] === "chunk") return reply({ receivedBytes: upload.size, stage: "uploading" });
      if (match[2] === "complete") {
        if (slowFile && upload.name === slowFile.name) {
          const controlled = slowFile;
          controlled.started.resolve();
          await controlled.finish.promise;
        }
        allFiles = [...allFiles, file(Number(upload.uploadId), upload.folderId, upload.name)];
        return reply({ stage: "saved", uploadId: upload.uploadId });
      }
    }
    return reply({ error: "Unhandled synthetic endpoint " + url.pathname }, 404);
  };
  globalThis.fetch = mockFetch;
  window.fetch = mockFetch;

  const { createServer } = await import(pathToFileURL(requireWeb.resolve("vite")).href);
  const server = await createServer({
    root: path.resolve(__dirname, ".."),
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
  });
  const React = requireWeb("react");
  const { act } = React;
  const { createRoot } = requireWeb("react-dom/client");
  const rootEl = document.createElement("div");
  document.body.appendChild(rootEl);
  const root = createRoot(rootEl);
  const btn = label => Array.from(rootEl.querySelectorAll("button")).find(b => b.textContent.includes(label));
  function chooseFiles(names) {
    const input = rootEl.querySelector("input[type=file][multiple]");
    assert.ok(input);
    Object.defineProperty(input, "files", { configurable: true, value: names.map(name => new File(name === "empty.data" ? [] : ["test"], name, { type: "application/octet-stream", lastModified: 1700000000000 })) });
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }
  async function settle(predicate, description) {
    for (let i = 0; i < 100; i++) {
      await act(async () => { await delay(10); });
      if (predicate()) return;
    }
    assert.fail(description + "\nDOM: " + rootEl.textContent.slice(-1500));
  }
  try {
    const { default: Drive } = await server.ssrLoadModule("/src/Drive.tsx");
    await act(async () => {
      root.render(React.createElement(Drive, { user: { id: 1, email: "synthetic@example.test", role: "user", quotaBytes: 0 }, telegramSignedIn: false, onLogout: async () => {}, onSwitchToTelegram: () => {}, onGoHome: () => {}, loggingOut: false }));
    });
    await settle(() => rootEl.textContent.includes("alpha-only.data"), "Drive did not load");
    await act(async () => chooseFiles(["good.data", "bad.data", "empty.data", "limit.data", "must-not-start.data"]));
    await settle(() => rootEl.textContent.includes("Upload batch: 1 saved, 3 failed, 1 not started."), "Expected batch summary");
    assert.deepEqual(initiated.map(i => i.name), ["good.data", "bad.data", "limit.data"]);
    assert.ok(initiated.every(i => i.conflictMode === "keep_both"));
    assert.ok(rootEl.textContent.includes("must-not-start.data: not started"));
    assert.ok(rootEl.textContent.includes("empty.data: Empty files cannot be uploaded."));
    assert.ok(btn("Download upload report"));
    console.log("PASS: actual Drive reports empty/failed/unsaved files and stops at HTTP 429.");

    initiated.length = 0;
    await settle(() => !btn("Upload file").disabled, "Upload lock never released");
    slowFile = { name: "active.data", started: defer(), finish: defer() };
    await act(async () => chooseFiles(["active.data", "never.data"]));
    await slowFile.started.promise;
    await settle(() => btn("Stop after current"), "Progress dock missing");
    await act(async () => btn("Stop after current").click());
    assert.equal(btn("Stopping…").disabled, true);
    assert.equal(btn("Upload file").disabled, true);
    // Even a second picker event dispatched while the input is disabled
    // must not start a competing batch.
    await act(async () => chooseFiles(["blocked.data", "blocked-next.data"]));
    assert.deepEqual(initiated.map(i => i.name), ["active.data"]);
    slowFile.finish.resolve();
    await settle(() => rootEl.textContent.includes("Upload batch: 1 saved, 1 not started."), "Stop-after-current summary missing");
    assert.deepEqual(initiated.map(i => i.name), ["active.data"]);
    slowFile = null;
    console.log("PASS: actual Drive lets the current file settle without starting the queued next file.");

    initiated.length = 0;
    await settle(() => !btn("Upload file").disabled, "Upload lock not released after stop");
    await act(async () => chooseFiles(["alpha-only.data", "another.data"]));
    await settle(() => rootEl.textContent.includes("Upload batch: 2 saved."), "Expected saved summary");
    assert.deepEqual(initiated.map(i => [i.name, i.folderId, i.conflictMode]), [
      ["alpha-only.data", null, "keep_both"], ["another.data", null, "keep_both"],
    ]);
    assert.ok(allFiles.some(f => f.id === 1 && f.name === "alpha-only.data"));
    console.log("PASS: batch filename conflicts use the existing keep-both upload mode.");

    // Leaving the view stops the remaining queue even if the current file finishes.
    initiated.length = 0;
    await settle(() => !btn("Upload file").disabled, "Upload lock not released");
    slowFile = { name: "unmount-active.data", started: defer(), finish: defer() };
    await act(async () => chooseFiles(["unmount-active.data", "unmount-never.data"]));
    await slowFile.started.promise;
    await act(async () => root.unmount());
    slowFile.finish.resolve();
    await delay(50);
    assert.deepEqual(initiated.map(i => i.name), ["unmount-active.data"]);
    console.log("PASS: leaving Drive stops the remaining queue.");
  } finally {
    await act(async () => root.unmount());
    await server.close();
    globalThis.fetch = nodeFetch;
    await window.happyDOM.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
