import * as XLSX from "xlsx";
import { createClient } from "@/lib/supabase/client";
import { mapPool } from "@/lib/map-pool";
import { PRODUCT_IMAGES_BUCKET } from "@/lib/storage-path";

export type ExcelImageQuality = "standard" | "original";

const THUMB_CONCURRENCY = 8;
const THUMB_PIXELS = 160;
const MAX_THUMB_BYTES = 20000;
const TOTAL_THUMBS_BUDGET = 8 * 1024 * 1024;
const FETCH_MS = 8000;
const ORIGINAL_CONCURRENCY = 4;
const ORIGINAL_MAX_EDGE = 2000;
const ORIGINAL_MAX_BYTES = 2.5 * 1024 * 1024;
const ORIGINAL_BUDGET = 80 * 1024 * 1024;
const ORIGINAL_FETCH_MS = 25000;

function xlsxFilename(name: string) {
  return name.toLowerCase().endsWith(".xlsx") ? name : `${name.replace(/\.xls$/i, "")}.xlsx`;
}

function triggerDownload(bytes: Uint8Array, filename: string) {
  const url = URL.createObjectURL(
    new Blob([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer], {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    })
  );
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = xlsxFilename(filename);
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
}

async function fetchWithTimeout(url: string, timeoutMs = FETCH_MS) {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) return null;
    return new Uint8Array(await response.arrayBuffer());
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
  }
}

async function encodeCanvasJpeg(canvas: HTMLCanvasElement, quality: number) {
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
  if (!blob) return null;
  return new Uint8Array(await blob.arrayBuffer());
}

function isEmbeddableImage(bytes: Uint8Array) {
  if (bytes.length < 8) return false;
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return true;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return true;
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return true;
  return false;
}

async function fitOriginalImage(bytes: Uint8Array): Promise<Uint8Array | null> {
  if (bytes.length <= ORIGINAL_MAX_BYTES && isEmbeddableImage(bytes)) return bytes;
  if (typeof createImageBitmap !== "function") return isEmbeddableImage(bytes) ? bytes : null;

  try {
    const bitmap = await createImageBitmap(
      new Blob([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer])
    );
    const scale = Math.min(ORIGINAL_MAX_EDGE / bitmap.width, ORIGINAL_MAX_EDGE / bitmap.height, 1);
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) {
      bitmap.close();
      return isEmbeddableImage(bytes) ? bytes : null;
    }
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, width, height);
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = "high";
    context.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();
    for (const quality of [0.92, 0.86, 0.8]) {
      const encoded = await encodeCanvasJpeg(canvas, quality);
      if (encoded && encoded.length <= ORIGINAL_MAX_BYTES) return encoded;
    }
    return encodeCanvasJpeg(canvas, 0.8);
  } catch {
    return isEmbeddableImage(bytes) ? bytes : null;
  }
}

async function jpegThumb(bytes: Uint8Array): Promise<Uint8Array | null> {
  if (typeof createImageBitmap !== "function") return null;

  try {
    const bitmap = await createImageBitmap(
      new Blob([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer])
    );
    const scale = Math.min(THUMB_PIXELS / bitmap.width, THUMB_PIXELS / bitmap.height, 1);
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) {
      bitmap.close();
      return null;
    }
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, width, height);
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = "high";
    context.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();

    for (const quality of [0.78, 0.64, 0.5]) {
      const encoded = await encodeCanvasJpeg(canvas, quality);
      if (!encoded) continue;
      if (encoded.length <= MAX_THUMB_BYTES) return encoded;
      if (quality === 0.5 && encoded.length <= MAX_THUMB_BYTES * 1.4) return encoded;
    }
    return null;
  } catch {
    return null;
  }
}

