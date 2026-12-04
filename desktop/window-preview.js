(() => {
  const api = window.vertexWindowPreview;
  const dialog = document.querySelector('#window-preview');
  const source = document.querySelector('#window-preview-source');
  const status = document.querySelector('#window-preview-status');
  const video = document.querySelector('#window-preview-video');
  const start = document.querySelector('#window-preview-start');
  const close = document.querySelector('#window-preview-close');
  const refresh = document.querySelector('#window-preview-refresh');
  let sequence = 0;
  let stream;
  let firstFrameTimer;
  let firstFrameCallback;

  function stop() {
    sequence++;
    clearTimeout(firstFrameTimer);
    if (firstFrameCallback !== undefined) video.cancelVideoFrameCallback(firstFrameCallback);
    firstFrameCallback = undefined;
    stream?.getTracks().forEach(track => track.stop());
    stream = undefined;
    video.srcObject = null;
    video.hidden = true;
    close.textContent = 'Close';
    void api.clear().catch(() => {});
  }

  async function listWindows(message) {
    const current = ++sequence;
    source.replaceChildren();
    source.disabled = start.disabled = refresh.disabled = true;
    status.textContent = message || 'Finding windows…';
    try {
      const windows = await api.list();
      if (current !== sequence || !dialog.open) return;
      if (windows === null) {
        status.textContent = 'Window preview is available on Windows.';
        return;
      }
      source.append(new Option('Select a window', ''));
      for (const item of windows) source.append(new Option(item.name, item.id));
      source.disabled = windows.length === 0;
      refresh.disabled = false;
      status.textContent = windows.length ? (message || 'Preview stays on this device.') : 'Open an app window, then refresh.';
    } catch {
      if (current !== sequence || !dialog.open) return;
      status.textContent = 'Vertex could not list open windows.';
      refresh.disabled = false;
    }
  }

  document.querySelector('#computer-use').addEventListener('click', () => {
    const toolsDialog = document.querySelector('#info');
    if (toolsDialog.open) toolsDialog.close();
    dialog.showModal();
    void listWindows();
  });
  source.addEventListener('change', () => { start.disabled = source.value === ''; });
  refresh.addEventListener('click', () => { void listWindows(); });
  close.addEventListener('click', () => {
    stop();
    dialog.close();
  });
  dialog.addEventListener('cancel', stop);
  window.addEventListener('pagehide', stop);

  start.addEventListener('click', async event => {
    if (!event.isTrusted || !source.value || stream || start.disabled) return;
    const current = ++sequence;
    const id = source.value;
    source.disabled = start.disabled = refresh.disabled = true;
    status.textContent = 'Starting preview…';
    firstFrameTimer = setTimeout(() => {
      if (current !== sequence || !dialog.open) return;
      stop();
      void listWindows('No video arrived from the selected window. Restore it, then try again.');
    }, 10_000);
    try {
      await api.select(id);
      if (current !== sequence || !dialog.open) return;
      const opened = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 5, max: 10 } },
        audio: false,
      });
      if (current !== sequence || !dialog.open) {
        opened.getTracks().forEach(track => track.stop());
        return;
      }
      stream = opened;
      const track = stream.getVideoTracks()[0];
      if (!track || track.readyState === 'ended') {
        stop();
        void listWindows('The selected window could not be captured.');
        return;
      }
      track.addEventListener('ended', () => {
        if (stream !== opened || !dialog.open) return;
        stop();
        void listWindows('Window preview ended.');
      }, { once: true });
      video.srcObject = stream;
      video.hidden = false;
      close.textContent = 'Stop and close';
      firstFrameCallback = video.requestVideoFrameCallback(() => {
        firstFrameCallback = undefined;
        clearTimeout(firstFrameTimer);
        if (current === sequence && dialog.open) status.textContent = 'Preview active';
      });
    } catch {
      if (current !== sequence || !dialog.open) return;
      stop();
      void listWindows('The selected window could not be captured. Select it again to retry.');
    }
  });
})();
