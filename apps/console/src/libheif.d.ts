// libheif-js ships types for its raw module, not for this self-contained ES build (WebAssembly inlined).
declare module 'libheif-js/libheif-wasm/libheif-bundle.mjs' {
  const factory: (options?: unknown) => unknown;
  export default factory;
}
