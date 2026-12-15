// Dynamic import() target for ./dock-store.js. Rolldown drops the re-export facade chunk
// of a dynamic entry whose module sits in a shared first-paint chunk, and then
// emits that module namespace object inside the first-paint chunk. Importing
// this separate module dynamically keeps the facade (and the namespace) out of
// first paint. See FIRST-PAINT CHUNKING 2b in vite.config.web.ts.
export * from './dock-store.js';
