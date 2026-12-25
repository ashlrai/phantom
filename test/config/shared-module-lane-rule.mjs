// Anything that can leak state from one test file into the next when a worker
// keeps its module cache (isolate: false). Matched against the file's source.
export const SHARED_MODULE_LEAK_PATTERN =
  /vi\.(?:mock|doMock|unmock|hoisted|stubEnv|stubGlobal|spyOn|useFakeTimers|setSystemTime|resetModules)|process\.env\[?|process\.chdir|globalThis\.|Object\.defineProperty\(process|_set[A-Z]\w*ForTest|__set|ForTesting\(/;
