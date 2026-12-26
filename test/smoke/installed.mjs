#!/usr/bin/env node
/**
 * The installer smoke test: install the installer the release just built, start the installed
 * app, and check it works — on the platform it was built for (DESIGN §5 item 12).
 *
 *   node test/smoke/installed.mjs <release dir> <out dir>
 *
 * Run by .github/workflows/release.yml on macOS, Windows and Linux, BEFORE anything is uploaded:
 * an installer that does not install, start and show its window never reaches a release. Also
 * runnable by hand on a matching machine.
 *
 * What it does, per platform:
 *   macOS    mount the .dmg for this machine's architecture, copy belayterm.app out of it as a
 *            user would, check its code signature is intact (ad-hoc: the build is unsigned, but
 *            an Apple-silicon Mac refuses to run a binary with a broken one) and that it is
 *            built for the architecture it claims.
 *   Windows  run the NSIS installer silently, as the current user.
 *   Linux    install the .deb with apt (which sets up Chromium's sandbox helper the way a real
 *            install does: nothing here runs with --no-sandbox).
 * Then, everywhere: start the INSTALLED app with an empty home holding one ~/.ssh/config host
 * (on Windows, the machine's real home: see useRealHome),
 * reach its window over the DevTools protocol, and check the host list is drawn, the window
 * is the app's own page, and nothing logged an error. A screenshot goes in <out dir>.
 * On Windows the app is then uninstalled silently, and the install folder must be gone.
 *
 * No dependencies: Node's own WebSocket and child_process (CLAUDE.md: dependencies are a
 * liability). The app is never pointed at a real host; the config names example.com.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

const [releaseDir = 'release', outDir = 'smoke-out'] = process.argv.slice(2);
mkdirSync(outDir, { recursive: true });
const PORT = 9223;
const failures = [];

function check(name, ok) {
  console.log(`  ${ok ? '✓' : '✗'} ${name}`);
  if (!ok) failures.push(name);
}

function run(file, args, options = {}) {
  return execFileSync(file, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options });
}

function installer(pattern) {
  const found = readdirSync(releaseDir).filter((name) => pattern.test(name));
  if (found.length !== 1) {
    throw new Error(`expected one installer matching ${String(pattern)} in ${releaseDir}, found: ${found.join(', ') || 'none'}`);
  }
  return join(releaseDir, found[0]);
}

/** An empty home with one host in ~/.ssh/config, so the host list has something to show. */
function makeHome() {
  const home = mkdtempSync(join(tmpdir(), 'belayterm-smoke-'));
  mkdirSync(join(home, '.ssh'), { recursive: true });
  writeFileSync(join(home, '.ssh', 'config'), 'Host smoke\n    HostName smoke.example.com\n    User alice\n', { mode: 0o600 });
  return home;
}

/**
 * Windows: the user's own home, with the test's one host written to ~/.ssh/config. Refuses
 * when there is already a config there: this is for a clean machine such as a CI runner, and
 * never overwrites or edits a real one.
 */
function useRealHome() {
  const home = homedir();
  const ssh = join(home, '.ssh');
  const config = join(ssh, 'config');
  if (existsSync(config)) {
    throw new Error(`${config} exists; on Windows the smoke test needs a machine with no ssh config (a CI runner)`);
  }
  const madeFolder = !existsSync(ssh);
  mkdirSync(ssh, { recursive: true });
  writeFileSync(config, 'Host smoke\n    HostName smoke.example.com\n    User alice\n');
  return {
    home,
    cleanHome: () => {
      rmSync(config, { force: true });
      if (madeFolder) {
        rmSync(ssh, { recursive: true, force: true });
      }
    },
  };
}

