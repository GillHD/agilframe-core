/**
 * AgilFrame + Electron — минимальный корректный пример.
 *
 * Что важно для WebRTC в Electron:
 *  - contextIsolation:true, nodeIntegration:false, sandbox:true;
 *  - обработчик разрешений (камера/микрофон/экран);
 *  - setDisplayMediaRequestHandler для getDisplayMedia (иначе screen share молчит);
 *  - автоплей без жеста (для тестового стенда);
 *  - открываем /embed.html на самом Core. Сигналинг требует HTTP(S) origin.
 *
 * Запуск:
 *   cd examples/electron && npm install
 *   AGIL_SERVER_URL=http://localhost:8787 npm start
 *   (опционально AGIL_TOKEN=<join token>, если комната закрыта)
 */
const { app, BrowserWindow, session, desktopCapturer } = require('electron');
const path = require('node:path');

const SERVER_URL = process.env.AGIL_SERVER_URL || 'http://localhost:8787';
const TOKEN = process.env.AGIL_TOKEN || '';
const ROOM = process.env.AGIL_ROOM || 'electron-demo';
const TENANT = process.env.AGIL_TENANT || 'demo';

function serverOrigin() {
  try {
    const server = new URL(SERVER_URL);
    if (['http:', 'https:'].includes(server.protocol) && !server.username && !server.password) {
      return server.origin;
    }
  } catch {
    // Show the configuration error in the app window.
  }
  return null;
}

const origin = serverOrigin();

function isCorePage(url) {
  if (!origin) return false;
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

async function loadCall(win) {
  try {
    if (!origin) throw new Error('Укажите адрес Core с http:// или https://.');
    let room = ROOM;
    let token = TOKEN;
    if (!token) {
      const response = await fetch(new URL('/v1/rooms', origin), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tenantId: TENANT, name: ROOM }),
        redirect: 'error',
        signal: AbortSignal.timeout(12_000),
      }).catch(() => { throw new Error('Не удалось подключиться к Core.'); });
      if (!response.ok) throw new Error(`Core отклонил создание комнаты (HTTP ${response.status}).`);
      const data = await response.json().catch(() => { throw new Error('Core вернул некорректный ответ.'); });
      room = data?.room?.id;
      token = data?.token;
      if (typeof room !== 'string' || !room || typeof token !== 'string' || !token) {
        throw new Error('Core не вернул комнату и токен для входа.');
      }
    }
    const call = new URL('/embed.html', origin);
    call.search = new URLSearchParams({ tenant: TENANT, room, name: 'Electron', theme: 'auto' }).toString();
    // The embed consumes this fragment and removes it from the address bar.
    call.hash = new URLSearchParams({ handoff: token }).toString();
    await win.loadURL(call.href).catch(() => { throw new Error('Не удалось открыть страницу звонка.'); });
  } catch (error) {
    if (!win.isDestroyed()) {
      await win.loadFile(path.join(__dirname, 'index.html'), { query: { server: origin ?? '', error: error.message } })
        .catch(() => console.error('Не удалось отобразить сообщение об ошибке подключения к Core.'));
    }
  }
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 360,
    minHeight: 480,
    backgroundColor: '#0b0f17',
    title: 'AgilFrame (Electron)',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      autoplayPolicy: 'no-user-gesture-required',
    },
  });

  void loadCall(win);
}

app.whenReady().then(() => {
  const ses = session.defaultSession;
  const allowed = new Set(['media', 'display-capture', 'clipboard-read', 'clipboard-sanitized-write', 'fullscreen']);
  ses.setPermissionRequestHandler((webContents, permission, callback, details) => {
    callback(allowed.has(permission) && isCorePage(details.requestingUrl || webContents?.getURL()));
  });
  ses.setPermissionCheckHandler((_webContents, permission, requestingOrigin) => allowed.has(permission) && isCorePage(requestingOrigin));

  // getDisplayMedia(): Electron не показывает picker сам — выбираем первый экран
  // (в реальном приложении покажите свой выбор source-а).
  ses.setDisplayMediaRequestHandler(
    (request, callback) => {
      if (!isCorePage(request.securityOrigin)) {
        callback({});
        return;
      }
      desktopCapturer
        .getSources({ types: ['screen', 'window'], thumbnailSize: { width: 0, height: 0 } })
        .then((sources) => {
          const screen = sources.find((source) => source.id.startsWith('screen:')) ?? sources[0];
          callback(screen ? { video: screen, audio: 'loopback' } : {});
        })
        .catch(() => callback({}));
    },
    { useSystemPicker: false },
  );

  // Безопасность навигации: не пускаем окно на чужие origin'ы.
  app.on('web-contents-created', (_event, contents) => {
    const keepCoreOrigin = (event, url) => {
      if (!isCorePage(url)) event.preventDefault();
    };
    contents.on('will-navigate', keepCoreOrigin);
    contents.on('will-redirect', keepCoreOrigin);
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  });

  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
