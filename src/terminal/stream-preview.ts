export function createStreamPreview(publish: (text: string) => void, delayMs = 33) {
  let pending: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastPaint = -Infinity;

  function cancel() {
    clearTimeout(timer);
    timer = undefined;
    pending = undefined;
  }

  function flush() {
    const text = pending;
    cancel();
    if (text !== undefined) {
      lastPaint = performance.now();
      publish(text);
    }
  }

  return {
    update(text: string) {
      pending = text;
      // Paint immediately after an idle period, then coalesce token bursts.
      const remaining = lastPaint + delayMs - performance.now();
      if (remaining <= 0) flush();
      else timer ??= setTimeout(flush, remaining);
    },
    flush,
    cancel,
  };
}
