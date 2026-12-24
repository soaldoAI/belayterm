/**
 * Drives the running app through the DevTools protocol, as a user would: wait for things on
 * screen, click them, type, and look. Every step that a user would see gets a screenshot in
 * /out. Exits non-zero on the first failed check, or if the window logged any error.
 *
 * Runs inside the desktop container (desktop.sh), where the app is on port 9222.
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// Overridable so the same driver can run a scenario against real hosts (a manual check, kept
// out of the repository because it names them). The UI test uses the defaults.
const OUT = process.env.BT_OUT ?? '/out';
const SCENARIO = process.env.BT_SCENARIO ? pathToFileURL(process.env.BT_SCENARIO).href : './scenario.mjs';
let step = 0;
const consoleErrors = [];

async function pageTarget() {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const targets = await (await fetch('http://127.0.0.1:9222/json')).json();
      const page = targets.find((target) => target.type === 'page' && target.url.startsWith('app://belayterm/'));
      if (page) return page;
    } catch {
      // Not up yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('the app window never appeared');
}

const target = await pageTarget();
const socket = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  socket.onopen = resolve;
  socket.onerror = reject;
});

let nextId = 1;
const pending = new Map();
socket.onmessage = (message) => {
  const data = JSON.parse(String(message.data));
  if (data.id !== undefined) {
    const waiter = pending.get(data.id);
    pending.delete(data.id);
    if (data.error) waiter?.reject(new Error(data.error.message));
    else waiter?.resolve(data.result);
  } else if (data.method === 'Runtime.consoleAPICalled' && data.params.type === 'error') {
    consoleErrors.push(data.params.args.map((arg) => arg.value ?? arg.description).join(' '));
  } else if (data.method === 'Runtime.exceptionThrown') {
    consoleErrors.push(data.params.exceptionDetails.exception?.description ?? data.params.exceptionDetails.text);
  } else if (data.method === 'Log.entryAdded' && data.params.entry.level === 'error') {
    consoleErrors.push(data.params.entry.text);
  }
};

function send(method, params = {}) {
  const id = nextId++;
  socket.send(JSON.stringify({ id, method, params }));
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
}

await send('Runtime.enable');
await send('Log.enable');
await send('Page.enable');

/** Evaluates an expression in the window and returns its value. */
async function js(expression) {
  const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) {
    throw new Error(`in the window: ${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`);
  }
  return result.result.value;
}

async function until(description, expression, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await js(expression)) return;
    if (Date.now() > deadline) {
      await shot(`FAILED-${description.replace(/\W+/g, '-')}`);
      throw new Error(`timed out waiting for: ${description}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

async function shot(name) {
  step += 1;
  const { data } = await send('Page.captureScreenshot', { format: 'png' });
  const file = `${OUT}/${String(step).padStart(2, '0')}-${name}.png`;
  writeFileSync(file, Buffer.from(data, 'base64'));
}

let checks = 0;
function check(description, condition) {
  checks += 1;
  if (!condition) throw new Error(`check failed: ${description}`);
  console.log(`  ✓ ${description}`);
}

/** Clicks the centre of an element, with real mouse events, as a user would. */
async function click(selector) {
  const box = await js(`(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element) return null;
    element.scrollIntoView({ block: 'center' });
    const r = element.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  if (box === null) throw new Error(`nothing to click at ${selector}`);
  for (const type of ['mousePressed', 'mouseReleased']) {
    await send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 });
  }
}

async function rightClick(selector) {
  const box = await js(`(() => {
    const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
    return { x: r.left + 20, y: r.top + r.height / 2 };
  })()`);
  for (const type of ['mousePressed', 'mouseReleased']) {
    await send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'right', clickCount: 1 });
  }
}

async function typeText(text) {
  await send('Input.insertText', { text });
}

/** A key press as a keyboard sends it: Enter carries "\r", which is what submits a form. */
const KEY_TEXT = { Enter: '\r' };
async function key(name, code = name, keyCode = 0) {
  const text = KEY_TEXT[name];
  await send('Input.dispatchKeyEvent', {
    type: text === undefined ? 'rawKeyDown' : 'keyDown',
    key: name,
    code,
    windowsVirtualKeyCode: keyCode,
    ...(text === undefined ? {} : { text, unmodifiedText: text }),
  });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code, windowsVirtualKeyCode: keyCode });
}

/** The host row whose name is `alias`, as a CSS-free expression. */
const hostRow = (alias) =>
  `[...document.querySelectorAll('.bt-tree__host')].find((row) => row.querySelector('.bt-tree__name')?.textContent === ${JSON.stringify(alias)})`;
const hostState = (alias) => `${hostRow(alias)}?.dataset.state`;
const sessionNames = (alias) =>
  `[...(${hostRow(alias)}?.querySelectorAll('.bt-tree__session .bt-tree__name') ?? [])].map((node) => node.textContent)`;

/** Marks a row so it can be clicked by selector. */
async function tag(alias) {
  await js(`(() => { document.querySelectorAll('[data-e2e]').forEach((n) => n.removeAttribute('data-e2e')); ${hostRow(alias)}.setAttribute('data-e2e', 'row'); })()`);
}

/**
 * Keys pressed through X, as a keyboard would: they reach the app's menu shortcuts, which
 * CDP key events skip. The belayterm window is focused first; there is no window manager.
 */
function realKeys(...keys) {
  const window = execFileSync('xdotool', ['search', '--onlyvisible', '--name', '^belayterm'], { encoding: 'utf8' }).trim().split('\n')[0];
  execFileSync('xdotool', ['windowfocus', '--sync', window]);
  execFileSync('xdotool', ['key', '--clearmodifiers', ...keys]);
}

// Real key presses go through X, so only the Linux run (desktop.sh) has them.
export const api = {
  js, until, shot, check, click, rightClick, typeText, key, tag, hostRow, hostState, sessionNames, send,
  realKeys: process.platform === 'linux' ? realKeys : null,
};

try {
  const scenario = await import(SCENARIO);
  await scenario.default(api);
  if (consoleErrors.length > 0) {
    throw new Error(`the window logged errors:\n  ${consoleErrors.join('\n  ')}`);
  }
  console.log(`\n${checks} checks passed`);
  socket.close();
  process.exit(0);
} catch (error) {
  console.error(`\n${error.message}`);
  if (consoleErrors.length > 0) console.error(`window errors:\n  ${consoleErrors.join('\n  ')}`);
  try {
    await shot('FAILED-final');
  } catch {
    // The window may be gone.
  }
  process.exit(1);
}