/** Installs, and answers where the installed app's executable is. */
function install() {
  if (process.platform === 'darwin') {
    const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
    const dmg = installer(arch === 'arm64' ? /^belayterm-mac-arm64\.dmg$/ : /^belayterm-mac-x64\.dmg$/);
    console.log(`Installing ${dmg}`);
    const mount = mkdtempSync(join(tmpdir(), 'belayterm-dmg-'));
    run('hdiutil', ['attach', dmg, '-nobrowse', '-readonly', '-mountpoint', mount]);
    const apps = mkdtempSync(join(tmpdir(), 'belayterm-apps-'));
    run('ditto', [join(mount, 'belayterm.app'), join(apps, 'belayterm.app')]);
    run('hdiutil', ['detach', mount]);
    const app = join(apps, 'belayterm.app');
    let signatureOk = true;
    try {
      run('codesign', ['--verify', '--deep', '--strict', app]);
    } catch (error) {
      signatureOk = false;
      console.log(String(error.stderr ?? error));
    }
    check('the app\'s code signature is intact (ad-hoc until it is signed)', signatureOk);
    // An ad-hoc seal with the hardened runtime cannot start on a real Mac: library validation
    // refuses the app's own Electron Framework ("different Team IDs", macOS 26.7, first
    // tester). GitHub's runners do not enforce that, so a launch here would pass anyway;
    // check the flags instead. A Developer ID build has a Team ID and keeps the runtime.
    // codesign -dv describes the signature on stderr.
    const described = spawnSync('codesign', ['-dv', app], { encoding: 'utf8' }).stderr;
    const adhoc = /Signature=adhoc/.test(described);
    const runtime = /flags=0x[0-9a-f]+\([^)]*\bruntime\b/.test(described);
    check(`an ad-hoc build does not ask for the hardened runtime (${adhoc ? 'ad-hoc' : 'signed'}, runtime ${runtime ? 'on' : 'off'})`, !(adhoc && runtime));
    const binary = join(app, 'Contents', 'MacOS', 'belayterm');
    const archs = run('lipo', ['-archs', binary]).trim();
    check(`the app is built for ${arch} (lipo says "${archs}")`, archs.split(' ').includes(arch));
    return {
      executable: binary,
      // What a user does to update: replace the app with the one from the new disk image.
      reinstall: () => {
        rmSync(app, { recursive: true, force: true });
        const again = mkdtempSync(join(tmpdir(), 'belayterm-dmg-'));
        run('hdiutil', ['attach', dmg, '-nobrowse', '-readonly', '-mountpoint', again]);
        run('ditto', [join(again, 'belayterm.app'), app]);
        run('hdiutil', ['detach', again]);
      },
      uninstall: () => rmSync(apps, { recursive: true, force: true }),
    };
  }
  if (process.platform === 'win32') {
    const exe = installer(/\.exe$/);
    // A copy already running would take this script's launch over (a second launch hands over
    // and exits 0), so refuse rather than touch it. Any copy seen AFTER installing was then
    // started by the installer this script ran.
    if (runningCopies().length > 0) {
      throw new Error('belayterm is already running on this machine; quit it before running the smoke test');
    }
    console.log(`Installing ${exe}`);
    run(exe, ['/S']);
    // First Windows smoke test: the installed app exited 0 at once, which is what a second
    // launch does when a copy is already running.
    const started = runningCopies();
    console.log(`  (copies of belayterm running after the install: ${started.length})`);
    for (const pid of started) {
      execFileSync('taskkill', ['/PID', pid, '/T', '/F'], { stdio: 'ignore' });
    }
    const folder = join(process.env.LOCALAPPDATA ?? '', 'Programs', 'belayterm');
    const executable = join(folder, 'belayterm.exe');
    check('the installer put belayterm.exe in the user\'s Programs folder', existsSync(executable));
    return {
      executable,
      // Running the new installer over the old one, as an update does: NSIS runs the old
      // uninstaller first, which is exactly where settings could be lost.
      reinstall: () => {
        run(exe, ['/S']);
        for (const pid of runningCopies()) {
          execFileSync('taskkill', ['/PID', pid, '/T', '/F'], { stdio: 'ignore' });
        }
      },
      uninstall: () => {
        const uninstaller = readdirSync(folder).find((name) => /^Uninstall .*\.exe$/.test(name));
        check('the install has an uninstaller', uninstaller !== undefined);
        if (uninstaller !== undefined) {
          run(join(folder, uninstaller), ['/S']);
          // The uninstaller copies itself elsewhere and returns at once; give it time.
          const deadline = Date.now() + 60_000;
          while (existsSync(executable) && Date.now() < deadline) {
            execFileSync(process.execPath, ['-e', 'setTimeout(() => {}, 1000)']);
          }
          check('uninstalling removed the app', !existsSync(executable));
        }
      },
    };
  }
  const deb = installer(/\.deb$/);
  console.log(`Installing ${deb}`);
  const asRoot = (args, options) => (process.getuid?.() === 0 ? run(args[0], args.slice(1), options) : run('sudo', args, options));
  asRoot(['apt-get', 'install', '-y', '-qq', `./${deb}`], { stdio: 'inherit' });
  const executable = '/opt/belayterm/belayterm';
  check('the package installed /opt/belayterm/belayterm', existsSync(executable));
  return {
    executable,
    reinstall: () => asRoot(['apt-get', 'install', '-y', '-qq', '--reinstall', `./${deb}`], { stdio: 'inherit' }),
    uninstall: () => asRoot(['apt-get', 'remove', '-y', '-qq', 'belayterm']),
  };
}

