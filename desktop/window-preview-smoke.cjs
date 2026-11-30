// Exercises the real Electron picker, display permission, video capture and stop flow.
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdir, mkdtemp, readFile, rm } = require('node:fs/promises');
const { setTimeout: wait } = require('node:timers/promises');
const os = require('node:os');
const path = require('node:path');

async function waitFor(check, description, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await wait(100);
  }
  throw new Error('Timed out waiting for ' + description);
}

async function run() {
  assert.equal(process.platform, 'win32', 'Live capture verification requires a Windows desktop session.');
  const root = await mkdtemp(path.join(os.tmpdir(), 'vertex-window-preview-'));
  const profile = path.join(root, 'studio-profile');
  await mkdir(profile);
  app.setPath('userData', profile);
  const fixture = spawn(process.execPath, [path.join(__dirname, 'window-preview-fixture.cjs'), root],
    { stdio: 'inherit' });
  const fixtureClosed = once(fixture, 'close');
  // Report spawn errors through the main flow and always wait for fixture cleanup.
  fixtureClosed.catch(() => {});
  const timeout = setTimeout(() => {
    fixture.kill();
    console.error('Window preview smoke test exceeded its time limit.');
    app.exit(1);
  }, 50_000);
  let win;
  try {
    require('./main.cjs');
    await app.whenReady();
    const title = await waitFor(async () => {
      if (fixture.exitCode !== null || fixture.signalCode !== null) throw new Error('Capture fixture exited early.');
      return readFile(path.join(root, 'fixture-ready.txt'), 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return '';
      });
    }, 'fixture window');
    win = await waitFor(async () => {
      const window = BrowserWindow.getAllWindows()[0];
      return window && !window.webContents.isLoading() &&
        (await window.webContents.executeJavaScript('Boolean(window.vertexWindowPreview)')) && window;
    }, 'Vertex Studio');
    const evaluate = code => win.webContents.executeJavaScript(code);
    const status = () => evaluate("document.getElementById('window-preview-status').textContent");
    const selectFixture = async () => {
      win.focus();
      await evaluate("document.getElementById('computer-use').click()");
      await waitFor(() => evaluate(`Array.from(document.getElementById('window-preview-source').options)
        .some(option => option.textContent === ${JSON.stringify(title)})`), 'fixture in the window picker');
      await evaluate(`{
        const source = document.getElementById('window-preview-source');
        source.value = Array.from(source.options).find(option => option.textContent === ${JSON.stringify(title)}).value;
        source.dispatchEvent(new Event('change'));
      }`);
    };

    await selectFixture();
    await evaluate("document.getElementById('window-preview-start').click()");
    assert.equal(await evaluate("document.querySelector('#window-preview-video').srcObject"), null,
      'A scripted click must not start capture.');
    const { x, y } = await evaluate(`(() => {
      const requestCapture = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getDisplayMedia = async constraints => {
        try {
          return await requestCapture(constraints);
        } catch (error) {
          window.fixtureCaptureError = error.name + ': ' + error.message;
          throw error;
        }
      };
      const rect = document.getElementById('window-preview-start').getBoundingClientRect();
      return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
    })()`);
    for (const type of ['mouseDown', 'mouseUp']) {
      win.webContents.sendInputEvent({ type, x, y, button: 'left', clickCount: 1 });
    }
    await waitFor(async () => {
      const label = await status();
      if (/could not be captured|no video arrived/i.test(label)) {
        throw new Error((await evaluate('window.fixtureCaptureError')) || label);
      }
      return label === 'Preview active';
    }, 'live video', 12_000);

    const track = await evaluate(`(() => {
      const stream = document.getElementById('window-preview-video').srcObject;
      window.fixturePreviewTrack = stream.getVideoTracks()[0];
      return { video: stream.getVideoTracks().length, audio: stream.getAudioTracks().length };
    })()`);
    assert.deepEqual(track, { video: 1, audio: 0 });

    const seen = new Set();
    await waitFor(async () => {
      const [r, g, b] = await evaluate(`(() => {
        const video = document.getElementById('window-preview-video');
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 1;
        const context = canvas.getContext('2d');
        context.drawImage(video, video.videoWidth / 2, video.videoHeight / 2, 1, 1, 0, 0, 1, 1);
        return Array.from(context.getImageData(0, 0, 1, 1).data);
      })()`);
      if (b > r + 70 && b > g + 60) seen.add('blue');
      if (r > b + 100 && r > g + 70) seen.add('orange');
      return seen.size === 2;
    }, 'both fixture colors in captured frames');

    await evaluate("document.getElementById('window-preview-close').click()");
    assert.deepEqual(await evaluate(`[
      document.getElementById('window-preview').open,
      document.querySelector('#window-preview-video').srcObject,
      window.fixturePreviewTrack.readyState,
    ]`), [false, null, 'ended']);
    console.log('PASS: captured live Windows fixture frames, rejected a scripted start, and stopped the video track.');
  } finally {
    clearTimeout(timeout);
    fixture.kill();
    try {
      await fixtureClosed;
    } finally {
      if (win && !win.isDestroyed()) win.destroy();
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  }
}

run().then(() => app.exit(0), error => {
  console.error(error);
  app.exit(1);
});
