const { app, BrowserWindow, ipcMain, session } = require('electron');
const path = require('path');
const { updatePresence, clearPresence, connectRpc } = require('./rpc');
const { enableAdBlocking, AD_HIDING_CSS } = require('./adblock');

let mainWindow;

// Electron ships with Chromium's hardware media key handling off, so headphone
// buttons / keyboard play-pause keys never reach the page's Media Session.
// Must be set before the app is ready.
app.commandLine.appendSwitch('enable-features', 'HardwareMediaKeyHandling,MediaSessionService');
// Cloudflare Bot Management checks navigator.webdriver and the automation flag.
// These two switches remove both signals at the Chromium level.
app.commandLine.appendSwitch('disable-blink-features', 'AutomationControlled');
app.commandLine.appendSwitch('disable-features', 'IsolateOrigins,site-per-process');

function createWindow() {
  const scSession = session.fromPartition('persist:soundcloud');

  // Strip Electron/app tokens so Cloudflare sees a plain Chrome UA.
  const cleanUA = scSession.getUserAgent()
    .replace(/\s(Electron|soundcloud)\/\S+/gi, '');
  scSession.setUserAgent(cleanUA);

  // Inject browser-grade sec-ch-ua / sec-fetch-* headers that Electron omits.
  // Cloudflare's bot score drops significantly when these are present and consistent.
  const chromeVersion = cleanUA.match(/Chrome\/([\d]+)/)?.[1] ?? '130';
  scSession.webRequest.onBeforeSendHeaders({ urls: ['*://*.soundcloud.com/*'] }, (details, cb) => {
    const h = details.requestHeaders;
    h['sec-ch-ua'] = `"Chromium";v="${chromeVersion}", "Google Chrome";v="${chromeVersion}", "Not-A.Brand";v="99"`;
    h['sec-ch-ua-mobile'] = '?0';
    h['sec-ch-ua-platform'] = '"Windows"';
    if (!h['accept-language']) h['accept-language'] = 'en-US,en;q=0.9';
    // Remove the Electron-specific headers Cloudflare flags
    delete h['x-forwarded-for'];
    cb({ requestHeaders: h });
  });

  enableAdBlocking(scSession, { debug: !!process.env.SC_DEBUG_NET });

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    autoHideMenuBar: true,
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      partition: 'persist:soundcloud'
    }
  });

  // Inject stealth overrides into the MAIN world via CDP before any page script runs.
  // contextIsolation:true means the preload context is separate, so we must use
  // Page.addScriptToEvaluateOnNewDocument to reach the page's own JS environment.
  mainWindow.webContents.debugger.attach('1.3');
  mainWindow.webContents.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', {
    source: `
      // 1. navigator.webdriver = true is the #1 Cloudflare bot signal
      Object.defineProperty(navigator, 'webdriver', { get: () => false, configurable: true });

      // 2. Plugins list is empty in Electron; real Chrome has several
      Object.defineProperty(navigator, 'plugins', {
        get: () => Object.assign([
          { name: 'PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
          { name: 'Chrome PDF Viewer', filename: 'mhjfbmdgcfjbbpaeojofohoefgiehjai', description: '' },
          { name: 'Native Client', filename: 'internal-nacl-plugin', description: '' },
        ], { item: function(i) { return this[i]; }, namedItem: function(n) { return this.find(p => p.name === n) || null; }, refresh: function() {} }),
        configurable: true,
      });

      // 3. languages must match Accept-Language header
      Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'], configurable: true });

      // 4. chrome.runtime must exist (Cloudflare checks for it)
      if (!window.chrome) window.chrome = {};
      if (!window.chrome.runtime) window.chrome.runtime = { OnInstalledReason: {}, onConnect: { addListener: () => {} }, onMessage: { addListener: () => {} } };
    `,
  }).catch(() => {});

  mainWindow.webContents.on('did-finish-load', () => {
    mainWindow.webContents.insertCSS(AD_HIDING_CSS);
  });

  mainWindow.webContents.setUserAgent(cleanUA);
  mainWindow.loadURL('https://soundcloud.com');

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.whenReady().then(() => {
  connectRpc();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  clearPresence();
  if (process.platform !== 'darwin') app.quit();
});

// Receives now-playing updates pushed from the preload script running
// inside the SoundCloud page (title, artist, artwork, progress, playing state).
ipcMain.on('now-playing', (_event, payload) => {
  updatePresence(payload);
});

ipcMain.on('now-playing-cleared', () => {
  clearPresence();
});
