const { app, BrowserWindow, clipboard, desktopCapturer, dialog, ipcMain, safeStorage } = require('electron');
const { basename, dirname, join } = require('node:path');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const page = join(__dirname, 'index.html');
let window;
let workspace;

const installEvent = process.argv.find(arg => /^--squirrel-(install|updated|uninstall|obsolete)$/.test(arg));
const ownsInstance = app.requestSingleInstanceLock();
app.on('second-instance', () => { if (window) { if (window.isMinimized()) window.restore(); window.focus(); } });
if (!ownsInstance) {
  app.quit();
} else if (installEvent) {
  if (installEvent === '--squirrel-obsolete') {
    app.quit();
  } else {
    const update = join(dirname(process.execPath), '..', 'Update.exe');
    const operation = installEvent === '--squirrel-uninstall' ? '--removeShortcut' : '--createShortcut';
    const child = spawn(update, [operation, basename(process.execPath)], { windowsHide: true });
    child.once('error', () => app.quit());
    child.once('exit', () => app.quit());
  }
} else {
  app.whenReady().then(() => {
    const { reviewWorkspace } = require('./workspace-review.cjs');
    window = new BrowserWindow({
      width: 1534, height: 960, minWidth: 760, minHeight: 650, backgroundColor: '#231d1c', autoHideMenuBar: true, title: 'Vertex Studio',
      titleBarStyle: 'hidden', titleBarOverlay: { color: '#231c1b', symbolColor: '#f4ece8', height: 88 },
      webPreferences: {
        preload: join(__dirname, 'preload.cjs'), contextIsolation: true,
        nodeIntegration: false, sandbox: true,
      },
    });
    const contents = window.webContents;
    const studioUrl = pathToFileURL(page).href;
    contents.on('will-navigate', event => event.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));

    function trustedFrame(frame) {
      return !contents.isDestroyed() && frame === contents.mainFrame && frame?.url === studioUrl;
    }
    function trusted(event) {
      return event.sender === contents && trustedFrame(event.senderFrame);
    }
    const preview = process.platform === 'win32'
      ? require('./window-preview.cjs').createWindowPreview({
        getSources: options => desktopCapturer.getSources(options),
        ownWindow: window.getMediaSourceId().split(':')[1],
      })
      : null;
    contents.session.setPermissionRequestHandler((sender, permission, respond, details) => {
      respond(Boolean(preview?.canRequest() && sender === contents && permission === 'display-capture' &&
        details.isMainFrame && details.requestingUrl === studioUrl &&
        details.mediaTypes?.length === 1 && details.mediaTypes[0] === 'video'));
    });
    if (preview) {
      contents.session.setDisplayMediaRequestHandler(async (request, respond) => {
        let source = null;
        if (trustedFrame(request.frame)) {
          try {
            source = await preview.grant(request);
          } catch {
            // The window may have closed while Electron refreshed the source list.
          }
        }
        respond(source && trustedFrame(request.frame) ? { video: source } : null);
      });
      contents.on('render-process-gone', preview.clear);
      contents.on('destroyed', preview.clear);
    }
    ipcMain.handle('window-preview:list', event => {
      if (!trusted(event)) throw new Error('The preview is available in Vertex Studio.');
      return preview?.list() ?? null;
    });
    ipcMain.handle('window-preview:select', (event, id) => {
      if (!trusted(event) || !preview) throw new Error('Window preview requires Vertex Studio on Windows.');
      preview.select(id);
    });
    ipcMain.handle('window-preview:clear', event => {
      if (trusted(event)) preview?.clear();
    });
    const { readSource, applyEdit } = require('./workspace-edit.cjs');
    const workflow = require('./workflow.cjs');
    const { runTest } = require('./test-runner.cjs');
    const { proposeWorkspace } = require('./deepseek.cjs');
    const journalFile = join(app.getPath('userData'), 'patch-recovery.json');
    let discovered = [];
    let selected = [];
    let plan;
    let source;
    let busy = false;
    function register(name, handler) {
      ipcMain.handle(name, async (event, input) => {
        if (!trusted(event) || busy) throw new Error('Finish the current operation first.');
        busy = true;
        try {
          return await handler(input);
        } finally {
          busy = false;
        }
      });
    }

    const profiles = require('./provider.cjs').profileStore(join(app.getPath('userData'), 'provider.json'), safeStorage);
    register('provider:load', () => profiles.load());
    register('provider:save', input => profiles.save(input));
    register('editor:open', async () => {
      if (!workspace) throw new Error('Open a repository first.');
      const result = await dialog.showOpenDialog(window, { defaultPath: workspace, properties: ['openFile'] });
      if (result.canceled) return null;
      source = await readSource(workspace, result.filePaths[0]);
      return { name: source.name, text: source.text };
    });
    register('editor:save', async text => {
      if (!source || typeof text !== 'string' || text.includes('\0') || Buffer.byteLength(text) > 24000)
        throw new Error('Select a source file and keep it under 24 KB.');
      await applyEdit(source, { updated: text });
      source = await readSource(workspace, source.file);
      selected = []; discovered = []; plan = undefined;
    });
    register('review:choose', async () => {
      const result = await dialog.showOpenDialog(window, { properties: ['openDirectory'] });
      if (result.canceled) return null;
      const report = await reviewWorkspace(result.filePaths[0]);
      workspace = report.root;
      discovered = []; selected = []; plan = undefined;
      source = undefined;
      return report;
    });
    ipcMain.handle('review:refresh', event => {
      if (!trusted(event) || !workspace) throw new Error('Choose a workspace first.');
      return reviewWorkspace(workspace);
    });
    register('agent:discover', async input => {
      if (!workspace) throw new Error('Open a repository first.');
      plan = undefined; selected = []; discovered = [];
      discovered = await workflow.discover(workspace, input?.task);
      return discovered.map(({name, text}) => ({ name, text }));
    });
    register('agent:context', async names => {
      plan = undefined; selected = [];
      if (!Array.isArray(names) || new Set(names).size !== names.length) throw new Error('Select context files.');
      const files = names.map(name => {
        const file = discovered.find(file => file.name === name);
        if (!file) throw new Error('Rediscover context first.');
        return file;
      });
      const context = workflow.contextFor(files);
      selected = files;
      return context;
    });
    register('agent:propose', async input => {
      plan = undefined;
      const context = workflow.contextFor(selected);
      const base = input?.base;
      const key = input?.key || await profiles.credentials(base);
      const response = await proposeWorkspace({ key, base, model: input?.model, task: input?.task, context });
      plan = workflow.planEdits(selected, response);
      return plan.map(({ snapshot, edit }) => ({ name: snapshot.name, before: edit.find, after: edit.replacement, summary: edit.summary }));
    });
    register('agent:apply', async () => {
      if (!plan) throw new Error('Generate and review a patch first.');
      const confirm = await dialog.showMessageBox(window, {
        type: 'question', buttons: ['Cancel', 'Apply patch'], defaultId: 0, cancelId: 0,
        message: 'Apply all reviewed changes?', detail: plan.map(entry => entry.snapshot.file).join('\n'),
      });
      if (confirm.response !== 1) return false;
      const approved = plan; plan = undefined;
      await workflow.applyPlan(approved, journalFile);
      selected = []; discovered = [];
      return approved.map(({ snapshot }) => snapshot.name);
    });
    register('review:copy-handoff', text => {
      if (typeof text !== 'string' || !text || text.length > 262144) {
        throw new Error('The handoff is empty or too large to copy.');
      }
      return clipboard.writeText(text);
    });
    register('agent:test', async command => {
      if (!workspace) throw new Error('Open a repository first.');
      if (typeof command !== 'string') throw new Error('Enter a test command.');
      const confirm = await dialog.showMessageBox(window, {
        type: 'warning', buttons: ['Cancel', 'Run command'], defaultId: 0, cancelId: 0,
        message: 'Run this command with your user permissions?', detail: workspace + '\n\n' + command,
      });
      if (confirm.response !== 1) return null;
      return runTest(workspace, command);
    });
    register('agent:recovery-status', async () => {
      const journal = await workflow.loadJournal(journalFile);
      return journal && !['complete', 'recovered'].includes(journal.state) ? { root: journal.root, file: journalFile, names: journal.entries.map(entry => entry.name) } : null;
    });
    register('agent:recover', async () => {
      const journal = await workflow.loadJournal(journalFile);
      if (!journal) return null;
      const confirm = await dialog.showMessageBox(window, {
        type: 'question', buttons: ['Cancel', 'Restore originals'], defaultId: 0, cancelId: 0,
        message: 'Recover the interrupted patch?', detail: journal.root + '\nFiles edited since application will be preserved and reported as conflicts.',
      });
      if (confirm.response !== 1) return null;
      return workflow.recover(journalFile);
    });
    return window.loadFile(page);
  }).catch(error => {
    dialog.showErrorBox('Vertex could not start', error.message);
    app.quit();
  });
}
app.on('window-all-closed', () => app.quit());
