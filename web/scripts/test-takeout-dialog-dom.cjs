/* Optional local React interaction regression. Use a separate test dependency directory
 * with happy-dom@21.0.4 installed: SKYLOCKER_DOM_TEST_DEPS=/path/to/testdeps node scripts/test-takeout-dialog-dom.cjs
 * Browser upload protocol tests require no additional dependency.
 */
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { createRequire } = require("node:module");
const requireWeb = createRequire(path.resolve(__dirname, "../package.json"));
const requireDom = process.env.SKYLOCKER_DOM_TEST_DEPS ? createRequire(path.join(process.env.SKYLOCKER_DOM_TEST_DEPS, "package.json")) : requireWeb;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function main() {
  const { Window } = await import(pathToFileURL(requireDom.resolve("happy-dom")).href);
  const window = new Window({ url: "http://127.0.0.1:31987/", settings: { disableJavaScriptFileLoading: true, disableCSSFileLoading: true, disableIframePageLoading: true, disableComputedStyleRendering: true } });
  const originalFetch = globalThis.fetch;
  for (const name of ["document", "navigator", "localStorage", "sessionStorage", "HTMLElement", "HTMLInputElement", "HTMLDialogElement", "HTMLButtonElement", "Element", "Node", "Event", "DOMException", "MutationObserver", "File", "FileList", "Blob", "FormData", "URL", "CustomEvent", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"]) {
    if (name in window) Object.defineProperty(globalThis, name, { configurable: true, value: typeof window[name] === "function" && /^[a-z]/.test(name) ? window[name].bind(window) : window[name] });
  }
  Object.defineProperty(globalThis, "window", { configurable:true, value:window });
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable:true, value:true });
  process.env.VITE_CLOUD_ENABLED="true";
  const init=[];
  const pending=new Map();
  const bytes=[];
  const reply=(body,status=200)=>new Response(JSON.stringify(body), {status});
  const mock=async (input,request={})=>{
    const url=new URL(String(input),"http://127.0.0.1:31987/");
    assert.equal(url.origin,"http://127.0.0.1:31987");
    if (url.pathname==="/api/uploads/init") {
      const body=JSON.parse(request.body);init.push(body);
      if (body.name==="unsupported.jpg") return reply({uploadId:"old",fileId:9,chunkSize:4,receivedBytes:0,stage:"uploading"},201);
      const uploadId=String(init.length), fileId=init.length+100;
      const ack={sourceMetadata:{sourceModifiedAt:null,capturedAt:null,captureSource:null,...body.sourceMetadata},sourceImportUserId:body.sourceImportUserId,sourceFolderId:body.folderId};
      pending.set(uploadId,{fileId,body,ack});
      return reply({uploadId,fileId,chunkSize:8,receivedBytes:0,stage:"uploading",...ack},201);
    }
    const m=/^\/api\/uploads\/([^/]+)(?:\/(chunk|complete))?$/.exec(url.pathname);
    assert.ok(m,"Unexpected network request: "+url.pathname);
    const item=pending.get(m[1]);assert.ok(item);
    if(m[2]==="chunk") { bytes.push(...new Uint8Array(await request.body.arrayBuffer())); return reply({receivedBytes:item.body.size,stage:"uploading"}); }
    if(m[2]==="complete") return reply({uploadId:m[1],stage:"saved"});
    return reply({uploadId:m[1],fileId:item.fileId,totalSize:item.body.size,receivedBytes:item.body.size,tgUploadedBytes:item.body.size,stage:"saved",...item.ack});
  };
  globalThis.fetch=mock;window.fetch=mock;
  const { createServer }=await import(pathToFileURL(requireWeb.resolve("vite")).href);
  const server=await createServer({root:path.resolve(__dirname,".."),server:{middlewareMode:true,hmr:false},appType:"custom"});
  const React=requireWeb("react");const {act}=React;const {createRoot}=requireWeb("react-dom/client");
  const rootEl=document.createElement("div");document.body.appendChild(rootEl);const root=createRoot(rootEl);
  const settle=async(predicate,error)=>{for(let i=0;i<100;i++){await act(async()=>{await delay(10);});if(predicate())return;}assert.fail(error+"\n"+rootEl.textContent);};
  try {
    const { TakeoutImportDialog }=await server.ssrLoadModule("/src/ui/TakeoutImportDialog.tsx");
    let closed=false;
    await act(async()=>{root.render(React.createElement(TakeoutImportDialog,{userId:31,folderId:42,folderLabel:"Pinned folder",maxFileSize:10,onClose(){closed=true;}}));});
    assert.ok(rootEl.querySelector("dialog[open]"));
    const choose=rootEl.querySelector('input[aria-label="Choose extracted Takeout media and sidecars"]');assert.ok(choose);
    const photos=[new File([new Uint8Array([0,255,17,128])],"matched.jpg",{type:"image/jpeg",lastModified:1700000000000}),new File(["test"],"unsupported.jpg",{type:"image/jpeg"}),new File(["test"],"never.jpg",{type:"image/jpeg"}),new File(["too-large-file"],"large.mov",{type:"video/quicktime"}),new File([JSON.stringify({title:"matched.jpg",photoTakenTime:{timestamp:"1668959449"},geoData:{latitude:1},description:"private"})],"matched.jpg.json",{type:"application/json"})];
    await act(async()=>{Object.defineProperty(choose,"files",{configurable:true,value:photos});choose.dispatchEvent(new Event("change",{bubbles:true}));});
    await settle(()=>rootEl.textContent.includes("1 exact capture matches"),"Review not prepared");
    assert.ok(rootEl.textContent.includes("3 unknown"));
    assert.ok(rootEl.textContent.includes("1 skipped"));
    assert.ok(rootEl.textContent.includes("2022-11-20T15:50:49.000Z"));
    assert.equal(init.length,0,"review must not start uploads");
    const start=[...rootEl.querySelectorAll("button")].find(b=>b.textContent.includes("Import, leaving unknown"));assert.ok(start);
    await act(async()=>start.click());
    await settle(()=>rootEl.textContent.includes("No further files were started."),"Expected old-server halt");
    assert.deepEqual(init.map(body=>body.name),["matched.jpg","unsupported.jpg"]);
    assert.ok(init.every(body=>body.folderId===42&&body.sourceImportUserId===31&&body.conflictMode==="keep_both"));
    assert.deepEqual(init[0].sourceMetadata,{sourceModifiedAt:1700000000000,capturedAt:1668959449000,captureSource:"google_takeout"});
    assert.deepEqual(bytes,[0,255,17,128]);
    assert.ok(rootEl.textContent.includes("1 acknowledged saved"));
    assert.ok(rootEl.textContent.includes("unconfirmed"));
    assert.ok(rootEl.textContent.includes("not started"));
    assert.ok(rootEl.textContent.includes("Download report"));
    await act(async()=>[...rootEl.querySelectorAll("button")].find(b=>b.textContent==="Close").click());
    assert.equal(closed,true);
    console.log("PASS: actual Takeout dialog previews exact/unknown/skipped dates before consent, sends original media only, preserves pinned destination, stops at first unsupported acknowledgment, reports saved/unconfirmed/not-started.");
  } finally {await act(async()=>root.unmount());await server.close();globalThis.fetch=originalFetch;await window.happyDOM.close();}
}
main().catch(err=>{console.error(err);process.exitCode=1;});
