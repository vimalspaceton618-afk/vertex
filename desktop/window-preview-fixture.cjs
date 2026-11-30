const { app, BrowserWindow } = require('electron');
const { mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

const fixtureDirectory = process.argv[2];
if (!fixtureDirectory) throw new Error('A fixture directory is required.');
const title = 'Vertex Capture Fixture ' + process.pid;
const profile = join(fixtureDirectory, 'fixture-profile');
mkdirSync(profile);
app.setPath('userData', profile);
app.whenReady().then(async () => {
  const window = new BrowserWindow({
    title, x: 30, y: 30, width: 420, height: 280, frame: false, alwaysOnTop: true,
    backgroundColor: '#1f4db4', webPreferences: { backgroundThrottling: false },
  });
  await window.loadURL('data:text/html,' + encodeURIComponent(`
    <!doctype html>
    <title>${title}</title>
    <style>
      body {
        background: #1f4db4; color: #fff; padding: 14px;
        font: 600 18px system-ui, sans-serif;
        animation: cycle 2s steps(1) infinite;
      }
      @keyframes cycle { 50% { background: #dc531d; } }
    </style>
    <body>Vertex capture fixture</body>
  `));
  window.showInactive();
  writeFileSync(join(fixtureDirectory, 'fixture-ready.txt'), title, { flag: 'wx' });
}).catch(error => {
  console.error(error);
  app.exit(1);
});