async function thumbFromPath(path: string, quality: ExcelImageQuality) {
  const signed = await createClient()
    .storage.from(PRODUCT_IMAGES_BUCKET)
    .createSignedUrl(
      path,
      120,
      quality === "original"
        ? undefined
        : {
            transform: { width: THUMB_PIXELS, height: THUMB_PIXELS, resize: "contain", quality: 75 },
          }
    );
  const url = signed.error ? null : signed.data?.signedUrl;
  if (!url) return null;
  const bytes = await fetchWithTimeout(url, quality === "original" ? ORIGINAL_FETCH_MS : FETCH_MS);
  if (!bytes?.length) return null;
  return quality === "original" ? fitOriginalImage(bytes) : jpegThumb(bytes);
}

async function thumbFromUrl(url: string, quality: ExcelImageQuality) {
  const bytes = await fetchWithTimeout(url, quality === "original" ? ORIGINAL_FETCH_MS : FETCH_MS);
  if (!bytes?.length) return null;
  return quality === "original" ? fitOriginalImage(bytes) : jpegThumb(bytes);
}

export async function downloadExcelWithOptionalImages(options: {
  filename: string;
  sheetName: string;
  rows: Record<string, string | number | null>[];
  columns?: string[];
  imageUrls?: Array<string | null | undefined>;
  imageStoragePaths?: Array<string | null | undefined>;
  imageColumnLabel?: string;
  linkColumn?: string;
  linkUrls?: Array<string | null | undefined>;
  linkLabel?: string;
  imageQuality?: ExcelImageQuality;
}) {
  const imageQuality = options.imageQuality ?? "standard";
  const hasImages = Boolean(
    options.imageStoragePaths?.some((path) => path) || options.imageUrls?.some((url) => url)
  );
  const hasLinks = Boolean(options.linkColumn && options.linkUrls?.some((url) => url));
  const filename = xlsxFilename(options.filename);

  if (!hasImages && !hasLinks) {
    const worksheet = options.columns?.length
      ? XLSX.utils.json_to_sheet(options.rows, { header: options.columns })
      : XLSX.utils.json_to_sheet(options.rows);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, options.sheetName);
    XLSX.writeFile(workbook, filename);
    return;
  }

  const uniqueSources = new Map<string, { path?: string; url?: string }>();
  const rowCount = options.rows.length;
  for (let index = 0; index < rowCount; index += 1) {
    const path = options.imageStoragePaths?.[index]?.trim();
    const url = options.imageUrls?.[index]?.trim();
    const key = path || url;
    if (!key || uniqueSources.has(key)) continue;
    uniqueSources.set(key, { path: path || undefined, url: url || undefined });
  }

  const thumbs = new Map<string, Uint8Array>();
  let used = 0;
  const budget = imageQuality === "original" ? ORIGINAL_BUDGET : TOTAL_THUMBS_BUDGET;
  const fetched = await mapPool(
    [...uniqueSources.entries()],
    imageQuality === "original" ? ORIGINAL_CONCURRENCY : THUMB_CONCURRENCY,
    async ([key, source]) => {
      const thumb = source.path
        ? await thumbFromPath(source.path, imageQuality)
        : source.url
          ? await thumbFromUrl(source.url, imageQuality)
          : null;
      return [key, thumb] as const;
    }
  );
  for (const [key, thumb] of fetched) {
    if (!thumb) continue;
    if (used + thumb.length > budget) continue;
    used += thumb.length;
    thumbs.set(key, thumb);
  }

  const imagesByRow = hasImages
    ? options.rows.map((_, index) => {
        const path = options.imageStoragePaths?.[index]?.trim();
        const url = options.imageUrls?.[index]?.trim();
        const key = path || url;
        return key ? thumbs.get(key) : undefined;
      })
    : undefined;

  const { packXlsxWithEmbeddedImages } = await import("@/lib/excel-xlsx");
  const bytes = await packXlsxWithEmbeddedImages({
    sheetName: options.sheetName,
    rows: options.rows,
    columns: options.columns,
    imageColumnLabel: options.imageColumnLabel,
    imagesByRow,
    largeImages: imageQuality === "original",
    linkColumn: options.linkColumn,
    linkUrls: options.linkUrls,
    linkLabel: options.linkLabel,
  });

  triggerDownload(bytes, filename);
}
