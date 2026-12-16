// Exercises the real Electron picker, display permission, video capture and stop flow.
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdir, readFile, writeFile } = require('node:fs/promises');
const { setTimeout: wait } = require('node:timers/promises');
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
  const root = process.argv[2];
  const profile = path.join(root, 'studio-profile');
  await mkdir(profile);
  const recording = process.env.VERTEX_PREVIEW_RECORDING;
  const frames = [];
  if (recording) await mkdir(recording, { recursive: true });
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
    const win = await waitFor(async () => {
      const window = BrowserWindow.getAllWindows()[0];
      return window && !window.webContents.isLoading() &&
        (await window.webContents.executeJavaScript('Boolean(window.vertexWindowPreview)')) && window;
    }, 'Vertex Studio');
    const evaluate = code => win.webContents.executeJavaScript(code);
    await waitFor(() => evaluate("!document.getElementById('composer-more').disabled"), 'Studio controls');
    const status = () => evaluate("document.getElementById('window-preview-status').textContent");
    const snapshot = async (caption, holdMs = 1050) => {
      console.log(caption);
      if (!recording) return;
      const file = 'frame-' + String(frames.length + 1).padStart(2, '0') + '.png';
      const image = await win.capturePage();
      assert.ok(!image.isEmpty(), 'Vertex Studio returned an empty screenshot.');
      await writeFile(path.join(recording, file), image.toPNG());
      frames.push({ file, caption, holdMs });
    };
    const selectFixture = async () => {
      win.focus();
      await evaluate("document.getElementById('composer-more').click()");
      assert.equal(await evaluate("document.getElementById('computer-use').checkVisibility()"), true);
      await evaluate("document.getElementById('computer-use').click()");
      // Windows can publish the fixture to the capturer after showInactive().
      // The picker is a snapshot, so polling the same options cannot see a late window.
      let nextRefresh = Date.now() + 500;
      await waitFor(async () => {
        if (fixture.exitCode !== null || fixture.signalCode !== null) throw new Error('Capture fixture exited early.');
        const refreshDue = Date.now() >= nextRefresh;
        if (refreshDue) nextRefresh = Date.now() + 500;
        return evaluate(`(() => {
          const options = document.getElementById('window-preview-source').options;
          if (Array.from(options).some(option => option.textContent === ${JSON.stringify(title)})) return true;
          const refresh = document.getElementById('window-preview-refresh');
          if (${refreshDue} && options.length && !refresh.disabled) refresh.click();
          return false;
        })()`);
      }, 'fixture in the window picker');
      const choices = await evaluate(`Array.from(
        document.getElementById('window-preview-source').options, option => option.value).filter(Boolean)`);
      assert.ok(choices.every(id => /^window:\d+:0$/.test(id)), 'The picker must only offer application windows.');
      await evaluate(`{
        const source = document.getElementById('window-preview-source');
        source.value = Array.from(source.options).find(option => option.textContent === ${JSON.stringify(title)}).value;
        source.dispatchEvent(new Event('change'));
      }`);
    };

    await evaluate(`(() => {
      const requestCapture = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getDisplayMedia = async constraints => {
        try {
          return await requestCapture(constraints);
        } catch (error) {
          window.fixtureCaptureError = error.name + ': ' + error.message;
          throw error;
        }
      };
    })()`);
    const startPreview = async () => {
      const { x, y } = await evaluate(`(() => {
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
    };
    const assertStopped = () => waitFor(() => evaluate(`
      !document.getElementById('window-preview').open &&
      document.querySelector('#window-preview-video').srcObject === null &&
      window.fixturePreviewTrack.readyState === 'ended'
    `), 'the dialog to close and its video track to end', 3_000);

    await selectFixture();
    await snapshot('1. Selected one fixture window');
    await evaluate("document.getElementById('window-preview-start').click()");
    assert.ok(await evaluate(`
      document.querySelector('#window-preview-video').srcObject === null &&
      !document.getElementById('window-preview-start').disabled
    `),
      'A scripted click must not start capture.');
    await snapshot('2. Scripted start was rejected');
    await startPreview();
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
      const color = b > r + 70 && b > g + 60 ? 'blue'
        : r > b + 100 && r > g + 70 ? 'orange' : undefined;
      if (color && !seen.has(color)) {
        seen.add(color);
        await snapshot('3. Live video, no audio', 780);
      }
      return seen.size === 2;
    }, 'both fixture colors in captured frames');

    const [width, height] = win.getSize();
    const previousWidth = await evaluate('window.innerWidth');
    const frameCount = () => evaluate(
      "document.getElementById('window-preview-video').getVideoPlaybackQuality().totalVideoFrames");
    const beforeResize = await frameCount();
    win.setSize(width + 60, height + 40);
    await waitFor(async () => (await evaluate('window.innerWidth')) !== previousWidth &&
      (await frameCount()) > beforeResize, 'video frames after resizing Vertex Studio');
    assert.equal(await status(), 'Preview active');
    await snapshot('4. Video continued after resizing Studio', 1100);
    win.setSize(width, height);
    await waitFor(async () => (await evaluate('window.innerWidth')) === previousWidth, 'Studio size to restore');

    await evaluate("document.getElementById('window-preview-close').click()");
    await assertStopped();
    await snapshot('5. Stop and close ended the video track');
    await selectFixture();
    await startPreview();
    await snapshot('6. Preview restarted in a new session', 800);
    for (const type of ['keyDown', 'keyUp']) {
      win.webContents.sendInputEvent({ type, keyCode: 'Escape' });
    }
    await assertStopped();
    await snapshot('PASS: Escape ended the restarted preview', 2000);
    if (recording) await writeFile(path.join(recording, 'frames.json'), JSON.stringify(frames));
    console.log('PASS: window-only picker, scripted start denied, both live colors, no audio, resize, Stop, restart, and Escape.');
  } finally {
    fixture.kill();
    await fixtureClosed;
    clearTimeout(timeout);
  }
  await writeFile(path.join(root, 'passed'), 'ok');
}

run().then(() => app.exit(0), error => {
  console.error(error);
  app.exit(1);
});
