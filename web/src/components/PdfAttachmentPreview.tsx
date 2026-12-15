import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import {
  getDocument,
  GlobalWorkerOptions,
  PDFDataRangeTransport,
  type PDFDocumentProxy,
  type PDFDocumentLoadingTask,
  type RenderTask,
} from "pdfjs-dist/legacy/build/pdf.mjs";
import workerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";
import { api } from "../api/client.ts";
import { inlinePdf } from "../api/pdfPreview.ts";
import { requestAbort } from "../api/requestAbort.ts";

GlobalWorkerOptions.workerSrc = workerUrl;
const chunkSize = 256 * 1024;

interface PreviewProps {
  href: string;
  source: string;
  direct: boolean;
  size: number;
  onFailure: (failed: boolean) => void;
}

async function openPdf(
  { href, source, direct, size, onFailure }: PreviewProps,
  signal: AbortSignal,
) {
  async function read(begin: number, end: number) {
    const request = requestAbort(60000, signal);
    try {
      // A reader may scroll long after the original signed link expires.
      const url =
        direct && begin > 0
          ? (await api.fileLink(href, request.signal)).url
          : source;
      const response = await fetch(url, {
        cache: "no-store",
        credentials: direct ? "omit" : "include",
        signal: request.signal,
        ...(size > chunkSize
          ? { headers: { Range: `bytes=${begin}-${end - 1}` } }
          : {}),
      });
      // Some signed links ignore Range. Accept a full response only on the first read.
      if (response.status === 200 && begin === 0) {
        const verified = await inlinePdf(response);
        if (!verified.ok) throw new Error("Invalid PDF");
        return {
          data: new Uint8Array(await verified.arrayBuffer()),
          complete: true,
        };
      }
      const range = response.headers.get("Content-Range");
      if (
        size <= chunkSize ||
        response.status !== 206 ||
        (range && range !== `bytes ${begin}-${end - 1}/${size}`)
      ) {
        response.body?.cancel().catch(() => {});
        throw new Error("Unexpected PDF range");
      }
      const data = new Uint8Array(await response.arrayBuffer());
      if (data.length !== end - begin) throw new Error("Incomplete PDF range");
      return { data, complete: false };
    } finally {
      request.dispose();
    }
  }
  const { data, complete } = await read(0, Math.min(size, chunkSize));
  signal.throwIfAborted();
  if (!complete && new TextDecoder().decode(data.subarray(0, 5)) !== "%PDF-")
    throw new Error("Invalid PDF");
  if (complete) return getDocument({ data, useWasm: false });
  class PdfRanges extends PDFDataRangeTransport {
    override requestDataRange(begin: number, end: number) {
      read(begin, end)
        .then(({ data }) => {
          if (!signal.aborted) this.onDataRange(begin, data);
        })
        .catch(() => {
          if (!signal.aborted) onFailure(true);
        });
    }
  }
  return getDocument({
    range: new PdfRanges(size, data),
    rangeChunkSize: chunkSize,
    disableAutoFetch: true,
    disableStream: true,
    useWasm: false,
  });
}

export default function PdfAttachmentPreview({
  href,
  source,
  direct,
  size,
  onFailure,
}: PreviewProps) {
  const [document, setDocument] = useState<{
    pdf: PDFDocumentProxy;
    ratio: number;
  }>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let task: PDFDocumentLoadingTask | undefined;
    async function load() {
      task = await openPdf({ href, source, direct, size, onFailure }, signal);
      if (signal.aborted) {
        await task.destroy();
        return;
      }
      const pdf = await task.promise;
      const first = await pdf.getPage(1);
      const { width, height } = first.getViewport({ scale: 1 });
      if (!signal.aborted)
        setDocument({
          pdf,
          ratio: Math.min(1.7, Math.max(0.6, height / width)),
        });
    }
    load().catch(() => {
      if (!signal.aborted) onFailure(true);
    });
    return () => {
      controller.abort();
      task?.destroy().catch(() => {});
    };
  }, [href, source, direct, size, onFailure]);
  if (!document)
    return (
      <div class="conversation-media-viewer-status" role="status">
        Loading PDF…
      </div>
    );
  return <PdfPages {...document} onFailure={onFailure} />;
}

type PageProps = Pick<PreviewProps, "onFailure"> & { pdf: PDFDocumentProxy };

function PdfPages({ pdf, ratio, onFailure }: PageProps & { ratio: number }) {
  const scroll = useRef<HTMLDivElement>(null);
  const [bounds, setBounds] = useState({ width: 0, height: 0 });
  const [current, setCurrent] = useState(1);
  useLayoutEffect(() => {
    const element = scroll.current;
    if (!element) return;
    const observer = new ResizeObserver(() => {
      setBounds({ width: element.clientWidth, height: element.clientHeight });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  // Stable slots allow a direct jump to any page without reading intervening pages.
  const stride = Math.ceil(bounds.width * ratio) + 12;
  const previousStride = useRef(stride);
  useLayoutEffect(() => {
    if (previousStride.current !== stride)
      scroll.current?.scrollTo(0, (current - 1) * stride);
    previousStride.current = stride;
  }, [stride, current]);
  const first = Math.max(1, current - 1);
  const last = Math.min(
    pdf.numPages,
    current + Math.ceil(bounds.height / stride) + 1,
  );
  return (
    <div
      class="pdf-scroll"
      ref={scroll}
      tabIndex={0}
      role="region"
      aria-label="PDF pages"
      onScroll={(event) =>
        setCurrent(
          Math.max(
            1,
            Math.min(
              pdf.numPages,
              Math.floor((event.currentTarget.scrollTop + 1) / stride) + 1,
            ),
          ),
        )
      }
    >
      <div
        style={{
          height: pdf.numPages * stride - 12,
        }}
      >
        {bounds.width > 0 &&
          Array.from({ length: last - first + 1 }, (_, i) => {
            const number = first + i;
            return (
              <PdfPage
                key={number}
                pdf={pdf}
                number={number}
                width={bounds.width}
                stride={stride}
                onFailure={onFailure}
              />
            );
          })}
      </div>
    </div>
  );
}

function PdfPage({
  pdf,
  number,
  width,
  stride,
  onFailure,
}: PageProps & { number: number; width: number; stride: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const target = canvas.current;
    if (!target) return;
    let cancelled = false;
    let render: RenderTask | undefined;
    async function draw(target: HTMLCanvasElement) {
      const page = await pdf.getPage(number);
      if (cancelled) return;
      const natural = page.getViewport({ scale: 1 });
      const density = Math.min(window.devicePixelRatio, 2);
      const scale = Math.min(
        (width * density) / natural.width,
        ((stride - 12) * density) / natural.height,
        1600 / natural.width,
        2400 / natural.height,
      );
      const viewport = page.getViewport({ scale });
      target.width = Math.ceil(viewport.width);
      target.height = Math.ceil(viewport.height);
      render = page.render({ canvas: target, viewport });
      try {
        await render.promise;
      } finally {
        page.cleanup();
      }
    }
    draw(target).catch(() => {
      if (!cancelled) onFailure(true);
    });
    return () => {
      cancelled = true;
      render?.cancel();
      target.width = 0;
      target.height = 0;
    };
  }, [pdf, number, width, stride, onFailure]);
  return (
    <canvas
      ref={canvas}
      aria-label={`Page ${number}`}
      style={{ top: (number - 1) * stride, height: stride - 12 }}
    />
  );
}
