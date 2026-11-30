const { spawn, spawnSync } = require('node:child_process');
const { cp, mkdtemp, rm } = require('node:fs/promises');
const path = require('node:path');

const windowsStartupBreakpoint = 0x80000003;

function runElectron(executable) {
  const child = spawn(executable, [__dirname, ...process.argv.slice(2)], { stdio: 'inherit' });
  const signals = ['SIGINT', 'SIGTERM'];
  const forward = signals.map(signal => () => child.kill(signal));
  signals.forEach((signal, index) => process.on(signal, forward[index]));

  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => {
      signals.forEach((name, index) => process.removeListener(name, forward[index]));
      if (signal) console.error(`Electron exited on ${signal}.`);
      resolve(code ?? 1);
    });
  });
}

async function start() {
  let executable = require('electron');
  let runtimeDir;

  try {
    if (process.platform === 'win32' && !process.env.ELECTRON_OVERRIDE_DIST_PATH) {
      // Probe the native runtime before launching the example or creating a room.
      const probe = spawnSync(executable, ['--version'], { windowsHide: true, timeout: 15_000 });
      if (probe.status !== null && (probe.status >>> 0) === windowsStartupBreakpoint) {
        const localAppData = process.env.LOCALAPPDATA;
        if (!localAppData || !path.isAbsolute(localAppData)) {
          throw new Error('Electron exited with 0x80000003. Set LOCALAPPDATA to your local Windows profile directory.');
        }
        console.info('Electron could not start from the checkout. Trying the runtime from the local Windows profile.');
        runtimeDir = await mkdtemp(path.join(localAppData, 'agilframe-electron-'));
        await cp(path.dirname(executable), runtimeDir, { recursive: true });
        executable = path.join(runtimeDir, path.basename(executable));
      }
    }

    const code = await runElectron(executable);
    if (process.platform === 'win32' && (code >>> 0) === windowsStartupBreakpoint) {
      console.error('Electron exited with 0x80000003. See the Windows startup steps in agil/core/docs/electron.md.');
    }
    return code;
  } finally {
    if (runtimeDir) {
      await rm(runtimeDir, { recursive: true, force: true, maxRetries: 5 }).catch(error => {
        console.warn(`Could not remove the temporary Electron runtime (${error.code}): ${runtimeDir}`);
      });
    }
  }
}

start().then(code => {
  process.exitCode = code;
}).catch(error => {
  console.error(`Could not start Electron: ${error.message}`);
  process.exitCode = 1;
});
