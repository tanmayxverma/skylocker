import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

process.env.VITE_CLOUD_ENABLED = "true";
const server=await createServer({ root:fileURLToPath(new URL("../",import.meta.url)), server:{middlewareMode:true,hmr:false}, appType:"custom" });
const original=globalThis.fetch;
const originalStorage=Object.getOwnPropertyDescriptor(globalThis,"localStorage");
try {
  const { uploadTakeoutMedia, MAX_TAKEOUT_IMPORT_FILE_BYTES }=await server.ssrLoadModule("/src/api.ts");
  const file=new File([new Uint8Array([0,255,17,128])],"sample.jpg",{lastModified:1700000000000});
  const sourceMetadata={ sourceModifiedAt:1700000000000,capturedAt:1668959449000,captureSource:"google_takeout" };
  const userId=51,folderId=13;
  const options={ userId,folderId,sourceMetadata,signal:new AbortController().signal };
  let bytes:number[]=[],calls:string[]=[],initBody:Record<string,unknown>={};
  let variant="valid";
  // Explicit imports must never access any untrusted filename-based resume cache.
  Object.defineProperty(globalThis,"localStorage",{configurable:true,value:{getItem(){throw new Error("resume read");},setItem(){throw new Error("resume write");},removeItem(){throw new Error("resume clear");}}});
  const reply=(body:object,status=200)=>new Response(JSON.stringify(body),{status});
  const ack=()=>({sourceMetadata:variant==="wrong-date"?{...sourceMetadata,capturedAt:0}:sourceMetadata,sourceImportUserId:userId,sourceFolderId:folderId});
  globalThis.fetch=async(input,init)=>{
    const route=String(input); calls.push(route);
    if (route==="/api/uploads/init") {
      initBody=JSON.parse(String(init?.body));
      return reply({uploadId:"fresh",fileId:99,chunkSize:2,receivedBytes:0,stage:"uploading", ...(variant==="old"?{}:ack())},201);
    }
    if (route.includes("/chunk")) {
      assert.equal(init?.method,"PUT");
      assert.equal((init?.headers as Record<string,string>)["Content-Type"],"application/octet-stream");
      assert.equal(Number(new URL(route,"http://offline.invalid").searchParams.get("offset")),bytes.length);
      bytes.push(...new Uint8Array(await (init?.body as Blob).arrayBuffer()));
      return reply({receivedBytes:variant==="bad-offset"?bytes.length-1:bytes.length,stage:"uploading"});
    }
    if (route.endsWith("/complete")) return reply({uploadId:"fresh",stage:"hashing"},202);
    if (route==="/api/uploads/fresh") return reply({
      uploadId:"fresh",fileId:variant==="wrong-id"?100:99,totalSize:file.size,receivedBytes:file.size,tgUploadedBytes:file.size,stage:"saved",
      ...ack(), ...(variant==="wrong-folder"?{sourceFolderId:14}:variant==="wrong-final-date"?{sourceMetadata:{...sourceMetadata,capturedAt:0}}:{}),
    });
    throw new Error(`Unexpected endpoint ${route}`);
  };
  assert.deepEqual(await uploadTakeoutMedia(file,options),{uploadId:"fresh",fileId:99});
  assert.deepEqual(bytes,[0,255,17,128]);
  assert.deepEqual(initBody,{name:"sample.jpg",size:4,folderId,conflictMode:"keep_both",clientEncrypted:false,sourceImportUserId:userId,sourceMetadata});
  const reset=()=>{bytes=[];calls=[];};
  for (const bad of ["old","wrong-date"]) {
    reset();variant=bad;
    await assert.rejects(uploadTakeoutMedia(file,options),/did not acknowledge/);
    assert.equal(bytes.length,0);
    assert.deepEqual(calls,["/api/uploads/init"]);
  }
  reset();variant="bad-offset";
  await assert.rejects(uploadTakeoutMedia(file,options),/Unexpected chunk/);
  assert.equal(bytes.length,2);assert.ok(!calls.some(route=>route.endsWith("/complete")));
  for (const bad of ["wrong-id","wrong-folder","wrong-final-date"]) {
    reset();variant=bad;
    await assert.rejects(uploadTakeoutMedia(file,options),/could not confirm/);
    assert.equal(bytes.length,file.size);
  }
  reset(); variant="valid";
  const canceled=new AbortController();canceled.abort();
  await assert.rejects(uploadTakeoutMedia(file,{...options,signal:canceled.signal}),{name:"AbortError"});
  const oversize=new File(["x"],"large.mov");Object.defineProperty(oversize,"size",{value:MAX_TAKEOUT_IMPORT_FILE_BYTES+1});
  await assert.rejects(uploadTakeoutMedia(oversize,options),/1,900 MiB/);
  assert.equal(calls.length,0);
  console.log("PASS: actual browser-side Takeout transfer sends original bytes only after exact source/account/folder acknowledgment, never touches legacy resume, verifies final identity and offset, rejects old backend and oversize.");
} finally {
  globalThis.fetch=original;
  if (originalStorage) Object.defineProperty(globalThis,"localStorage",originalStorage);
  else delete (globalThis as {localStorage?: Storage}).localStorage;
  await server.close();
}
