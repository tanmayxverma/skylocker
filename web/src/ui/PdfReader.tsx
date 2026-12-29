import { useEffect, useRef, useState } from "react";
import * as pdfjsLib from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

interface PdfReaderProps {
  url: string;
  fileKey: string;
  fileName: string;
  downloadUrl: string;
}

export function PdfReader({ url, fileKey, fileName, downloadUrl }: PdfReaderProps) {
  const storageKey = `skylocker_pdf_page_${fileKey}`;
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [pdfDoc, setPdfDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [pageNum, setPageNum] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem(storageKey));
      return Number.isInteger(saved) && saved >= 1 ? saved : 1;
    } catch {
      return 1;
    }
  });
  const [pageInput, setPageInput] = useState(String(pageNum));
  const [scale, setScale] = useState(1.25);
  const [loading, setLoading] = useState(true);
  const [rendering, setRendering] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [searchTerm, setSearchTerm] = useState("");
  const [searchInfo, setSearchInfo] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let loaded: pdfjsLib.PDFDocumentProxy | null = null;
    setLoading(true);
    setError(null);

    const task = pdfjsLib.getDocument({
      url,
      withCredentials: true,
      disableAutoFetch: true,
      disableStream: false,
      rangeChunkSize: 512 * 1024,
    });

    task.promise
      .then((doc) => {
        if (cancelled) {
          void doc.cleanup();
          return;
        }
        loaded = doc;
        setPdfDoc(doc);
        setNumPages(doc.numPages);
        setPageNum((prev) => Math.min(Math.max(1, prev), doc.numPages));
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : "Could not open PDF.");
        setLoading(false);
      });

    return () => {
      cancelled = true;
      void task.destroy();
      if (loaded) void loaded.cleanup();
    };
  }, [url]);

  useEffect(() => {
    if (!pdfDoc || !canvasRef.current) return;
    let cancelled = false;
    let renderTask: pdfjsLib.RenderTask | null = null;
    setRendering(true);
    setPageInput(String(pageNum));
    try {
      localStorage.setItem(storageKey, String(pageNum));
    } catch {
      // ignore storage errors
    }

    pdfDoc
      .getPage(pageNum)
      .then((page) => {
        if (cancelled || !canvasRef.current) return;
        const viewport = page.getViewport({ scale });
        const canvas = canvasRef.current;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        const ratio = Math.min(window.devicePixelRatio || 1, 2);
        canvas.width = Math.floor(viewport.width * ratio);
        canvas.height = Math.floor(viewport.height * ratio);
        canvas.style.width = `${Math.floor(viewport.width)}px`;
        canvas.style.height = `${Math.floor(viewport.height)}px`;
        ctx.setTransform(ratio, 0, 0, ratio, 0, 0);

        renderTask = page.render({ canvasContext: ctx, viewport, canvas });
        return renderTask.promise;
      })
      .then(() => {
        if (!cancelled) setRendering(false);
      })
      .catch(() => {
        if (!cancelled) setRendering(false);
      });

    return () => {
      cancelled = true;
      renderTask?.cancel();
    };
  }, [pdfDoc, pageNum, scale, storageKey]);

  async function handleSearch() {
    const q = searchTerm.trim().toLowerCase();
    if (!pdfDoc || !q) return;
    setSearching(true);
    setSearchInfo(null);
    try {
      // Search starting from the next page, wrapping around once.
      for (let offset = 1; offset <= pdfDoc.numPages; offset++) {
        const idx = ((pageNum - 1 + offset) % pdfDoc.numPages) + 1;
        const page = await pdfDoc.getPage(idx);
        const content = await page.getTextContent();
        const text = content.items
          .map((item) => ("str" in item ? item.str : ""))
          .join(" ")
          .toLowerCase();
        if (text.includes(q)) {
          setPageNum(idx);
          setSearchInfo(`Found on page ${idx}`);
          setSearching(false);
          return;
        }
      }
      setSearchInfo("No match found");
    } catch {
      setSearchInfo("Search failed");
    } finally {
      setSearching(false);
    }
  }

  function jumpToPage() {
    const parsed = Number.parseInt(pageInput, 10);
    if (Number.isInteger(parsed) && numPages > 0) {
      setPageNum(Math.min(numPages, Math.max(1, parsed)));
    } else {
      setPageInput(String(pageNum));
    }
  }

  return (
    <div className="w-full h-full flex flex-col bg-[#0F0F12] rounded-[14px] overflow-hidden border border-[#24242A]">
      {/* Toolbar */}
      <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 px-3 py-2 bg-[#16161B] border-b border-[#24242A] text-xs">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={pageNum <= 1}
            onClick={() => setPageNum((p) => Math.max(1, p - 1))}
            className="rounded-[8px] border border-[#2A2A32] bg-[#0F0F12] px-2.5 py-1 text-[#F2F2F2] hover:bg-[#22222A] disabled:opacity-40 cursor-pointer"
          >
            Prev
          </button>
          <input
            type="text"
            inputMode="numeric"
            value={pageInput}
            onChange={(e) => setPageInput(e.target.value)}
            onBlur={jumpToPage}
            onKeyDown={(e) => {
              if (e.key === "Enter") jumpToPage();
            }}
            aria-label="Page number"
            className="w-12 rounded-[8px] border border-[#2A2A32] bg-[#0F0F12] px-2 py-1 text-center text-[#F2F2F2] focus:border-[#0A66F5] focus:outline-none tabular-nums"
          />
          <span className="text-[#9A9AA4] tabular-nums">/ {numPages || "—"}</span>
          <button
            type="button"
            disabled={numPages === 0 || pageNum >= numPages}
            onClick={() => setPageNum((p) => Math.min(numPages, p + 1))}
            className="rounded-[8px] border border-[#2A2A32] bg-[#0F0F12] px-2.5 py-1 text-[#F2F2F2] hover:bg-[#22222A] disabled:opacity-40 cursor-pointer"
          >
            Next
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          <input
            type="search"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void handleSearch();
            }}
            placeholder="Find text…"
            className="w-28 sm:w-36 rounded-[8px] border border-[#2A2A32] bg-[#0F0F12] px-2.5 py-1 text-[#F2F2F2] placeholder:text-[#6B6B76] focus:border-[#0A66F5] focus:outline-none"
          />
          <button
            type="button"
            disabled={searching || !pdfDoc || !searchTerm.trim()}
            onClick={() => void handleSearch()}
            className="rounded-[8px] border border-[#2A2A32] bg-[#0F0F12] px-2.5 py-1 text-[#F2F2F2] hover:bg-[#22222A] disabled:opacity-40 cursor-pointer"
          >
            {searching ? "…" : "Find"}
          </button>
          {searchInfo ? <span className="text-[11px] text-[#9A9AA4]">{searchInfo}</span> : null}
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setScale((s) => Math.max(0.5, Number((s - 0.25).toFixed(2))))}
            className="rounded-[8px] border border-[#2A2A32] bg-[#0F0F12] px-2 py-1 text-[#F2F2F2] hover:bg-[#22222A] cursor-pointer"
            aria-label="Zoom out"
          >
            −
          </button>
          <span className="text-[#9A9AA4] tabular-nums w-10 text-center">
            {Math.round(scale * 100)}%
          </span>
          <button
            type="button"
            onClick={() => setScale((s) => Math.min(3, Number((s + 0.25).toFixed(2))))}
            className="rounded-[8px] border border-[#2A2A32] bg-[#0F0F12] px-2 py-1 text-[#F2F2F2] hover:bg-[#22222A] cursor-pointer"
            aria-label="Zoom in"
          >
            +
          </button>
          <a
            href={downloadUrl}
            download={fileName}
            className="rounded-[8px] bg-[#0A66F5] px-2.5 py-1 text-[#F2F2F2] font-medium hover:bg-[#2577F7]"
          >
            Download
          </a>
        </div>
      </div>

      {/* Canvas area */}
      <div className="flex-1 overflow-auto flex items-start justify-center p-4 bg-[#0B0B0E]">
        {loading ? (
          <p className="text-sm text-[#9A9AA4] py-12">Loading PDF…</p>
        ) : error ? (
          <div className="text-center py-12 space-y-3">
            <p className="text-sm text-[#FF9B9B]">{error}</p>
            <a
              href={downloadUrl}
              download={fileName}
              className="inline-flex rounded-[10px] bg-[#0A66F5] px-4 py-2 text-xs font-medium text-[#F2F2F2] hover:bg-[#2577F7]"
            >
              Download PDF instead
            </a>
          </div>
        ) : (
          <div className="relative">
            <canvas ref={canvasRef} className="shadow-2xl rounded bg-white" />
            {rendering ? (
              <div className="absolute inset-0 bg-black/35 flex items-center justify-center text-xs text-white rounded">
                Rendering…
              </div>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}