async function pageTarget() {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
      const page = targets.find((target) => target.type === 'page');
      if (page !== undefined) return page;
    } catch {
      // Not up yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error('the installed app never opened a window');
}

function devtools(url) {
  const socket = new WebSocket(url);
  let next = 0;
  const pending = new Map();
  const errors = [];
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data));
    if (message.id !== undefined) {
      pending.get(message.id)?.(message);
      pending.delete(message.id);
    } else if (message.method === 'Runtime.exceptionThrown') {
      errors.push(message.params.exceptionDetails.text);
    } else if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
      errors.push(message.params.args.map((arg) => arg.value ?? arg.description).join(' '));
    }
  });
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      next += 1;
      pending.set(next, resolve);
      socket.send(JSON.stringify({ id: next, method, params }));
    });
  const opened = new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve);
    socket.addEventListener('error', reject);
  });
  return { opened, send, errors, close: () => socket.close() };
}

/**
 * Starts the installed app, runs `body` against its page over DevTools, and stops it.
 * Answers the app's output.
 */
async function withApp(executable, env, label, body) {
  const prefix = process.platform === 'linux' ? ['xvfb-run', '-a'] : [];
  const command = [...prefix, executable, `--remote-debugging-port=${PORT}`, '--remote-allow-origins=*'];
  console.log(`Starting the installed app (${label})`);
  // Its own process group (POSIX), so stopping it stops the app and not only xvfb-run: a
  // leftover app held this script open after every check had passed (first local run).
  const app = spawn(command[0], command.slice(1), { env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
  let log = '';
  app.stdout.on('data', (chunk) => (log += chunk));
  app.stderr.on('data', (chunk) => (log += chunk));
  let exited = null;
  app.on('exit', (code, signal) => {
    exited = code ?? signal;
    log += `\n[smoke] the app exited: code ${String(code)}, signal ${String(signal)}\n`;
  });
  app.on('error', (error) => (log += `\n[smoke] could not start the app: ${String(error)}\n`));

  try {
    const page = await pageTarget();
    check(`${label}: the window is the app's own page (app://belayterm)`, page.url.startsWith('app://belayterm/'));
    const tools = devtools(page.webSocketDebuggerUrl);
    await tools.opened;
    await tools.send('Runtime.enable');
    const evaluate = async (expression) =>
      (
        await tools.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      ).result?.result?.value;
    const deadline = Date.now() + 30_000;
    let names = [];
    while (Date.now() < deadline) {
      names = (await evaluate(`[...document.querySelectorAll('.bt-tree__host .bt-tree__name')].map((n) => n.textContent)`)) ?? [];
      if (names.length > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    check(`${label}: the host list shows the host from ~/.ssh/config (${JSON.stringify(names)})`, JSON.stringify(names) === '["smoke"]');
    await body(evaluate, tools);
    check(`${label}: nothing logged an error${tools.errors.length > 0 ? `: ${tools.errors.join(' | ')}` : ''}`, tools.errors.length === 0);
    tools.close();
  } catch (error) {
    check(`${label}: ${String(error)}`, false);
    if (exited !== null && process.platform === 'win32') {
      diagnoseEarlyExit(executable, env);
    }
  } finally {
    check(`${label}: the app was still running when the checks ended`, exited === null);
    stop(app);
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  return log;
}

async function main() {
  const { executable, reinstall, uninstall } = install();
  // Windows: an app given a made-up USERPROFILE exits 0 within 150 ms, while the same app
  // run with the real one starts and stays up (smoke test 4, by the logged diagnosis below):
  // a Windows profile is more than a folder. So on Windows the app keeps the real home, and
  // the test's one host goes in its ~/.ssh/config, only where there is none, removed after.
  const { home, cleanHome } = process.platform === 'win32' ? useRealHome() : { home: makeHome(), cleanHome: null };
  const env = {
    ...process.env,
    ...(process.platform === 'win32' ? {} : { HOME: home }),
    // Electron's own logging to stderr.
    ELECTRON_ENABLE_LOGGING: '1',
  };

  let log = '';
  try {
    log += await withApp(executable, env, 'first start', async (evaluate, tools) => {
      check('the renderer has no Node (sandbox on)', (await evaluate('typeof require')) === 'undefined');
      check('the preload bridge is there', (await evaluate('typeof window.belayterm?.hosts?.list')) === 'function');
      // Add host: the + button opens it, and main checks and previews a host. Nothing is
      // written: that needs a yes in a native dialog, which this test never gives.
      await evaluate(`document.querySelector('.bt-add-host')?.click()`);
      await new Promise((resolve) => setTimeout(resolve, 500));
      check('the + button opens Add host', (await evaluate(`document.querySelector('.bt-addhost') !== null`)) === true);
      const preview = await evaluate(
        `window.belayterm.hosts.previewNew({ template: 'plain', alias: 'smoke-new', hostName: '10.0.0.42', user: 'alice', port: null, identityFile: null, jumpHost: null, region: null, profile: null, project: null, zone: null })`,
      );
      check(`main previews a new host (${JSON.stringify(preview)})`, preview?.ok === true && preview.text.startsWith('Host smoke-new\n'));
      // The terminal panel (2026-12-26): node-pty's native part loads from the INSTALLED app
      // (outside app.asar), starts the user's shell, runs a command and prints its answer.
      const local = await evaluate(`(async () => {
        const api = window.belayterm.local;
        const out = [];
        const stop = api.onEvent((e) => { if (e.kind === 'output') out.push(new TextDecoder().decode(e.data)); });
        const opened = await api.open(80, 24);
        if (!opened.ok) { stop(); return 'open: ' + opened.problem; }
        const windows = navigator.userAgent.includes('Windows');
        await api.input(opened.termId, windows ? 'echo "smoke-$(6*7)"\\r' : 'echo "smoke-$((6*7))"\\r');
        for (let i = 0; i < 300 && !out.join('').includes('smoke-42'); i++) await new Promise((r) => setTimeout(r, 100));
        await api.close(opened.termId);
        stop();
        return out.join('').includes('smoke-42') ? 'ok' : 'no answer: ' + JSON.stringify(out.join('').slice(-300));
      })()`);
      check(`a terminal on this computer starts its shell and runs a command (${local})`, local === 'ok');
      const shot = await tools.send('Page.captureScreenshot', { format: 'png' });
      writeFileSync(join(outDir, `installed-${process.platform}-${process.arch}.png`), Buffer.from(shot.result.data, 'base64'));
      // Settings, changed the way the Settings page changes them.
      await evaluate(`window.belayterm.settings.setAppearance('light')`);
      await evaluate(`window.belayterm.settings.setUpdateCheck(false)`);
      check(
        'settings changed in the app',
        (await evaluate(`window.belayterm.settings.getAppearance()`)) === 'light' &&
          (await evaluate(`window.belayterm.settings.getUpdates().then((u) => u.enabled)`)) === false,
      );
    });

    console.log('Installing again over the top, as an update does');
    reinstall();

    log += await withApp(executable, env, 'after reinstalling', async (evaluate) => {
      const appearance = await evaluate(`window.belayterm.settings.getAppearance()`);
      const updates = await evaluate(`window.belayterm.settings.getUpdates().then((u) => u.enabled)`);
      check(`settings survive installing over the old version (appearance ${String(appearance)}, update check ${String(updates)})`, appearance === 'light' && updates === false);
      // Leave the machine as found.
      await evaluate(`window.belayterm.settings.setAppearance('dark')`);
      await evaluate(`window.belayterm.settings.setUpdateCheck(true)`);
    });
  } finally {
    writeFileSync(join(outDir, `app-log-${process.platform}.txt`), log);
    try {
      uninstall();
    } catch (error) {
      check(`uninstall: ${String(error)}`, false);
    }
    if (cleanHome !== null) {
      cleanHome();
    } else {
      rmSync(home, { recursive: true, force: true });
    }
  }

  if (failures.length > 0) {
    console.log(`\n${failures.length} check(s) failed. The app's own output:\n${log.slice(-4000)}`);
    process.exit(1);
  }
  console.log('\nThe installed app works, and keeps its settings across an update.');
  process.exit(0);
}

/**
 * The installed Windows app exited 0 at once and printed nothing (smoke tests 1-3, even with
 * ELECTRON_ENABLE_LOGGING: a GUI-subsystem exe's stderr is not the pipe). Run it again with
 * Chromium's log written to a FILE, verbose, and print that; then once more with the real
 * home, to see whether the test's own HOME/USERPROFILE is what it objects to.
 */
function diagnoseEarlyExit(executable, env) {
  for (const [label, environment] of [
    ['test home', env],
    ['real home', { ...process.env, ELECTRON_ENABLE_LOGGING: '1' }],
  ]) {
    const file = join(outDir, `electron-debug-${label.replace(' ', '-')}.log`);
    const started = Date.now();
    let status = 'still running after 20s';
    try {
      execFileSync(executable, ['--enable-logging', `--log-file=${file}`, '--v=1'], {
        env: environment,
        timeout: 20_000,
        stdio: 'ignore',
      });
      status = 'exit 0';
    } catch (error) {
      status = error.code === 'ETIMEDOUT' ? 'still running after 20s' : `exit ${String(error.status)}`;
    }
    console.log(`\n---- diagnosis, ${label}: ${status} after ${Date.now() - started} ms ----`);
    if (existsSync(file)) {
      console.log(readFileSync(file, 'utf8').split(/\r?\n/).slice(-80).join('\n'));
    } else {
      console.log('(no log file was written)');
    }
    for (const pid of runningCopies()) {
      execFileSync('taskkill', ['/PID', pid, '/T', '/F'], { stdio: 'ignore' });
    }
  }
}

/** The process ids of running belayterm.exe (Windows only). */
function runningCopies() {
  const out = run('tasklist', ['/FI', 'IMAGENAME eq belayterm.exe', '/FO', 'CSV', '/NH']);
  return out
    .split(/\r?\n/)
    .map((line) => line.split('","'))
    .filter((fields) => fields.length > 1 && fields[0].replace(/^"/, '').toLowerCase() === 'belayterm.exe')
    .map((fields) => fields[1]);
}

/** Stops the app and everything it started. Only ever the process this script spawned. */
function stop(child) {
  if (child.pid === undefined || child.exitCode !== null) {
    return;
  }
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      process.kill(-child.pid, 'SIGTERM');
    }
  } catch {
    child.kill();
  }
}

await main();
