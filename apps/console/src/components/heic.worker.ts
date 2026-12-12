// Decodes a HEIC photo (Samsung/iPhone camera format) in a background thread and returns resized copies.
// libheif (LGPL-3.0, via libheif-js) is compiled to WebAssembly; this file and the decoder are only loaded when a
// HEIC photo is on screen. Runs off the main thread: a 12 MP photo takes about a second and ~50 MB to decode.
import factory from 'libheif-js/libheif-wasm/libheif-bundle.mjs';

interface HeifImage {
  get_width(): number; get_height(): number;
  display(target: { data: Uint8ClampedArray; width: number; height: number }, done: (out: unknown) => void): void;
  free?(): void;
}
interface Lib { HeifDecoder: new () => { decode(buf: Uint8Array): HeifImage[] } }
export interface HeicJob { id: number; buf: ArrayBuffer; sizes: { max: number; type: string; quality: number }[] }
export type HeicReply = { id: number; blobs: Blob[] } | { id: number; error: string };

let lib: Lib | null = null;
async function load(): Promise<Lib> {
  if (!lib) { const m = factory() as Lib | Promise<Lib>; lib = m instanceof Promise ? await m : m; }
  return lib;
}

self.onmessage = async (e: MessageEvent<HeicJob>) => {
  const { id, buf, sizes } = e.data;
  let images: HeifImage[] = [];
  try {
    images = new (await load()).HeifDecoder().decode(new Uint8Array(buf));
    const img = images[0];
    if (!img) throw new Error('no image in this HEIC file');
    const width = img.get_width(), height = img.get_height();
    const data = new Uint8ClampedArray(width * height * 4);
    await new Promise<void>((ok, fail) => img.display({ data, width, height }, (out) => (out ? ok() : fail(new Error('HEIC decode failed')))));
    for (const i of images.splice(0)) i.free?.();
    const bmp = await createImageBitmap(new ImageData(data, width, height));
    const blobs: Blob[] = [];
    for (const s of sizes) {
      const k = Math.min(1, s.max / Math.max(width, height));
      const c = new OffscreenCanvas(Math.max(1, Math.round(width * k)), Math.max(1, Math.round(height * k)));
      c.getContext('2d')!.drawImage(bmp, 0, 0, c.width, c.height);
      let b = await c.convertToBlob({ type: s.type, quality: s.quality });
      if (b.type !== s.type) b = await c.convertToBlob({ type: 'image/jpeg', quality: s.quality }); // no WebP encoder
      blobs.push(b);
    }
    bmp.close();
    (self as unknown as Worker).postMessage({ id, blobs } satisfies HeicReply);
  } catch (err) {
    (self as unknown as Worker).postMessage({ id, error: String((err as Error)?.message ?? err) } satisfies HeicReply);
  } finally {
    for (const i of images) i.free?.(); // WebAssembly memory isn't garbage-collected: free it on failure too
  }
};
