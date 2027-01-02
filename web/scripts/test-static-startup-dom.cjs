/* Actual static-mode React App startup with no saved session. Uses
 * the web workspace’s pinned, test-only Happy DOM dependency.
 * No authentication, public services, or Telegram requests are permitted. */
const assert = require("node:assert/strict");
const { createRequire } = require("node:module");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const requireWeb = createRequire(path.resolve(__dirname, "../package.json"));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function main() {
  const { Window } = await import(pathToFileURL(requireWeb.resolve("happy-dom")).href);
  const window = new Window({ url: "http://127.0.0.1:31987/", settings: { enableJavaScriptEvaluation: false, disableJavaScriptFileLoading: true, enableCSSFileLoading: false, enableIframePageLoading: false, enableImageFileLoading: false, disableComputedStyleRendering: true } });
  // Exercise the application's real reduced-motion path; this synthetic DOM
  // does not emulate scroll animation/layout.
  const media = window.matchMedia.bind(window);
  window.matchMedia = (query) => query === "(prefers-reduced-motion: reduce)"
    ? { ...media(query), matches: true, media: query,
        addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }
    : media(query);
  for (const name of ["Window","document","navigator","localStorage","sessionStorage","HTMLElement","HTMLInputElement","HTMLDialogElement","HTMLButtonElement","HTMLDivElement","Element","Node","Event","MouseEvent","KeyboardEvent","DOMException","MutationObserver","File","FileList","Blob","FormData","URL","CustomEvent","ResizeObserver","IntersectionObserver","getComputedStyle","requestAnimationFrame","cancelAnimationFrame","matchMedia","self","SVGElement","CSS","DOMRect","HTMLCanvasElement"]) {
    if (name in window) Object.defineProperty(globalThis, name, { configurable: true, value: typeof window[name] === "function" && /^[a-z]/.test(name) ? window[name].bind(window) : window[name] });
  }
  Object.defineProperty(globalThis, "window", { configurable: true, value: window });
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, value: true });
  process.env.VITE_CLOUD_ENABLED = "false";
  localStorage.clear();
  sessionStorage.clear();
  const requests = [];
  const original = globalThis.fetch;
  const forbiddenFetch = async input => { requests.push(String(input)); throw new Error("Static startup unexpectedly made a network request"); };
  globalThis.fetch = forbiddenFetch;
  window.fetch = forbiddenFetch;
  const { createServer } = await import(pathToFileURL(requireWeb.resolve("vite")).href);
  const server = await createServer({
    root: path.resolve(__dirname, ".."), appType: "custom",
    server: { middlewareMode:true, hmr:false }, ssr: { noExternal: ["gsap","@gsap/react","lenis"] },
  });
  const React = requireWeb("react");
  const { act } = React;
  const { createRoot } = requireWeb("react-dom/client");
  const elem = document.createElement("div");
  document.body.appendChild(elem);
  const root = createRoot(elem);
  try {
    const { CLOUD_ENABLED } = await server.ssrLoadModule("/src/config.ts");
    assert.equal(CLOUD_ENABLED,false);
    const { default: App } = await server.ssrLoadModule("/src/App.tsx");
    await act(async () => root.render(React.createElement(App)));
    let landing = false;
    for (let i=0;i<200;i++) {
      await act(async () => delay(10));
      if (elem.textContent.includes("The Cloud Storage") && elem.textContent.includes("Open your locker")) { landing=true;break; }
    }
    assert.equal(landing,true,"Static App did not render the actual landing");
    await act(async () => delay(50));
    assert.deepEqual(requests,[],"Static startup must never call Cloud API or any network");
    console.log("PASS: actual static-only App startup renders landing in synthetic reduced-motion DOM without any network request or saved session.");
  } finally {
    await act(async () => root.unmount());
    // GSAP registers a global ticker/plugin even in reduced-motion mode.
    // Explicitly stop it so the synthetic DOM is not kept alive after unmount.
    try {
      const gsapModule = await server.ssrLoadModule("/node_modules/gsap/index.js");
      (gsapModule.default ?? gsapModule.gsap)?.ticker?.sleep();
      const triggerModule = await server.ssrLoadModule("/node_modules/gsap/ScrollTrigger.js");
      const ScrollTrigger = triggerModule.ScrollTrigger ?? triggerModule.default;
      ScrollTrigger?.disable?.(true, true);
    } catch {
      // Cleanup still closes the synthetic page and Vite server.
    }
    globalThis.fetch=original;
    await window.happyDOM.close();
    await server.close();
  }
}
main().catch(e => { console.error(e); process.exitCode=1; });
