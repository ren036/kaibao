const MiB = 1024 * 1024;
export const memoryMessage = '运行内存不足或预计占用过高，已停止解压。请关闭其他应用后重试，或在电脑上解压。';
export const memoryError = () => new RangeError(memoryMessage);

// deviceMemory is a coarse device class, not free RAM. Reserve space for
// the page, decoder and OS. Unknown devices (including iOS) get a fixed cap.
export function workingLimit(gib = globalThis.navigator?.deviceMemory) {
  return (gib <= 1 ? 128 : gib <= 2 ? 192 : gib > 4 ? 512 : 320) * MiB;
}

export function isMemoryError(error) {
  const text = error?.message ?? String(error);
  return text === memoryMessage ||
    /out of memory|not enough memory|insufficient memory|\bOOM\b|bad_alloc|ENOMEM/i.test(text) ||
    /memory (?:allocation failed|limit exceeded|size exceeded)|array ?buffer allocation failed/i.test(text) ||
    /(?:cannot|failed to|unable to|could not) (?:allocate|grow|enlarge) (?:an? )?(?:array ?buffer|(?:wasm |instance )?memory)/i.test(text);
}

// A heap signal can stop work early. It does not include all Blob/Wasm data.
export function checkMemory(estimate = 0) {
  const heap = globalThis.performance?.memory;
  if (estimate > workingLimit() || (heap?.jsHeapSizeLimit > 0 && heap.usedJSHeapSize >= heap.jsHeapSizeLimit * 0.9)) {
    throw memoryError();
  }
}

// This listener runs on the main thread even while a synchronous Wasm decoder
// is busy in a worker. Dispose it when the worker and any storage transaction end.
export function watchMemory(stop) {
  const warning = () => stop(memoryError());
  window.addEventListener('kaibao-memory-warning', warning);
  const timer = performance.memory && setInterval(() => {
    try { checkMemory(); } catch (error) { stop(error); }
  }, 500);
  return () => {
    window.removeEventListener('kaibao-memory-warning', warning);
    clearInterval(timer);
  };
}
