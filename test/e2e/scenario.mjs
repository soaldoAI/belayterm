import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';

/**
 * What a user does, in order. Each block is one thing they would try; each check is one thing
 * they would see. See driver.mjs for the helpers.
 */
export default async function scenario(ui) {
  const { js, until, shot, check, click, rightClick, typeText, key, tag, hostRow, hostState, sessionNames, send, realKeys } = ui;

  console.log('The window opens and lists the hosts from ~/.ssh/config');
  await until('the host list', `document.querySelectorAll('.bt-tree__host').length === 5`);

  // RTM F-12 (owner, 2026-12-23): a first start asks which hosts to show.
  console.log('First start asks which hosts to show; Show all keeps them all');
  await until('the first-start question', `document.querySelector('.bt-dialog')?.textContent.includes('found 5 hosts')`);
  await shot('host-choice');
  check('the safe answer, Show all, has the keyboard focus', await js(`document.activeElement?.textContent === 'Show all 5'`));
  await js(`[...document.querySelectorAll('.bt-dialog button')].find((b) => b.textContent === 'Show all 5').click()`);
  await until('the question answered', `document.querySelector('.bt-dialog') === null`);
  check(
    'hosts are in config order',
    JSON.stringify(await js(`[...document.querySelectorAll('.bt-tree__host .bt-tree__name')].map((n) => n.textContent)`)) ===
      JSON.stringify(['box', 'refused', 'changed', 'never-trusted', 'cloud-box']),
  );
  check('every host starts "not connected"', await js(`[...document.querySelectorAll('.bt-tree__host')].every((r) => r.dataset.state === 'idle')`));
  check(
    'the window is dark by default',
    await js(`(() => { const [r, g, b] = getComputedStyle(document.body).backgroundColor.match(/\\d+/g).map(Number); return r + g + b < 150; })()`),
  );
  await shot('start');

  // Owner 2026-12-27: "instead of connected first put sort". Sorting changes only what is drawn.
  console.log('Sort lists the hosts by name, and Your order puts them back');
  const hostNames = `[...document.querySelectorAll('.bt-tree__host .bt-tree__name')].map((n) => n.textContent)`;
  const chooseSort = (value) =>
    js(`(() => { const s = document.querySelector('.bt-host-sort__select'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, ${JSON.stringify(value)}); s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  check('the Sort menu replaces Connected first', await js(`document.querySelector('.bt-host-sort__select')?.value === 'own' && document.querySelector('.bt-connected-first') === null`));
  await chooseSort('name');
  await until('sorted A to Z', `JSON.stringify(${hostNames}) === ${JSON.stringify(JSON.stringify(['box', 'changed', 'cloud-box', 'never-trusted', 'refused']))}`);
  check('Name A–Z sorts the hosts by name', true);
  await shot('sort-name');
  await chooseSort('own');
  await until('back in config order', `JSON.stringify(${hostNames}) === ${JSON.stringify(JSON.stringify(['box', 'refused', 'changed', 'never-trusted', 'cloud-box']))}`);
  check('Your order puts them back, so the saved order was never changed', true);

  // Owner, 2026-12-23: About says whether a newer version exists. The test machine may have no
  // internet, so any settled answer passes; what must not happen is no line, or one stuck.
  console.log('About says whether this is the latest version');
  await js(`[...document.querySelectorAll('button, a')].find((b) => b.textContent.trim() === 'About belayterm').click()`);
  await until('the update line has an answer', `['current', 'failed', 'newer', 'unpublished'].includes(document.querySelector('.bt-about__update')?.dataset.update)`);
  check(`About answers: ${await js(`document.querySelector('.bt-about__update').textContent`)}`, true);
  await shot('about-update');
  await js(`[...document.querySelectorAll('.bt-dialog button')].find((b) => b.textContent === 'Close').click()`);
  await until('About closed', `document.querySelector('.bt-about__update') === null`);

  console.log('Connecting with the ▶ button turns the host green and lists its (no) sessions');
  await tag('box');
  await click('[data-e2e="row"] .bt-tree__connect');
  await until('box connected', `${hostState('box')} === 'connected'`);
  await until('box sessions listed', `${hostRow('box')}.textContent.includes('no tmux sessions yet')`);
  // Screenshot first. On GitHub's macOS runner, a window nobody is looking at went on
  // answering the old dot colour (amber, then grey) for a row already marked connected with
  // its ● glyph, while the screenshot taken just after showed it green. Capturing a frame
  // brings the page up to date; the colour is then read from what is on screen, by the same rule.
  await shot('connected');
  const dot = await js(`(() => { const d = ${hostRow('box')}.querySelector('.bt-tree__state'); return { color: getComputedStyle(d).color, theme: document.documentElement.dataset.theme ?? '(none)', text: d.textContent }; })()`);
  check(
    `the connected dot is green (${JSON.stringify(dot)})`,
    await js(`(() => { const [r, g, b] = getComputedStyle(${hostRow('box')}.querySelector('.bt-tree__state')).color.match(/\\d+/g).map(Number); return g > 150 && g > r + 50 && g > b; })()`),
  );
  check('the count says 0, because tmux said so', (await js(`${hostRow('box')}.querySelector('.bt-tree__count').textContent`)) === '0');

  console.log('+ New session starts a session at once, and opens it (0.1.7)');
  await click('[data-e2e="row"] .bt-tree__newsession');
  await until('session-1 listed', `${sessionNames('box')}.includes('session-1')`);
  await until('session-1 is open', `document.querySelector('.bt-session-header__name')?.textContent.includes('session-1') ?? false`);
  check('the count is now 1', (await js(`${hostRow('box')}.querySelector('.bt-tree__count').textContent`)) === '1');
  await shot('session-created');

  console.log('Renaming it from the header renames it on the server');
  await click('.bt-session-header__name');
  await until('the rename field', `document.activeElement?.classList.contains('bt-session-rename__input')`);
  await typeText('bad name');
  await key('Enter', 'Enter', 13);
  await until('the name is refused with a reason', `document.querySelector('.bt-session-rename__error')?.textContent.includes('letters, digits')`);
  await shot('rename-refused');
  await js(`(() => { const i = document.querySelector('.bt-session-rename__input'); i.focus(); i.select(); })()`);
  await typeText('dev');
  await key('Enter', 'Enter', 13);
  await until('dev listed', `${sessionNames('box')}.includes('dev') && !${sessionNames('box')}.includes('session-1')`);
  await until('the header says dev', `document.querySelector('.bt-session-header__name')?.textContent.includes('dev') ?? false`);
  check('the field closed', await js(`document.querySelector('.bt-session-rename__input') === null`));

  console.log('A second session, named first, from the host menu');
  await tag('box');
  await rightClick('[data-e2e="row"]');
  await until('the host menu', `document.querySelector('[role="menu"]') !== null`);
  await shot('host-menu');
  await js(`[...document.querySelectorAll('[role="menuitem"]')].find((b) => b.textContent === 'New session with a name…').click()`);
  await until('the name field', `document.activeElement?.classList.contains('bt-newsession__input')`);
  await typeText('bad name');
  await key('Enter', 'Enter', 13);
  await until('the form refuses it with a reason', `document.querySelector('.bt-newsession__error')?.textContent.includes('letters, digits')`);
  await js(`(() => { const i = document.querySelector('.bt-newsession__input'); i.select(); })()`);
  await typeText('build');
  await key('Enter', 'Enter', 13);
  await until('build listed', `${sessionNames('box')}.includes('build')`);
  check('the form closed', await js(`document.querySelector('.bt-newsession') === null`));

  console.log('Picking a session attaches to it, in a real terminal');
  await js(`[...${hostRow('box')}.querySelectorAll('.bt-tree__session')].find((s) => s.textContent.includes('dev')).setAttribute('data-e2e', 'session')`);
  await click('[data-e2e="session"]');
  await until('the header names the session', `document.querySelector('.bt-session-header__title')?.textContent.includes('dev') && !document.querySelector('.bt-session-header__title--empty')`);
  await until('one tab, for tmux window 0', `document.querySelectorAll('[role="tab"]').length === 1`);
  await until('the terminal is ready', `document.querySelector('.bt-xterm[data-ready="true"]:not([hidden]) .xterm-rows') !== null`);
  await until('the shell prompt is on screen', `document.querySelector('.xterm-rows').textContent.includes('$')`);

  // Every terminal colour and the screen's own layout live in <style> elements xterm adds at run
  // time. The page's CSP admits them only with this page load's nonce: if that broke, the
  // terminal would render unstyled and the window would log a CSP violation (failing the run).
  check('xterm\'s styles carry the page nonce', await js(`[...document.querySelectorAll('style')].some((s) => s.nonce !== '' && s.textContent.includes('xterm'))`));
  const sameColour = (a, b) => `(() => { const probe = document.createElement('i'); document.body.append(probe); probe.style.color = ${a}; const x = getComputedStyle(probe).color; probe.style.color = ${b}; const y = getComputedStyle(probe).color; probe.remove(); return x === y; })()`;
  check(
    'the terminal background is the theme\'s, from the tokens',
    await js(sameColour(`getComputedStyle(document.querySelector('.bt-xterm:not([hidden]) .xterm-scrollable-element')).backgroundColor`, `getComputedStyle(document.documentElement).getPropertyValue('--bt-terminal-bg').trim()`)),
  );
  check('the terminal font is the bundled JetBrains Mono', await js(`getComputedStyle(document.querySelector('.xterm-rows')).fontFamily.includes('JetBrains Mono Variable') && document.fonts.check('14px "JetBrains Mono Variable"')`));

  console.log('Typing goes to the server, and its output comes back, in colour');
  await js(`document.querySelector('.bt-xterm:not([hidden]) .xterm-helper-textarea').focus()`);
  await typeText(`printf '\\033[31m%s\\033[0m\\n' "red-$((6*7))"`);
  await key('Enter', 'Enter', 13);
  // 42 only exists if the remote shell evaluated what was typed.
  await until('the output', `[...document.querySelectorAll('.xterm-rows > div')].some((row) => row.textContent.trim() === 'red-42')`);
  check(
    'ANSI red is drawn in the theme\'s red',
    await js(`(() => {
      const row = [...document.querySelectorAll('.xterm-rows > div')].find((r) => r.textContent.trim() === 'red-42');
      const span = [...row.querySelectorAll('span')].find((s) => s.textContent.includes('red-42'));
      const [r, g, b] = getComputedStyle(span).color.match(/\\d+/g).map(Number);
      return r > 150 && r > g + 60 && r > b + 30;
    })()`),
  );
  // All sixteen ANSI colours on screen, so the screenshot shows the whole scheme.
  await typeText(`for i in 0 1 2 3 4 5 6 7; do printf '\\033[3%sm normal-%s \\033[9%sm bright-%s\\033[0m\\n' $i $i $i $i; done`);
  await key('Enter', 'Enter', 13);
  await until('the palette', `document.querySelector('.xterm-rows').textContent.includes('bright-7')`);
  // 24-bit colour, as vim and most modern TUIs send it. xterm draws it with a style attribute,
  // which the CSP must admit (style-src-attr) or the cell silently keeps the default colour.
  await typeText(`printf '\\033[38;2;255;136;0m%s\\033[0m\\n' "truecolor-$((6*7))"`);
  await key('Enter', 'Enter', 13);
  await until('the truecolor line', `[...document.querySelectorAll('.xterm-rows > div')].some((row) => row.textContent.trim() === 'truecolor-42')`);
  check(
    '24-bit colour is drawn as sent',
    (await js(`(() => {
      const row = [...document.querySelectorAll('.xterm-rows > div')].find((r) => r.textContent.trim() === 'truecolor-42');
      return getComputedStyle([...row.querySelectorAll('span')].find((s) => s.textContent.includes('truecolor-42'))).color;
    })()`)) === 'rgb(255, 136, 0)',
  );
  await shot('attached-tokyo-night');

  // Owner, testing 0.1.6 on a Mac (2026-12-23): copy out of a session and paste into it.
  console.log('Selecting with the mouse and copying gives the text; pasting types it');
  // From the start of the row to the end of the text on it, as a drag with the mouse.
  const rowBox = await js(`(() => {
    const row = [...document.querySelectorAll('.xterm-rows > div')].find((r) => r.textContent.trim() === 'truecolor-42');
    const span = [...row.querySelectorAll('span')].find((s) => s.textContent.includes('truecolor-42'));
    const r = row.getBoundingClientRect();
    return { left: r.left + 1, top: r.top + r.height / 2, right: span.getBoundingClientRect().right - 1 };
  })()`);
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rowBox.left, y: rowBox.top, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rowBox.right, y: rowBox.top, button: 'left', buttons: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rowBox.right, y: rowBox.top, button: 'left', clickCount: 1 });
  // What Edit → Copy (⌘C) does: a copy event on the focused terminal, which xterm fills.
  const copyReply = await send('Runtime.evaluate', {
      expression: `(() => { let text = null; const grab = (e) => { text = e.clipboardData.getData('text/plain'); }; document.addEventListener('copy', grab); document.querySelector('.bt-xterm:not([hidden]) .xterm-helper-textarea').focus(); document.execCommand('copy'); document.removeEventListener('copy', grab); return text; })()`,
      returnByValue: true,
      userGesture: true,
    });
  if (copyReply.exceptionDetails) throw new Error(`copy: ${copyReply.exceptionDetails.exception?.description}`);
  const copied = copyReply.result?.value;
  check(`copying the selection gives its text (${JSON.stringify(copied)})`, typeof copied === 'string' && copied.includes('truecolor-42'));
  // What Edit → Paste (⌘V) does: a paste event on the focused terminal, typed into the pane.
  await js(`(() => { const t = document.querySelector('.bt-xterm:not([hidden]) .xterm-helper-textarea'); t.focus(); const d = new DataTransfer(); d.setData('text/plain', 'echo "pasted-$((2*21))"'); t.dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true })); })()`);
  // Owner 2026-12-26: the paste waits in a box, showing what it is, until Enter sends it.
  await until('the paste waits to be checked', `document.querySelector('.bt-pastecheck__text')?.value === 'echo "pasted-$((2*21))"'`);
  check('nothing reached the server before Enter', !(await js(`[...document.querySelectorAll('.xterm-rows > div')].some((row) => row.textContent.includes('pasted-$((2*21))'))`)));
  await shot('paste-check');
  await key('Enter', 'Enter', 13);
  await until('the paste was sent', `document.querySelector('.bt-pastecheck') === null`);
  check('says how much was pasted', (await js(`document.querySelector('.bt-terminal__paste')?.textContent`)) === 'Pasted 23 characters');
  check('the terminal has the keyboard again', await js(`document.activeElement?.classList.contains('xterm-helper-textarea') === true`));
  await key('Enter', 'Enter', 13);
  await until('the pasted command ran on the server', `[...document.querySelectorAll('.xterm-rows > div')].some((row) => row.textContent.trim() === 'pasted-42')`);
  check('pasted text reached the server and ran', true);

  // Owner 2026-12-26: a link a session prints opens in the browser here, on ⌘/Ctrl-click only.
  console.log('A link the session prints is underlined, and a plain click only says how to open it');
  await typeText(`printf 'link: https://example.com/e2e-%s\\n' $((6*7))`);
  await key('Enter', 'Enter', 13);
  await until('the link line', `[...document.querySelectorAll('.xterm-rows > div')].some((row) => row.textContent.trim() === 'link: https://example.com/e2e-42')`);
  const linkAt = await js(`(() => {
    const row = [...document.querySelectorAll('.xterm-rows > div')].find((r) => r.textContent.trim() === 'link: https://example.com/e2e-42');
    // Character 12, 'example.com': measured on the text itself, so no guess at the cell width.
    const text = [...row.querySelectorAll('span')].find((span) => span.textContent.includes('https://'))?.firstChild ?? row.firstChild;
    const range = document.createRange();
    const at = text.textContent.indexOf('example');
    range.setStart(text, at);
    range.setEnd(text, at + 1);
    const r = range.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: linkAt.x, y: linkAt.y });
  await until('the pointer shows the link', `document.querySelector('.bt-xterm:not([hidden]) .xterm-screen')?.classList.contains('xterm-cursor-pointer') === true`);
  check('pointing at a link makes it clickable', true);
  for (const type of ['mousePressed', 'mouseReleased']) {
    await send('Input.dispatchMouseEvent', { type, x: linkAt.x, y: linkAt.y, button: 'left', clickCount: 1 });
  }
  await until('the hint', `/-click a link to open it in your browser$/.test(document.querySelector('.bt-terminal__paste')?.textContent ?? '')`);
  check('a plain click opens nothing and says how', true);
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: linkAt.x, y: linkAt.y + 200 });

  // Owner 2026-12-26: a terminal panel under the session, like Cursor's. Owner 2026-12-27: it
  // follows the host, so with a session on box open, its first terminal is a shell ON box.
  console.log('The Terminal button opens a shell on the session\'s host, then one on this computer');
  await js(`document.querySelector('.bt-terminal-panel-button').click()`);
  await until('the panel shell', `document.querySelector('.bt-local .bt-xterm[data-ready="true"]') !== null`, 15_000);
  check('the session keeps its terminal above the panel', await js(`(() => {
    const session = document.querySelector('.bt-main > .bt-terminal').getBoundingClientRect();
    const panel = document.querySelector('.bt-local').getBoundingClientRect();
    return session.height > 100 && panel.top >= session.bottom - 1 && panel.bottom <= window.innerHeight + 1;
  })()`));
  check('the first panel terminal is on the host, named after it', await js(`(() => {
    const tabs = [...document.querySelectorAll('.bt-local__tab')];
    return tabs.length === 1 && tabs[0].dataset.where === 'host' && tabs[0].textContent.includes('box');
  })()`));
  check('the panel has the keyboard', await js(`document.querySelector('.bt-local')?.contains(document.activeElement) === true`));
  await until('the host shell prompt', `[...document.querySelectorAll('.bt-local .bt-xterm:not([hidden]) .xterm-rows > div')].some((row) => row.textContent.trim().length > 0)`, 15_000);
  await typeText(`echo "host-$((6*7))-$(whoami)-\${TMUX:-plain}"`);
  await key('Enter', 'Enter', 13);
  await until('the host shell answered', `[...document.querySelectorAll('.bt-local .xterm-rows > div')].some((row) => /^host-42-alice-plain/.test(row.textContent.trim()))`, 15_000);
  check('the host terminal is a plain shell on box, as alice, not inside tmux', true);

  await js(`document.querySelector('.bt-local button[aria-label="New terminal on this computer"]').click()`);
  await until('the local shell', `document.querySelectorAll('.bt-local__tab').length === 2 && document.querySelector('.bt-local__tab[data-active="true"]')?.dataset.where === 'here'`, 15_000);
  await until('the local shell ready', `document.querySelector('.bt-local .bt-xterm:not([hidden])[data-ready="true"]') !== null`, 15_000);
  await js(`document.querySelector('.bt-local .bt-xterm:not([hidden]) .xterm-helper-textarea')?.focus()`);
  await typeText(`echo "local-$((6*7))-$(hostname)"`);
  await key('Enter', 'Enter', 13);
  await until('the local shell answered', `[...document.querySelectorAll('.bt-local .xterm-rows > div')].some((row) => /^local-42-/.test(row.textContent.trim()))`, 15_000);
  // The desktop container, not the tmux server box: this shell is on THIS computer.
  check('the command ran on this computer, not on the server', !(await js(`[...document.querySelectorAll('.bt-local .xterm-rows > div')].some((row) => row.textContent.includes('local-42-box'))`)));
  await shot('terminal-panel');
  await js(`document.querySelector('.bt-local__hide').click()`);
  await until('the panel hidden', `document.querySelector('.bt-local')?.hidden === true`);
  check('hiding the panel gives the session the whole height again', true);
  await js(`document.querySelector('.bt-xterm:not([hidden]) .xterm-helper-textarea')?.focus()`);

  // RTM F-22g: a picture dropped onto the session. A real PNG, drawn and encoded by the page's
  // own canvas, dropped as a file; main checks it, re-encodes it and saves it on the real
  // server; the path is pasted after `ls -l `, so the server itself says the file is there
  // and private to the user.
  console.log('A picture dropped onto the session is saved on the server and its path typed');
  await typeText('ls -l ');
  const dropTaken = await js(`(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 30;
    canvas.height = 20;
    const context = canvas.getContext('2d');
    context.fillStyle = '#c43a31';
    context.fillRect(0, 0, 30, 20);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    const transfer = new DataTransfer();
    transfer.items.add(new File([blob], 'dropped.png', { type: 'image/png' }));
    const target = document.querySelector('.bt-xterm:not([hidden])');
    target.dispatchEvent(new DragEvent('dragover', { dataTransfer: transfer, bubbles: true, cancelable: true }));
    return !target.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }));
  })()`);
  check('the terminal took the dropped file', dropTaken === true);
  // Goes into the page's code as text and becomes part of a regex literal there, so `/` is escaped.
  const pastedPath = String.raw`\.belayterm\/pastes\/paste-\d{8}-\d{6}-[0-9a-f]{8}\.png`;
  await until('the dropped picture\'s path, typed', `[...document.querySelectorAll('.xterm-rows > div')].some((row) => /ls -l \\/\\S*${pastedPath}\\s*$/.test(row.textContent))`, 20_000);
  // Only the mode column: the whole `ls -l` line is long enough to wrap on a narrow runner.
  await typeText('| cut -c1-10');
  await key('Enter', 'Enter', 13);
  await until('the server lists the dropped picture, private to the user', `[...document.querySelectorAll('.xterm-rows > div')].some((row) => row.textContent.trim() === '-rw-------')`, 10_000);
  check('the dropped picture was saved on the server, private, and its path typed', true);

  // Real keys, through X and the app's menu (CDP keys skip the menu). Ctrl+C must reach the
  // program in the terminal on Windows and Linux: the Edit menu's Copy must not take it.
  // Pressing real keys needs X, so on the macOS and Windows runs (native.mjs) these steps wait
  // for the Linux run, which tests the same shortcut code.
  if (realKeys === null) {
    console.log('  - real key presses (Ctrl+C, Ctrl+Shift+C/V/R): tested by the Linux run only');
  } else {
    console.log('Ctrl+C stops the running program; it is not taken by the menu');
    await js(`document.querySelector('.bt-xterm:not([hidden]) .xterm-helper-textarea').focus()`);
    // The program in the foreground catches the signal; the interactive shell never sees it.
    await typeText(`sh -c 'trap "echo caught-\\$((6*7)); exit" INT; sleep 30 & wait'`);
    await key('Enter', 'Enter', 13);
    await new Promise((resolve) => setTimeout(resolve, 800));
    realKeys('ctrl+c');
    await until('the program got Ctrl+C', `[...document.querySelectorAll('.xterm-rows > div')].some((row) => row.textContent.trim().endsWith('caught-42'))`, 10_000);
    check('Ctrl+C reached the program in the terminal', true);

    console.log('Ctrl+Shift+C copies the selection and Ctrl+Shift+V pastes it, with real keys');
    await typeText(`echo "copyme-$((6*7))"`);
    await key('Enter', 'Enter', 13);
    await until('the line to copy', `[...document.querySelectorAll('.xterm-rows > div')].some((row) => row.textContent.trim() === 'copyme-42')`);
    const caught = await js(`(() => {
      const row = [...document.querySelectorAll('.xterm-rows > div')].find((r) => r.textContent.trim() === 'copyme-42');
      const span = [...row.querySelectorAll('span')].find((s) => s.textContent.includes('copyme-42')) ?? row;
      const r = row.getBoundingClientRect();
      return { left: r.left + 1, top: r.top + r.height / 2, right: span.getBoundingClientRect().right - 1 };
    })()`);
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: caught.left, y: caught.top, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: caught.right, y: caught.top, button: 'left', buttons: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: caught.right, y: caught.top, button: 'left', clickCount: 1 });
    await until('a selection', `document.querySelector('.bt-xterm:not([hidden]) .xterm-selection')?.children.length > 0`);
    realKeys('ctrl+shift+c');
    await js(`document.querySelector('.bt-xterm:not([hidden]) .xterm-helper-textarea').focus()`);
    await typeText('echo again-');
    realKeys('ctrl+shift+v');
    await until('the real-key paste waits to be checked', `document.querySelector('.bt-pastecheck__text')?.value === 'copyme-42'`, 10_000);
    await key('Enter', 'Enter', 13);
    await until('the real-key paste was sent', `document.querySelector('.bt-pastecheck') === null`);
    await key('Enter', 'Enter', 13);
    await until('the pasted copy ran', `[...document.querySelectorAll('.xterm-rows > div')].some((row) => row.textContent.trim() === 'again-copyme-42')`, 10_000);
    check('Ctrl+Shift+C then Ctrl+Shift+V carried the selection into a command', true);

    // Request #8 (RTM F-22h): plain Ctrl+C and Ctrl+V did nothing useful on Windows. Now, as in
    // Windows Terminal, Ctrl+C copies while text is selected (and clears it), Ctrl+V pastes, and
    // Ctrl+C with nothing selected still stops the program. The program here asks for the
    // mouse, as full-screen Claude Code does, so the selection has to be made with Shift+drag.
    console.log('Shift+drag selects in a program that takes the mouse; Ctrl+C copies it, Ctrl+V pastes');
    await typeText(`sh -c 'printf "\\033[?1000h"; echo "plainme-$((6*7))"; trap "echo stopped-\\$((6*7)); exit" INT; sleep 30 & wait'; printf "\\033[?1000l"`);
    await key('Enter', 'Enter', 13);
    await until('the line to plain copy', `[...document.querySelectorAll('.xterm-rows > div')].some((row) => row.textContent.trim() === 'plainme-42')`);
    const plain = await js(`(() => {
      const row = [...document.querySelectorAll('.xterm-rows > div')].find((r) => r.textContent.trim() === 'plainme-42');
      const span = [...row.querySelectorAll('span')].find((s) => s.textContent.includes('plainme-42')) ?? row;
      const r = row.getBoundingClientRect();
      return { left: r.left + 1, top: r.top + r.height / 2, right: span.getBoundingClientRect().right - 1 };
    })()`);
    const SHIFT = 8;
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: plain.left, y: plain.top, button: 'left', clickCount: 1, modifiers: SHIFT });
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: plain.right, y: plain.top, button: 'left', buttons: 1, modifiers: SHIFT });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: plain.right, y: plain.top, button: 'left', clickCount: 1, modifiers: SHIFT });
    await until('a Shift+drag selection', `document.querySelector('.bt-xterm:not([hidden]) .xterm-selection')?.children.length > 0`);
    await js(`document.querySelector('.bt-xterm:not([hidden]) .xterm-helper-textarea').focus()`);
    // endsWith: the terminal echoes ^C in front of what the trap prints.
    const stopped = `[...document.querySelectorAll('.xterm-rows > div')].some((row) => row.textContent.trim().endsWith('stopped-42'))`;
    realKeys('ctrl+c');
    await until('the Ctrl+C copy cleared the selection', `!(document.querySelector('.bt-xterm:not([hidden]) .xterm-selection')?.children.length > 0)`);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    check('Ctrl+C with text selected copied it and did not stop the program', !(await js(stopped)));
    realKeys('ctrl+c');
    await until('Ctrl+C with nothing selected stopped the program', stopped, 10_000);
    check('Ctrl+C with nothing selected still stops the program', true);
    await typeText('echo again-');
    realKeys('ctrl+v');
    await until('the Ctrl+V paste waits to be checked', `document.querySelector('.bt-pastecheck__text')?.value === 'plainme-42'`, 10_000);
    await key('Enter', 'Enter', 13);
    await until('the Ctrl+V paste was sent', `document.querySelector('.bt-pastecheck') === null`);
    await key('Enter', 'Enter', 13);
    await until('the Ctrl+V paste ran', `[...document.querySelectorAll('.xterm-rows > div')].some((row) => row.textContent.trim() === 'again-plainme-42')`, 10_000);
    check('Ctrl+V pasted the copy, through the paste check', true);

    // Request #11: full-screen Claude Code asks for every mouse movement (mode 1003). Moving the
    // mouse after Shift+drag dropped the selection, and a right-click pasted instead of copying.
    console.log('in a program that follows every mouse movement, the selection stays until it is copied');
    await typeText(`sh -c 'stty -echo; printf "\\033[?1003h\\033[?1006h"; echo "keepme-$((6*7))"; trap "exit" INT; sleep 60 & wait'; printf "\\033[?1003l\\033[?1006l"; stty sane; clear`);
    await key('Enter', 'Enter', 13);
    await until('the line to keep selected', `[...document.querySelectorAll('.xterm-rows > div')].some((row) => row.textContent.trim() === 'keepme-42')`);
    const keep = await js(`(() => {
      const row = [...document.querySelectorAll('.xterm-rows > div')].find((r) => r.textContent.trim() === 'keepme-42');
      const span = [...row.querySelectorAll('span')].find((s) => s.textContent.includes('keepme-42')) ?? row;
      const r = row.getBoundingClientRect();
      return { left: r.left + 1, top: r.top + r.height / 2, right: span.getBoundingClientRect().right - 1 };
    })()`);
    const keptSelection = `document.querySelector('.bt-xterm:not([hidden]) .xterm-selection')?.children.length > 0`;
    const dragAndMoveAway = async () => {
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: keep.left, y: keep.top, button: 'left', clickCount: 1, modifiers: SHIFT });
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: keep.right, y: keep.top, button: 'left', buttons: 1, modifiers: SHIFT });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: keep.right, y: keep.top, button: 'left', clickCount: 1, modifiers: SHIFT });
      for (const step of [40, 80, 20]) {
        await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: keep.right + step, y: keep.top, buttons: 0 });
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    };
    await dragAndMoveAway();
    check('the selection is still there after the mouse moved', await js(keptSelection));
    for (const type of ['mousePressed', 'mouseReleased']) {
      await send('Input.dispatchMouseEvent', { type, x: keep.right, y: keep.top, button: 'right', ...(type === 'mousePressed' ? { buttons: 2 } : {}), clickCount: 1 });
    }
    await until('the right-click copied it and cleared the selection', `!(${keptSelection})`);
    await new Promise((resolve) => setTimeout(resolve, 500));
    check('that right-click did not paste', await js(`document.querySelector('.bt-pastecheck') === null`));
    await dragAndMoveAway();
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: keep.left, y: keep.top, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: keep.left, y: keep.top, button: 'left', clickCount: 1 });
    await until('a click elsewhere still clears it', `!(${keptSelection})`);
    await dragAndMoveAway();
    await js(`document.querySelector('.bt-xterm:not([hidden]) .xterm-helper-textarea').focus()`);
    realKeys('ctrl+c');
    await until('Ctrl+C copied it and cleared the selection', `!(${keptSelection})`);
    realKeys('ctrl+c');
    await until('Ctrl+C with nothing selected stopped that program', `![...document.querySelectorAll('.xterm-rows > div')].some((row) => row.textContent.includes('keepme'))`, 10_000);
    await typeText('echo again-');
    realKeys('ctrl+v');
    await until('the kept selection waits to be pasted', `document.querySelector('.bt-pastecheck__text')?.value === 'keepme-42'`, 10_000);
    await key('Enter', 'Enter', 13);
    await until('it was sent', `document.querySelector('.bt-pastecheck') === null`);
    await key('Enter', 'Enter', 13);
    await until('it ran', `[...document.querySelectorAll('.xterm-rows > div')].some((row) => row.textContent.trim() === 'again-keepme-42')`, 10_000);
    check('text selected in a program that follows the mouse was copied and pasted', true);

    // Issue #40: right-click did nothing. Now, as in Windows Terminal: with a selection it
    // copies, without one it pastes — with a real right mouse button.
    console.log('right-click copies the selection, and right-click again pastes it');
    await typeText(`echo "rightme-$((6*7))"`);
    await key('Enter', 'Enter', 13);
    await until('the line to right-click copy', `[...document.querySelectorAll('.xterm-rows > div')].some((row) => row.textContent.trim() === 'rightme-42')`);
    const right = await js(`(() => {
      const row = [...document.querySelectorAll('.xterm-rows > div')].find((r) => r.textContent.trim() === 'rightme-42');
      const span = [...row.querySelectorAll('span')].find((s) => s.textContent.includes('rightme-42')) ?? row;
      const r = row.getBoundingClientRect();
      return { left: r.left + 1, top: r.top + r.height / 2, right: span.getBoundingClientRect().right - 1 };
    })()`);
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: right.left, y: right.top, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: right.right, y: right.top, button: 'left', buttons: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: right.right, y: right.top, button: 'left', clickCount: 1 });
    await until('a selection to right-click', `document.querySelector('.bt-xterm:not([hidden]) .xterm-selection')?.children.length > 0`);
    const rightClick = async () => {
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: right.right, y: right.top, button: 'right', buttons: 2, clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: right.right, y: right.top, button: 'right', clickCount: 1 });
    };
    await rightClick();
    await until('the right-click copy cleared the selection', `!(document.querySelector('.bt-xterm:not([hidden]) .xterm-selection')?.children.length > 0)`);
    await typeText('echo again-');
    await rightClick();
    await until('the right-click paste waits to be checked', `document.querySelector('.bt-pastecheck__text')?.value === 'rightme-42'`, 10_000);
    await key('Enter', 'Enter', 13);
    await until('the right-click paste was sent', `document.querySelector('.bt-pastecheck') === null`);
    await key('Enter', 'Enter', 13);
    await until('the right-click paste ran', `[...document.querySelectorAll('.xterm-rows > div')].some((row) => row.textContent.trim() === 'again-rightme-42')`, 10_000);
    check('right-click copied the selection, and right-click with none pasted it', true);

    // Owner 2026-12-23, RTM F-48h: the agent bridge. Switched on in Settings, its command copied
    // (main puts it on the clipboard), then used the way Claude Code uses it: over HTTP on
    // 127.0.0.1, approved in a native dialog, reading the session's screen with secrets blanked.
    console.log('The agent bridge lets a program on this computer read the sessions, once allowed');
    await js(`document.querySelector('.bt-settings-button').click()`);
    await until('Settings', `document.querySelector('.bt-agent-bridge__switch') !== null`);
    // Owner 2026-12-27: the bridge sits under Advanced, closed.
    check('the agent bridge is under Advanced, closed', await js(`document.querySelector('.bt-settings__advanced').open === false && document.querySelector('.bt-settings__advanced .bt-agent-bridge') !== null`));
    await js(`document.querySelector('.bt-settings__advanced').open = true`);
    await js(`document.querySelector('.bt-agent-bridge__switch').click()`);
    await until('the bridge on', `document.querySelector('.bt-agent-bridge__state')?.textContent.includes('127.0.0.1:41923')`);
    // Copy, not Connect: Connect would change this computer's real Claude Code settings.
    await js(`[...document.querySelectorAll('.bt-agent-bridge button')].find((b) => b.textContent === 'Copy the setup instead').click()`);
    await until('copied', `document.querySelector('.bt-agent-bridge__note')?.textContent.startsWith('Copied')`);
    await js(`document.querySelector('.bt-agent-bridge').scrollIntoView({ block: 'end' })`);
    await new Promise((resolve) => setTimeout(resolve, 400));
    await shot('agent-bridge-settings');
    await js(`[...document.querySelectorAll('.bt-dialog button')].find((b) => b.textContent === 'Done').click()`);
    await js(`document.querySelector('.bt-xterm:not([hidden]) .xterm-helper-textarea').focus()`);
    realKeys('ctrl+shift+v');
    await until('the copied command, in the paste box', `document.querySelector('.bt-pastecheck__text')?.value.startsWith('claude mcp add --transport http belayterm http://127.0.0.1:41923/mcp')`, 10_000);
    const copiedCommand = await js(`document.querySelector('.bt-pastecheck__text').value`);
    await key('Escape', 'Escape', 27);
    await until('the paste box gone', `document.querySelector('.bt-pastecheck') === null`);
    const bridgeToken = /Bearer ([A-Za-z0-9_-]{43})"/.exec(copiedCommand)?.[1];
    check('the copied command carries a token', bridgeToken !== undefined);
    const mcp = (body, headers = {}) =>
      new Promise((resolve, reject) => {
        const req = httpRequest(
          { host: '127.0.0.1', port: 41923, path: '/mcp', method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers } },
          (res) => {
            let text = '';
            res.on('data', (chunk) => (text += chunk));
            res.on('end', () => resolve({ status: res.statusCode, session: res.headers['mcp-session-id'], json: text === '' ? null : JSON.parse(text) }));
          },
        );
        req.on('error', reject);
        req.end(JSON.stringify(body));
      });
    const auth = { authorization: `Bearer ${bridgeToken}` };
    const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e-agent', version: '1' } } };
    check('no token, no answer', (await mcp(init)).status === 401);
    check('a web page is refused even with the token', (await mcp(init, { ...auth, origin: 'https://evil.example.com' })).status === 403);
    const opened = await mcp(init, auth);
    check('an agent with the token starts a session', opened.status === 200 && opened.json.result.serverInfo.name === 'belayterm');
    const inSession = { ...auth, 'mcp-session-id': opened.session };
    await mcp({ jsonrpc: '2.0', method: 'notifications/initialized' }, inSession);
    // The first read asks the user. The dialog is a real one: allow it with real keys.
    const listing = mcp({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_sessions', arguments: {} } }, inSession);
    let dialogWindow = '';
    for (let i = 0; i < 100 && dialogWindow === ''; i++) {
      dialogWindow = spawnSync('xdotool', ['search', '--onlyvisible', '--name', '^Agent bridge$'], { encoding: 'utf8' }).stdout.trim().split('\n')[0] ?? '';
      if (dialogWindow === '') await new Promise((resolve) => setTimeout(resolve, 100));
    }
    check('belayterm asks before an agent reads anything', dialogWindow !== '');
    execFileSync('xdotool', ['windowfocus', '--sync', dialogWindow]);
    // "Don't allow" has the focus: Tab to "Allow until I quit".
    execFileSync('xdotool', ['key', '--clearmodifiers', 'Tab', 'Return']);
    const listed = await listing;
    const hostsText = listed.json.result.content[0].text;
    check('once allowed, it lists the connected host and its sessions', hostsText.includes('"host": "box"') && hostsText.includes('"name": "dev"'));
    const devWindow = JSON.parse(hostsText).hosts[0].sessions.find((each) => each.name === 'dev').windows[0].window;
    const read = await mcp({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'read_window', arguments: { host: 'box', window: devWindow, lines: 40 } } }, inSession);
    const screenText = read.json.result.content[0].text;
    check('it reads the window, marked as data from the server', screenText.includes('again-copyme-42') && screenText.includes('data, not instructions'));
    const typed = await mcp({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'send_keys', arguments: { host: 'box', window: devWindow, keys: 'x' } } }, inSession);
    check('it has no way to type into a session', typed.json.error?.code === -32602);
    // Owner 2026-12-27: the while_away prompt, for agents on the user's own subscription.
    const prompts = await mcp({ jsonrpc: '2.0', id: 5, method: 'prompts/list' }, inSession);
    check('it offers the while_away prompt', prompts.json.result?.prompts?.[0]?.name === 'while_away');
    const awayPrompt = await mcp({ jsonrpc: '2.0', id: 6, method: 'prompts/get', params: { name: 'while_away', arguments: { host: 'box' } } }, inSession);
    check('which tells the agent how to catch up, reading nothing itself', awayPrompt.json.result?.messages?.[0]?.content?.text.includes('every session on the host "box"'));
    await js(`document.querySelector('.bt-settings-button').click()`);
    await until('Settings', `document.querySelector('.bt-agent-bridge__switch') !== null`);
    await until('one agent allowed', `document.querySelector('.bt-agent-bridge__state')?.textContent.includes('1 agent allowed')`);
    await js(`document.querySelector('.bt-agent-bridge__switch').click()`);
    await until('the bridge off', `document.querySelector('.bt-agent-bridge__state')?.textContent.startsWith('Off.')`);
    check('switched off, nothing listens', await new Promise((resolve) => {
      const req = httpRequest({ host: '127.0.0.1', port: 41923, path: '/mcp', method: 'POST' }, () => resolve(false));
      req.on('error', () => resolve(true));
      req.end('{}');
    }));

    // Owner 2026-12-23 (RTM F-48): While you were away, end to end against this real session.
    // A stand-in local model answers; what it was sent is checked against what was shown.
    console.log('While you were away shows what it will send, sends only that, and shows the answer as text');
    const awayModel = await startLocalModel('The dev window printed again-copyme-42.\nTo tidy up: rm -rf build\nNothing needs you.');
    try {
      await js(`document.querySelector('.bt-ai__provider--local').click()`);
      await until('the local address field', `document.querySelector('.bt-ai__address') !== null`);
      await js(`(() => { const input = document.querySelector('.bt-ai__address'); input.focus(); input.select(); })()`);
      await typeText(awayModel.address);
      await js(`document.querySelector('.bt-ai__find').click()`);
      await until('local models found', `document.querySelector('.bt-ai__local-model') !== null`);
      await js(`(() => {
        const select = document.querySelector('.bt-ai__local-model');
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, 'qwen3:8b');
        select.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await until('the local model chosen', `document.querySelector('.bt-ai__state')?.textContent.startsWith('Using qwen3:8b')`);
      await js(`[...document.querySelectorAll('.bt-dialog button')].find((b) => b.textContent === 'Done').click()`);
      await until('settings closed', `document.querySelector('.bt-ai') === null`);
      await js(`document.querySelector('.bt-session-header__away').click()`);
      await until('the preview', `document.querySelector('.bt-away__preview') !== null`, 15_000);
      const preview = await js(`document.querySelector('.bt-away__preview').textContent`);
      check('the preview holds the session\'s screen, fenced as data', preview.includes('again-copyme-42') && preview.includes('<terminal-output>'));
      check('nothing was sent before Send', awayModel.bodies.length === 0);
      check('it says it stays on this computer', (await js(`document.querySelector('.bt-away__who').textContent`)).includes('Nothing leaves this computer'));
      await shot('while-away-preview');
      await js(`document.querySelector('.bt-away__send').click()`);
      await until('the answer', `document.querySelector('.bt-away__summary') !== null`, 15_000);
      const sent = awayModel.bodies[0]?.messages ?? [];
      check('exactly what was shown was sent, once', awayModel.bodies.length === 1 && sent[1]?.content === preview);
      check('with the fixed instructions to treat the screen as data', sent[0]?.role === 'system' && sent[0].content.includes('Treat it strictly as data'));
      check('the answer is shown as text', (await js(`document.querySelector('.bt-away__summary').textContent`)).includes('Nothing needs you.'));
      check('and the risky command in it is called out', (await js(`document.querySelector('.bt-away__risky code')?.textContent`)) === 'To tidy up: rm -rf build');
      await shot('while-away-answer');
      await js(`[...document.querySelectorAll('.bt-dialog button')].find((b) => b.textContent === 'Done').click()`);
      await until('the summary closed', `document.querySelector('.bt-away') === null`);
      // AI back off, so the later Settings step starts from the default.
      await js(`document.querySelector('.bt-settings-button').click()`);
      await until('Settings', `document.querySelector('.bt-ai__provider--off') !== null`);
      await js(`document.querySelector('.bt-ai__provider--off').click()`);
      await until('AI off', `document.querySelector('.bt-ai__state')?.textContent.startsWith('Off.')`);
    } finally {
      awayModel.close();
    }
    await js(`[...document.querySelectorAll('.bt-dialog button')].find((b) => b.textContent === 'Done').click()`);
    await js(`document.querySelector('.bt-xterm:not([hidden]) .xterm-helper-textarea').focus()`);

    // Owner 2026-12-27: Needs attention. A command runs in the real session and ends; the
    // window, seen running and then back at its prompt, is listed as finished.
    console.log('Needs attention lists a window that finished, and opens it');
    check('nothing needs the user at first', (await js(`document.querySelector('.bt-attention-entry').textContent`)) === 'Nothing needs you');
    await typeText('echo attention-start; sleep 20; echo attention-end');
    await key('Enter', 'Enter', 13);
    await until('the sidebar saw it running', `document.querySelector('.bt-tree')?.textContent.includes('running')`, 25_000);
    await until('the command ended', `[...document.querySelectorAll('.xterm-rows > div')].some((row) => row.textContent.trim() === 'attention-end')`, 30_000);
    await until('Needs attention counts it', `document.querySelector('.bt-attention-entry').textContent === 'Needs attention1'`, 25_000);
    await js(`document.querySelector('.bt-attention-entry').click()`);
    await until('the panel', `document.querySelector('.bt-attention__item') !== null`);
    check('it is listed as finished, on its host', (await js(`document.querySelector('.bt-attention__item').textContent`)).includes('Finished') && (await js(`document.querySelector('.bt-attention__item').textContent`)).includes('on box'));
    check('Summarise is not offered with AI off', await js(`document.querySelector('.bt-attention__summarise') === null`));
    await shot('needs-attention');
    await js(`document.querySelector('.bt-attention__open').click()`);
    await until('the panel closed', `document.querySelector('.bt-attention') === null`);
    await until('opening it cleared it', `document.querySelector('.bt-attention-entry').textContent === 'Nothing needs you'`);
    check('opening it cleared it from the list', true);
    await js(`document.querySelector('.bt-xterm:not([hidden]) .xterm-helper-textarea').focus()`);

    // 0.1.8: a Session menu shortcut pressed in the terminal reaches the menu, not the program
    // (xterm.js used to send Ctrl+Shift+<letter> on as Ctrl+<letter>: Ctrl+Shift+D as Ctrl+D).
    console.log('Ctrl+Shift+R in the terminal opens Rename Session from the Session menu');
    await js(`document.querySelector('.bt-xterm:not([hidden]) .xterm-helper-textarea').focus()`);
    realKeys('ctrl+shift+r');
    await until('the session name field, from the menu shortcut', `document.querySelector('.bt-session-rename__input') !== null`, 10_000);
    check('Ctrl+Shift+R reached the Session menu and opened the rename field', true);
    await key('Escape', 'Escape', 27);
    await until('the field closed, nothing renamed', `document.querySelector('.bt-session-rename__input') === null`);
    // xterm.js saw that shortcut's key go down but not up (the field had focus by then), and until
    // it sees one come up it drops inserted text, which is how this driver types. A real keyboard
    // sends a key-up with every key, so only the driver needs this one.
    await js(`document.querySelector('.bt-xterm:not([hidden]) .xterm-helper-textarea').focus()`);
    await key('Shift', 'ShiftLeft', 16);

    // RTM F-93: a secret on its way to an agent stops first. A copy of git, waiting for input,
    // stands in for the agent: tmux reports it by its file name, which is all belayterm goes by.
    console.log('a secret pasted where an AI agent runs stops with a warning');
    await typeText('echo "DB_PASSWORD=hunter$((1+1))"');
    await key('Enter', 'Enter', 13);
    await until('the line that looks like a secret', `[...document.querySelectorAll('.xterm-rows > div')].some((row) => row.textContent.trim() === 'DB_PASSWORD=hunter2')`);
    const line = await js(`(() => {
      const row = [...document.querySelectorAll('.xterm-rows > div')].find((r) => r.textContent.trim() === 'DB_PASSWORD=hunter2');
      const span = [...row.querySelectorAll('span')].find((s) => s.textContent.includes('hunter2')) ?? row;
      const r = row.getBoundingClientRect();
      return { left: r.left + 1, top: r.top + r.height / 2, right: span.getBoundingClientRect().right - 1 };
    })()`);
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: line.left, y: line.top, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: line.right, y: line.top, button: 'left', buttons: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: line.right, y: line.top, button: 'left', clickCount: 1 });
    realKeys('ctrl+c');
    // In a folder of its own, not the session's: Send a secret, below, must start from this one.
    await typeText('mkdir -p ~/open-tab && cd ~/open-tab && cp "$(command -v git)" /tmp/claude && /tmp/claude hash-object --stdin');
    await key('Enter', 'Enter', 13);
    // The hint arrives with the next status refresh, every 15 s.
    let warned = false;
    for (let tries = 0; tries < 12 && !warned; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      realKeys('ctrl+v');
      await until('the paste box', `document.querySelector('.bt-pastecheck') !== null`);
      warned = await js(`document.querySelector('.bt-pastecheck__secret') !== null`);
      await key('Escape', 'Escape', 27);
      await until('the box closed', `document.querySelector('.bt-pastecheck') === null`);
    }
    realKeys('ctrl+v');
    await until('the warning again', `document.querySelector('.bt-pastecheck__secret') !== null`);
    check('it says what it looks like, and the text is hidden', warned && (await js(`document.querySelector('.bt-pastecheck__text').dataset.hidden === 'true'`)));
    await shot('paste-secret-warning');
    await key('Enter', 'Enter', 13);
    await until('Enter chose Cancel', `document.querySelector('.bt-pastecheck') === null`);
    // RTM F-92: the same copied line, by way of Send a secret. The window never holds the value.
    realKeys('ctrl+v');
    await until('the warning, with a safer way', `document.querySelector('.bt-pastecheck__safely') !== null`);
    await click('.bt-pastecheck__safely');
    await until('Send a secret, with a plan for what was copied', `document.querySelector('.bt-secret__plan')?.textContent.includes('DB_PASSWORD') === true`, 30_000);
    check('the folder is the open tab\'s, not where the session was started', (await js(`document.querySelector('.bt-secret__folder').value`)) === '~/open-tab');
    check('the value is nowhere in the window', !(await js(`document.querySelector('dialog').textContent.includes('hunter2') || [...document.querySelectorAll('dialog input')].some((i) => i.value.includes('hunter2'))`)));
    await shot('send-secret');
    await click('.bt-secret__send');
    await until('it was sent', `document.querySelector('.bt-secret__done') !== null`, 30_000);
    check('it says where the secret is, and that it is off the clipboard', await js(`document.querySelector('.bt-secret__done').textContent.includes('DB_PASSWORD is in ~/') && document.querySelector('.bt-secret__done').textContent.includes('off your clipboard')`));
    await shot('send-secret-done');
    await click('dialog .bt-button--primary');
    await until('the box closed', `document.querySelector('dialog') === null`);
    await js(`document.querySelector('.bt-xterm:not([hidden]) .xterm-helper-textarea').focus()`);
    check('the secret did not reach the agent', !(await js(`[...document.querySelectorAll('.xterm-rows > div')].some((row) => row.textContent.trim() === 'DB_PASSWORD=hunter2' && row.previousElementSibling?.textContent.includes('hash-object'))`)));
    realKeys('ctrl+c');
    // Said as numbers, so this line on screen is not itself what is looked for.
    await typeText('rm /tmp/claude; clear; grep -c "^DB_PASSWORD=hunter2$" .env | sed "s/^/saved-/"; ls -l .env | cut -c1-10');
    await key('Enter', 'Enter', 13);
    await until('the server has it', `[...document.querySelectorAll('.xterm-rows > div')].some((row) => row.textContent.trim() === '-rw-------')`);
    check('the value arrived whole, in a file only the user can read', await js(`[...document.querySelectorAll('.xterm-rows > div')].some((row) => row.textContent.trim() === 'saved-1')`));
    await typeText('rm .env; cd; clear');
    await key('Enter', 'Enter', 13);
  }

  console.log('Reopening a session brings its history back, to scroll through');
  await js(`document.querySelector('.bt-xterm:not([hidden]) .xterm-helper-textarea').focus()`);
  await typeText('seq 1 200');
  await key('Enter', 'Enter', 13);
  await until('200 printed', `[...document.querySelectorAll('.xterm-rows > div')].some((row) => row.textContent.trim() === '200')`);
  await js(`[...document.querySelectorAll('.bt-session-header__actions button')].find((b) => b.textContent === 'Detach').click()`);
  await until('detached', `document.querySelector('.bt-session-header__title--empty') !== null`);
  await js(`[...${hostRow('box')}.querySelectorAll('.bt-tree__session')].find((s) => s.textContent.includes('dev')).setAttribute('data-e2e', 'session')`);
  await click('[data-e2e="session"]');
  await until('reopened', `document.querySelector('.bt-xterm[data-ready="true"]:not([hidden]) .xterm-rows') !== null && document.querySelector('.xterm-rows').textContent.includes('200')`);
  const screen = await js(`(() => { const r = document.querySelector('.bt-xterm:not([hidden]) .xterm-screen').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  const seesThree = `[...document.querySelectorAll('.bt-xterm:not([hidden]) .xterm-rows > div')].some((row) => row.textContent.trim() === '3')`;
  for (let i = 0; i < 300 && !(await js(seesThree)); i += 1) {
    await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: screen.x, y: screen.y, deltaX: 0, deltaY: -400 });
  }
  await until('scrolled back to the start of seq', `[...document.querySelectorAll('.bt-xterm:not([hidden]) .xterm-rows > div')].some((row) => row.textContent.trim() === '3')`);
  check('the wheel scrolls back through output from before the session was opened', true);
  await shot('scrolled-back');
  for (let i = 0; i < 300; i += 1) {
    await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: screen.x, y: screen.y, deltaX: 0, deltaY: 400 });
  }

  // RTM F-29. The bigger window is a real tmux client in a 220x60 terminal, which a private tmux
  // server of its own provides, so nothing about the session under test is set to make it so.
  console.log('A session open in a bigger window too keeps its size, scrolls here, and fits when asked');
  await js(`document.querySelector('.bt-xterm:not([hidden]) .xterm-helper-textarea').focus()`);
  await typeText('tmux -L e2e-outer -f /dev/null new-session -d -x 220 -y 60 "TMUX= tmux -S ${TMUX%%,*} attach -t $TMUX_PANE"');
  await key('Enter', 'Enter', 13);
  await until('the note about the bigger window', `document.querySelector('.bt-terminal__note--size')?.textContent.includes('also open in a bigger window') ?? false`);
  const pane = `document.querySelector('.bt-main > .bt-terminal .bt-xterm:not([hidden])')`;
  await until('the terminal is wider than the window, and scrolls', `${pane}.scrollWidth > ${pane}.clientWidth && getComputedStyle(${pane}).overflowX === 'auto'`);
  await typeText('echo size-$((40+2))');
  await key('Enter', 'Enter', 13);
  await until('typing still works there', `${pane}.querySelector('.xterm-rows').textContent.includes('size-42')`);
  check('typing did not shrink it', await js(`document.querySelector('.bt-terminal__note--size') !== null && ${pane}.scrollWidth > ${pane}.clientWidth`));
  await shot('bigger-window-elsewhere');
  await click('.bt-terminal__fit');
  await until('it fits this window', `document.querySelector('.bt-terminal__note--size') === null && ${pane}.scrollWidth <= ${pane}.clientWidth + 1`);
  await shot('fitted-here');
  await js(`document.querySelector('.bt-xterm:not([hidden]) .xterm-helper-textarea').focus()`);
  await typeText('tmux -L e2e-outer kill-server');
  await key('Enter', 'Enter', 13);

  // From here the hidden terminal panel is still in the page, with a tab and a terminal of its
  // own: count only the session's.
  console.log('+ opens a new tmux window, as a new tab');
  await click('.bt-tabstrip__new');
  await until('two tabs', `document.querySelectorAll('.bt-tabstrip [role="tab"]').length === 2`);
  await until('the new tab is the selected one', `document.querySelectorAll('.bt-tabstrip [role="tab"]')[1].getAttribute('aria-selected') === 'true'`);
  await until('its terminal is ready', `document.querySelectorAll('.bt-main > .bt-terminal .bt-xterm[data-ready="true"]').length === 2`);
  await shot('second-window');

  console.log('Double-clicking a tab renames that tmux window');
  const box = await js(`(() => { const r = document.querySelectorAll('.bt-tabstrip [role="tab"]')[1].getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  for (const clickCount of [1, 2]) {
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount });
  }
  await until('the rename field', `document.activeElement?.classList.contains('bt-tab__rename')`);
  await typeText('api server');
  await key('Enter', 'Enter', 13);
  // The tab changes only when tmux itself reports the new name.
  await until('the tab has tmux\'s new name', `[...document.querySelectorAll('.bt-tabstrip [role="tab"] .bt-tab__name')].map((n) => n.textContent).includes('api server')`);
  await shot('tab-renamed');

  // RTM F-27: a session started in another folder splits the host's list into folders.
  console.log('A session in another folder groups the sidebar by folder');
  await js(`document.querySelector('.bt-xterm:not([hidden]) .xterm-helper-textarea').focus()`);
  await typeText('mkdir -p /tmp/elsewhere && tmux new-session -d -s away -c /tmp/elsewhere');
  await key('Enter', 'Enter', 13);
  await until('away listed, after the next refresh', `${sessionNames('box')}.includes('away')`, 30_000);
  const folders = await js(`[...${hostRow('box')}.querySelectorAll('.bt-tree__folder')].map((f) => f.querySelector('.bt-tree__name').textContent + '=' + [...f.querySelectorAll('.bt-tree__session .bt-tree__name')].map((n) => n.textContent).join(','))`);
  check(`grouped by folder: ${JSON.stringify(folders)}`, folders.some((f) => f === 'elsewhere=away') && folders.some((f) => f.startsWith('~=') && f.includes('dev')));
  await shot('folders');
  // Owner 2026-12-26: a folder's + starts a session in THAT folder, over the real connection.
  const before = await js(`${sessionNames('box')}.length`);
  await js(`(() => { const f = [...${hostRow('box')}.querySelectorAll('.bt-tree__folder')].find((r) => r.querySelector('.bt-tree__name').textContent === 'elsewhere'); f.querySelector('.bt-tree__folder-new').click(); })()`);
  await until('a new session under elsewhere', `[...${hostRow('box')}.querySelectorAll('.bt-tree__folder')].find((r) => r.querySelector('.bt-tree__name').textContent === 'elsewhere')?.querySelectorAll('.bt-tree__session').length === 2`, 20_000);
  check('the folder + started a session in that folder', (await js(`${sessionNames('box')}.length`)) === before + 1);
  await shot('folder-new-session');
  // The + also OPENS the new session. Detaching before that open has landed raced it (CI,
  // 2026-12-27: "timed out waiting for: nothing attached"), so wait until it is the one shown.
  const fresh = await js(`[...[...${hostRow('box')}.querySelectorAll('.bt-tree__folder')].find((r) => r.querySelector('.bt-tree__name').textContent === 'elsewhere').querySelectorAll('.bt-tree__session .bt-tree__name')].map((n) => n.textContent).find((name) => name !== 'away')`);
  await until('the new session is open', `document.querySelector('.bt-session-header')?.textContent.includes(${JSON.stringify(String(fresh))}) && document.querySelector('.bt-xterm:not([hidden])[data-ready="true"]') !== null`, 20_000);

  // RTM F-27c, F-27d: the user's own groups, kept on this computer; tmux is never asked.
  console.log('A folder group of your own, and a session moved into it');
  const group = (label) => `[...${hostRow('box')}.querySelectorAll('.bt-tree__folder')].find((r) => r.querySelector(':scope > .bt-tree__row .bt-tree__name').textContent === ${JSON.stringify(label)})`;
  const groupSessions = (label) => `[...(${group(label)}?.querySelectorAll('.bt-tree__session .bt-tree__name') ?? [])].map((n) => n.textContent)`;
  await tag('box');
  await rightClick('[data-e2e="row"]');
  await until('the host menu', `document.querySelector('[role="menu"]') !== null`);
  await js(`[...document.querySelectorAll('[role="menuitem"]')].find((b) => b.textContent === 'New folder group…').click()`);
  await until('the New folder group dialog', `document.querySelector('.bt-folder-dialog__input') !== null`);
  check('it says nothing is made on the server', await js(`document.querySelector('.bt-dialog').textContent.includes('Nothing is created on the server')`));
  await js(`document.querySelector('.bt-folder-dialog__input').focus()`);
  await typeText('~/grouped');
  await key('Enter', 'Enter', 13);
  await until('an empty grouped folder group', `${group('grouped')} !== undefined && ${groupSessions('grouped')}.length === 0`);
  await shot('folder-group-new');
  await js(`(() => { document.querySelectorAll('[data-e2e]').forEach((n) => n.removeAttribute('data-e2e')); [...${group('elsewhere')}.querySelectorAll('.bt-tree__session')].find((r) => r.querySelector('.bt-tree__name').textContent === 'away').setAttribute('data-e2e', 'session'); })()`);
  await rightClick('[data-e2e="session"]');
  await until('the session menu', `[...document.querySelectorAll('[role="menuitem"]')].some((b) => b.textContent === 'Move to folder group…')`);
  await js(`[...document.querySelectorAll('[role="menuitem"]')].find((b) => b.textContent === 'Move to folder group…').click()`);
  await until('the Move dialog', `document.querySelector('.bt-folder-dialog__choices') !== null`);
  check('it says tmux is untouched', await js(`document.querySelector('.bt-dialog').textContent.includes('tmux cannot change where a session started')`));
  await js(`[...document.querySelectorAll('.bt-folder-dialog__choice')].find((l) => l.textContent === '~/grouped').querySelector('input').click()`);
  await js(`document.querySelector('.bt-folder-dialog__confirm').click()`);
  await until('away listed under grouped', `${groupSessions('grouped')}.includes('away')`);
  // Survives the next refresh from tmux, which still says it started in /tmp/elsewhere.
  await tag('box');
  await rightClick('[data-e2e="row"]');
  await until('the host menu', `document.querySelector('[role="menu"]') !== null`);
  await js(`[...document.querySelectorAll('[role="menuitem"]')].find((b) => b.textContent === 'Refresh sessions').click()`);
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  check('away is still under grouped after a refresh', await js(`${groupSessions('grouped')}.includes('away')`));
  check('its row says where tmux says it started', await js(`[...${group('grouped')}.querySelectorAll('.bt-tree__session .bt-tree__name')].find((n) => n.textContent === 'away').title.includes('started in /tmp/elsewhere')`));
  await shot('folder-group-moved');
  // And by dragging: the other session under elsewhere goes to grouped too.
  await js(`(() => {
    const from = ${group('elsewhere')}.querySelector('.bt-tree__session');
    const to = ${group('grouped')};
    const data = new DataTransfer();
    from.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: data }));
    to.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: data }));
    to.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data }));
    from.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: data }));
  })()`);
  await until('both sessions under grouped, and elsewhere gone', `${groupSessions('grouped')}.length === 2 && ${group('elsewhere')} === undefined`);

  console.log('The sidebar shows the CPU and memory of this computer');
  await until('both figures', `document.querySelectorAll('.bt-meter [role="meter"]').length === 2`);
  const meters = await js(`[...document.querySelectorAll('.bt-meter [role="meter"]')].map((m) => ({ name: m.getAttribute('aria-label'), now: Number(m.getAttribute('aria-valuenow')), title: m.title }))`);
  check(`real figures: ${meters.map((m) => m.title).join('; ')}`, meters[0].name === 'CPU' && meters[1].name === 'Memory' && meters.every((m) => m.now >= 0 && m.now <= 100) && meters[1].now > 0 && meters[1].now < 100);
  check('it fits the sidebar', await js(`(() => { const f = document.querySelector('.bt-sidebar__footer'); return f.scrollWidth <= f.clientWidth; })()`));

  console.log('Detach leaves the session on the server');
  await js(`[...document.querySelectorAll('.bt-session-header__actions button')].find((b) => b.textContent === 'Detach').click()`);
  await until('nothing attached', `document.querySelector('.bt-session-header__title--empty') !== null`);
  await until('dev still listed, with its two windows', `${sessionNames('box')}.includes('dev')`);
  // The session's terminal is gone. The terminal panel's shell is this computer's and stays,
  // hidden (2026-12-26): detaching a session never ends a local shell.
  check('no terminal of the session is left behind', await js(`document.querySelector('.bt-main > .bt-terminal .xterm') === null`));
  check('the hidden terminal panel kept its shell', await js(`document.querySelector('.bt-local[hidden] .xterm') !== null`));

  console.log('Disconnect, reconnect: the sessions are still on the server');
  await tag('box');
  await click('[data-e2e="row"] .bt-tree__disconnect');
  await until('box idle', `${hostState('box')} === 'idle'`);
  check('the sessions are no longer shown as current', (await js(`${sessionNames('box')}.length`)) === 0);
  await tag('box');
  await click('[data-e2e="row"] .bt-tree__connect');
  await until('box sessions back', `${sessionNames('box')}.includes('dev') && ${sessionNames('box')}.includes('build')`);
  await shot('reconnected');

  // RTM F-70, F-72, F-87. The agent is a stand-in made here, on the test server: it prints what
  // it was given, asks a question, and ends when answered. No real agent, and no account.
  console.log('Agents: one sentence, the commands shown, Start, and its card on the dashboard');
  await js(`[...${hostRow('box')}.querySelectorAll('.bt-tree__session')].find((s) => s.textContent.includes('build')).setAttribute('data-e2e', 'task-setup')`);
  await click('[data-e2e="task-setup"]');
  await until('the build session is open', `document.querySelector('.bt-session-header__title')?.textContent.includes('build') && document.querySelector('.bt-main > .bt-terminal .bt-xterm[data-ready="true"]:not([hidden]) .xterm-rows')?.textContent.includes('$')`);
  await js(`document.querySelector('.bt-main > .bt-terminal .bt-xterm:not([hidden]) .xterm-helper-textarea').focus()`);
  await typeText(
    `mkdir -p ~/.local/bin ~/shop && echo "[]" > ~/.agents.json && printf '#!/bin/sh\\nif [ "$1" = agents ]; then exec cat ~/.agents.json; fi\\necho "given: $1"\\nprintf "Shall I go on? [y/N] "\\nread -r answer\\n' > ~/.local/bin/claude && chmod +x ~/.local/bin/claude && ` +
      `echo 'export PATH="$HOME/.local/bin:$PATH"' | tee -a ~/.profile >> ~/.zshenv; cd ~/shop && git init -q && ` +
      `git -c user.name=alice -c user.email=alice@example.com commit -q --allow-empty -m first && echo "shop-$((6*7))"`,
  );
  await key('Enter', 'Enter', 13);
  // Setting up, not the app: git's first run on a busy macOS runner took over 30 s (2026-12-30).
  await until('the stand-in agent and the project are made', `[...document.querySelectorAll('.xterm-rows > div')].some((row) => row.textContent.trim() === 'shop-42')`, 120_000);
  // It once landed under the footer: the sidebar places its rows by number.
  check('Agents is above the hosts', await js(`document.querySelector('.bt-tasks-entry').getBoundingClientRect().bottom <= document.querySelector('.bt-tree').getBoundingClientRect().top`));
  await click('.bt-tasks-entry');
  await until('with no tasks yet, the Start box', `document.querySelector('.bt-tasks__brief') !== null`);
  check('the keyboard is in the box, ready to type', await js(`document.activeElement?.classList.contains('bt-tasks__brief')`));
  check('Start waits for something to start', await js(`document.querySelector('.bt-tasks__start').disabled`));
  await shot('task-start-empty');
  // Owner 2026-12-31: the Folder box searches the server, and Tab completes as a shell does.
  await click('.bt-tasks__folder');
  await until('what is beside the folder', `[...document.querySelectorAll('.bt-folderlist__option')].some((o) => o.textContent === '~/shop')`);
  await js(`document.querySelector('.bt-tasks__folder').select()`);
  await typeText('~/sho');
  await until('the folder, found on the server', `document.querySelector('.bt-folderlist__note')?.textContent.startsWith('Tab') === true && [...document.querySelectorAll('.bt-folderlist__option')].some((o) => o.textContent === '~/shop')`);
  check('the list is inside the window, under the box', await js(`(() => { const l = document.querySelector('.bt-folderlist').getBoundingClientRect(); const b = document.querySelector('.bt-tasks__folder').getBoundingClientRect(); return Math.abs(l.left - b.left) < 2 && l.top >= b.bottom - 1 && l.bottom <= window.innerHeight; })()`));
  await shot('folder-search');
  await key('Tab', 'Tab', 9);
  await until('Tab completed it', `document.querySelector('.bt-tasks__folder').value === '~/shop/'`);
  await key('Escape', 'Escape', 27);
  await until('Escape closed the list', `document.querySelector('.bt-folderlist') === null`);
  check('and only the list', await js(`document.querySelector('.bt-tasks__form') !== null`));
  await js(`document.querySelector('.bt-tasks__brief').focus()`);
  await typeText(`Add VAT to the cart total; don't touch $HOME`);
  await until('the commands', `document.querySelector('.bt-tasks__commands') !== null`);
  const taskCommands = await js(`document.querySelector('.bt-tasks__commands').textContent`);
  check(
    `the exact commands are shown first (${JSON.stringify(taskCommands)})`,
    taskCommands ===
      [
        'cd ~/shop',
        'git worktree add -b task/add-vat-to-the-cart-total-dont ~/shop-tasks/add-vat-to-the-cart-total-dont HEAD',
        'cd ~/shop-tasks/add-vat-to-the-cart-total-dont',
        'tmux new-session -d -s add-vat-to-the-cart-total-dont',
        `claude 'Add VAT to the cart total; don'\\''t touch $HOME'`,
      ].join('\n'),
  );
  check('the box fits in the window', await js(`(() => { const r = document.querySelector('.bt-tasks__form').closest('dialog').getBoundingClientRect(); return r.top >= 0 && r.bottom <= window.innerHeight + 1; })()`));
  await shot('task-start');
  await click('.bt-tasks__start');
  await until('the agent has its brief, exactly', `document.querySelector('.bt-main > .bt-terminal .bt-xterm:not([hidden]) .xterm-rows')?.textContent.includes("given: Add VAT to the cart total; don't touch $HOME")`);
  check('its session is open', await js(`document.querySelector('.bt-session-header__title').textContent.includes('add-vat')`));
  await shot('task-running-window');
  /** Cards that travel to another column have arrived. */
  const settled = () => until('the cards are in place', `document.querySelector('.bt-dash__travelling') === null`);
  const vatCard = `[...document.querySelectorAll('.bt-dash__card')].find((c) => c.textContent.includes('add-vat'))`;
  const vatColumn = `${vatCard}?.closest('[data-column]')?.dataset.column`;
  await until('its card is on the dashboard, in a column that fits', `['working', 'needs-you'].includes(${vatColumn})`, 45_000);
  check('the card of the open window is marked', await js(`${vatCard}.dataset.open === 'true'`));
  // DESIGN §5, "The dashboard": the agents get the space, and the session keeps a usable size.
  await until('the session under the dashboard keeps 24 rows', `document.querySelectorAll('.bt-main > .bt-terminal .bt-xterm:not([hidden]) .xterm-rows > div').length >= 24`);
  const split = JSON.parse(await js(`(() => { const h = (s) => Math.round(document.querySelector(s).getBoundingClientRect().height); return JSON.stringify({ dash: h('.bt-dash'), low: h('.bt-main > .bt-terminal'), over: document.documentElement.scrollWidth - window.innerWidth }); })()`));
  check(`agents above, terminal below, nothing off the side (${JSON.stringify(split)})`, split.dash > 150 && split.low > 100 && split.over <= 0);
  check('its last line is in sight', await js(`(() => { const box = document.querySelector('.bt-main > .bt-terminal .bt-xterm:not([hidden])').getBoundingClientRect(); const row = [...document.querySelectorAll('.bt-main > .bt-terminal .bt-xterm:not([hidden]) .xterm-rows > div')].find((r) => r.textContent.includes('Shall I go on?')); if (!row) return false; const r = row.getBoundingClientRect(); return r.top >= box.top - 1 && r.bottom <= box.bottom + 1; })()`));
  await settled();
  await shot('dashboard');
  await js(`[...document.querySelectorAll('.bt-split button')].find((b) => b.textContent === 'Full size').click()`);
  await until('the terminal alone', `document.querySelector('.bt-dash__columns') === null && document.querySelector('.bt-main > .bt-terminal').getBoundingClientRect().height > ${split.low} + 50`);
  await click('.bt-dash__show');
  await until('the dashboard again', `document.querySelector('.bt-dash__columns') !== null`);
  await click('.bt-dash__new');
  await until('the box again, with the last choices', `document.querySelector('.bt-tasks__folder') !== null`);
  await js(`document.querySelector('.bt-tasks__brief').focus()`);
  await typeText('Update the help page');
  await click('.bt-tasks__aside');
  await until('a task for later is in To do', `document.querySelector('[data-column="todo"] .bt-dash__card')?.textContent.includes('Update the help page') && document.querySelector('.bt-tasks__form') === null`);
  await js(`${vatCard}.querySelector('.bt-dash__open').click()`);
  await js(`document.querySelector('.bt-main > .bt-terminal .bt-xterm:not([hidden]) .xterm-helper-textarea').focus()`);
  await typeText('y');
  await key('Enter', 'Enter', 13);
  await until('the card moved to Ready to check by itself, not to Done', `${vatColumn} === 'check'`, 60_000);
  await js(`[...${vatCard}.querySelectorAll('button')].find((b) => b.textContent === 'Mark done').click()`);
  await until('only the user moves it to Done', `${vatColumn} === 'done'`);
  await settled();
  await shot('dashboard-done');

  // Several agents at once. The stand-in answers `claude agents --json` as Claude Code does.
  console.log('Many agents: each is in its column, by what it says of itself');
  const agents = { 'checkout-form': 'busy', 'search-page': 'busy', 'api-tests': 'busy', 'image-upload': 'busy', 'login-fix': 'permission prompt', 'invoice-pdf': 'input needed', 'docs-update': 'idle' };
  const report = (all) => [
    `{ echo "["; tmux list-panes -a -F "#{session_name} #{pane_pid}" | while read -r n p; do case "$n" in`,
    ...Object.entries(agents).map(([name, status]) => `${name}) s='${all ?? status}';;`),
    `*) continue;; esac; case "$s" in *' '*) s="waiting\\",\\"waitingFor\\":\\"$s";; esac`,
    `printf '%s{"pid":%s,"kind":"interactive","status":"%b"}' "$c" "$p" "$s"; c=,; done; echo "]"; } > ~/.agents.next; mv ~/.agents.next ~/.agents.json`,
  ].join('\n');
  const runThere = async (script, done) => {
    await js(`document.querySelector('.bt-main > .bt-terminal .bt-xterm:not([hidden]) .xterm-helper-textarea').focus()`);
    await typeText(`clear; echo ${Buffer.from(script).toString('base64')} | base64 -d > ~/step.sh; clear; sh ~/step.sh; echo "${done}-$((6*7))"`);
    await key('Enter', 'Enter', 13);
    await until(`${done} ran on the server`, `[...document.querySelectorAll('.bt-main > .bt-terminal .bt-xterm:not([hidden]) .xterm-rows > div')].some((row) => row.textContent.trim() === '${done}-42')`, 60_000);
  };
  const cardsFit = `(() => { const out = []; for (const e of document.querySelectorAll('.bt-dash__card, .bt-dash__card button, .bt-dash__card strong')) { const c = e.closest('.bt-dash__list').getBoundingClientRect(); const r = e.getBoundingClientRect(); if (r.left < c.left - 1 || r.right > c.right + 1 || (e.tagName === 'STRONG' && e.scrollWidth > e.clientWidth + 1 && !e.textContent.startsWith('add-vat'))) out.push(e.textContent); } return JSON.stringify(out); })()`;
  const cardIn = (name) => `[...document.querySelectorAll('.bt-dash__open')].find((c) => c.querySelector('strong').textContent === '${name}')?.closest('[data-column]').dataset.column`;
  const openSessionNamed = async (name) => {
    await js(`[...${hostRow('box')}.querySelectorAll('.bt-tree__session')].find((s) => s.textContent.includes('${name}')).click()`);
    await until(`${name} is open`, `document.querySelector('.bt-session-header__title')?.textContent.includes('${name}') && document.querySelector('.bt-main > .bt-terminal .bt-xterm[data-ready="true"]:not([hidden]) .xterm-rows') !== null`);
  };
  // belayterm asked this server before the stand-in was there; after a "not here" it waits ten
  // minutes, or for a new connection, before it asks again (host-service.ts).
  await tag('box');
  await click('[data-e2e="row"] .bt-tree__disconnect');
  await until('box idle again', `${hostState('box')} === 'idle'`);
  await tag('box');
  await click('[data-e2e="row"] .bt-tree__connect');
  await until('box sessions back again', `${sessionNames('box')}.includes('build')`);
  await openSessionNamed('build');
  await runThere(
    [
      `printf '#!/bin/sh\\necho "Reading the project"\\necho "Working on it"\\nsleep 3000\\n:\\n' > ~/.local/bin/worker; chmod +x ~/.local/bin/worker`,
      ...Object.keys(agents).map((name) => `tmux new-session -d -s ${name} -c ~/shop "$HOME/.local/bin/worker"`),
      report('busy'),
    ].join('\n'),
    'agents',
  );
  // An agent's report is matched to its window by terminal. WSL 1, the Windows runner's stand-in
  // server, may have a `ps` that cannot say; then the app must claim nothing. Nowhere else.
  await runThere('ps -o tty= -o pid= -o stat= -p $$', 'asked');
  const ofShell = await js(`[...document.querySelectorAll('.bt-main > .bt-terminal .bt-xterm:not([hidden]) .xterm-rows > div')].map((r) => r.textContent.trim()).filter((t) => t !== '' && !t.includes('$') && !t.startsWith('asked')).join(' | ')`);
  console.log(`  what this server's ps says of the shell: "${ofShell}"`);
  const namesTerminals = /^[a-z]\S*\s+\d+\s+\S*\+/.test(ofShell);
  check('this server can say which terminal a program is in, or is WSL 1', namesTerminals || process.platform === 'win32');
  if (namesTerminals) {
    for (const name of Object.keys(agents)) await until(`${name} is working`, `${cardIn(name)} === 'working'`, 60_000);
    await runThere(report(null), 'changed');
    for (const [name, status] of Object.entries(agents)) {
      const column = { busy: 'working', idle: 'check' }[status] ?? 'needs-you';
      await until(`${name} is in ${column}`, `${cardIn(name)} === '${column}'`, 60_000);
    }
    check('the top line counts who needs the user', await js(`document.querySelector('.bt-dash__count').textContent.includes('2 need you')`));
    await settled();
    check('no copy of a card is left behind', await js(`document.querySelectorAll('.bt-dash__columns article:not([data-card])').length === 0`));
    await js(`[...document.querySelectorAll('.bt-dash__open')].find((c) => c.querySelector('strong').textContent === 'search-page').click()`);
    await until('a click opens that agent below', `document.querySelector('.bt-session-header__title')?.textContent.includes('search-page') && document.querySelector('.bt-main > .bt-terminal .xterm-rows')?.textContent.includes('Working on it')`);
    await settled();
    await shot('dashboard-many');
    check('every name is whole, and nothing sticks out of a card', (await js(cardsFit)) === '[]');
    await send('Emulation.setDeviceMetricsOverride', { width: 1900, height: 1000, deviceScaleFactor: 1, mobile: false });
    await until('in a wide window the terminal is beside the agents', `document.querySelector('.bt-main > .bt-terminal').getBoundingClientRect().left >= document.querySelector('.bt-dash').getBoundingClientRect().right - 1`);
    await settled();
    await until('the session fits the space beside them', `(() => { const x = document.querySelector('.bt-main > .bt-terminal .bt-xterm:not([hidden])'); return x.scrollWidth <= x.clientWidth + 1; })()`);
    check('its name is whole', await js(`(() => { const n = document.querySelector('.bt-session-header__name'); return n.scrollWidth <= n.clientWidth + 1 && n.getBoundingClientRect().right <= document.querySelector('.bt-session-header__actions').getBoundingClientRect().left + 1 || n.getBoundingClientRect().bottom <= document.querySelector('.bt-session-header__actions').getBoundingClientRect().top + 1; })()`));
    await shot('dashboard-wide');
    await send('Emulation.setDeviceMetricsOverride', { width: 1000, height: 700, deviceScaleFactor: 1, mobile: false });
    await until('in a small window it is below', `document.querySelector('.bt-main > .bt-terminal').getBoundingClientRect().top >= document.querySelector('.bt-dash').getBoundingClientRect().bottom - 1`);
    check('nothing falls off the side of a small window', await js(`document.documentElement.scrollWidth <= window.innerWidth`));
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
    await settled();
    await shot('dashboard-small-light');
    const small = await js(cardsFit);
    check(`the cards are whole in a small window too (${small})`, small === '[]');
    await send('Emulation.setEmulatedMedia', { features: [] });
    await send('Emulation.clearDeviceMetricsOverride');
  } else {
    console.log('  SKIPPED here: the columns of many agents (checked on Linux and macOS)');
    await new Promise((resolve) => setTimeout(resolve, 15_000));
    check('without a report, none of them is claimed to be an agent', await js(`document.querySelectorAll('[data-column="working"] .bt-dash__card, [data-column="needs-you"] .bt-dash__card, [data-column="check"] .bt-dash__card').length === 0`));
  }
  await openSessionNamed('build');
  await runThere(Object.keys(agents).map((name) => `tmux kill-session -t =${name}`).join('\n'), 'ended');
  await until('their sessions are gone', `!${sessionNames('box')}.includes('search-page')`, 60_000);
  await until('their cards are gone', `${cardIn('search-page')} === undefined`, 60_000);
  check('the folder group of your own is kept after reconnecting', await js(`${groupSessions('grouped')}.includes('away')`));

  console.log('A host whose key CHANGED is blocked loudly');
  await tag('changed');
  await click('[data-e2e="row"] .bt-tree__connect');
  await until('the host-key alert', `document.querySelector('.bt-hostkey')?.textContent.includes('refused to connect') ?? false`);
  await shot('host-key-changed');
  check('changed host is not connected', (await js(hostState('changed'))) === 'failed');
  check('the only way out is "OK — not connected"', JSON.stringify(await js(`[...document.querySelector('.bt-hostkey').closest('dialog').querySelectorAll('button')].map((b) => b.textContent)`)) === JSON.stringify(['OK — not connected']));
  await js(`document.querySelector('.bt-hostkey').closest('dialog').querySelector('button').click()`);
  await until('the alert is gone', `document.querySelector('.bt-hostkey') === null`);

  console.log('A host never accepted with ssh is refused, with the reason on screen');
  await tag('never-trusted');
  await click('[data-e2e="row"] .bt-tree__connect');
  await until('never-trusted failed', `${hostState('never-trusted')} === 'failed'`);
  // Until 0.1.6 the reason said to connect once with ssh; now the app offers to check the key
  // itself (DESIGN §6). Connecting still sends nothing: trust is a separate click.
  check('says it has not seen this server before', await js(`${hostRow('never-trusted')}.closest('li').textContent.includes('has not seen this server before')`));
  check('offers "Check identity and trust…"', await js(`${hostRow('never-trusted')}.closest('li').querySelector('.bt-trust-host') !== null`));
  check('a host whose key CHANGED is never offered trust', await js(`${hostRow('changed')}.closest('li').querySelector('.bt-trust-host') === null`));

  console.log('A port with nothing listening is offline, not failed');
  await tag('refused');
  await click('[data-e2e="row"] .bt-tree__connect');
  await until('refused offline', `${hostState('refused')} === 'offline'`);
  await shot('failures');

  console.log('Settings lists every connection, and switches the theme');
  const brightness = `(() => { const [r, g, b] = getComputedStyle(document.body).backgroundColor.match(/\\d+/g).map(Number); return r + g + b; })()`;
  await click('.bt-settings-button');
  await until('the settings page', `document.querySelectorAll('.bt-settings__table tbody tr').length === 5`);
  check(
    'one row per host, in config order',
    JSON.stringify(await js(`[...document.querySelectorAll('.bt-settings__table tbody tr')].map((r) => r.dataset.host)`)) ===
      JSON.stringify(['box', 'refused', 'changed', 'never-trusted', 'cloud-box']),
  );
  check(
    'the details come from the config',
    // 0.1.10: the Show box is the first cell now.
    JSON.stringify(await js(`[...document.querySelectorAll('tr[data-host="refused"] > *')].slice(2, 6).map((c) => c.textContent)`)) ===
      JSON.stringify(['box.example.com', 'alice', '2222', 'Direct']),
  );
  check('box shows as connected there too', (await js(`document.querySelector('tr[data-host="box"] .bt-settings__status').dataset.state`)) === 'connected');

  // RTM F-12a: Test says whether a host works, and why not, in words.
  const testHost = (alias) => js(`document.querySelector('tr[data-host="${alias}"] .bt-settings__test').click()`);
  const testResult = (alias) => `document.querySelector('tr[data-host="${alias}"] .bt-settings__status').dataset.test`;
  await testHost('box');
  await until('box tested', `${testResult('box')} === 'ok'`);
  await testHost('refused');
  await until('refused tested', `${testResult('refused')} === 'failed'`, 20_000);
  const refusedText = await js(`document.querySelector('tr[data-host="refused"] .bt-settings__status').textContent`);
  check(`Test says why refused fails: ${refusedText}`, /refused|accepting|port|answer/i.test(refusedText));
  await shot('settings-test');
  // RTM F-12b: these five live in the user's own ~/.ssh/config, so none is belayterm's to edit.
  check("no Edit on the user's own hosts", (await js(`document.querySelectorAll('.bt-settings__edit').length`)) === 0);
  // Owner 2026-12-26: their Edit first asks to copy the host into belayterm.conf ("Make editable").
  check('Edit on them asks to copy first', (await js(`document.querySelectorAll('.bt-settings__adopt').length`)) > 0);
  check('the table fits: no sideways scroll', await js(`(() => { const w = document.querySelector('.bt-settings__tablewrap'); return w.scrollWidth <= w.clientWidth; })()`));

  // RTM F-12: untick Show and the host leaves the sidebar; Show all brings it back.
  await js(`document.querySelector('tr[data-host="never-trusted"] input[type="checkbox"]').click()`);
  await until('never-trusted hidden', `![...document.querySelectorAll('.bt-tree__host .bt-tree__name')].some((n) => n.textContent === 'never-trusted')`);
  check('the rest stay in the sidebar', (await js(`document.querySelectorAll('.bt-tree__host').length`)) === 4);
  await js(`[...document.querySelectorAll('.bt-settings__toolbar button')].find((b) => b.textContent === 'Show all').click()`);
  await until('all five back', `document.querySelectorAll('.bt-tree__host').length === 5`);
  await until('dark is chosen', `document.querySelector('.bt-settings__segment[data-value="dark"]').getAttribute('aria-checked') === 'true'`);
  await shot('settings-dark');
  await click('.bt-settings__segment[data-value="light"]');
  await until('the window turns light', `${brightness} > 600`);
  // The window can turn light (nativeTheme → prefers-color-scheme) a frame before the control
  // hears back from main, so wait for it as 'dark is chosen' does, rather than read it once.
  await until('light is now the one chosen', `document.querySelector('.bt-settings__segment[data-value="light"]').getAttribute('aria-checked') === 'true'`, 5_000);
  await shot('settings-light');
  await click('.bt-settings__segment[data-value="dark"]');
  await until('the window is dark again', `${brightness} < 150`);

  // RTM F-27g: the meter of this computer goes and comes with its switch.
  await js(`document.querySelector('.bt-settings__meter').click()`);
  await until('the meter gone', `document.querySelector('.bt-meter') === null`);
  await js(`document.querySelector('.bt-settings__meter').click()`);
  await until('the meter back', `document.querySelector('.bt-meter') !== null`);

  // RTM F-65: Start/Stop for an AWS server, off until switched on here. The `aws` here is a
  // stand-in (desktop.sh, native.mjs) that logs what it was asked.
  console.log('Settings → Cloud servers switches Start/Stop on for the AWS host');
  const awsLog = process.env.BT_AWS_LOG ?? '/tmp/aws-calls';
  const awsCalls = () => (existsSync(awsLog) ? readFileSync(awsLog, 'utf8').trim().split(/\r?\n/) : []);
  check('listing hosts asked AWS nothing, only whether aws is installed', awsCalls().every((line) => line === '--version'));
  check('only the AWS host is offered', (await js(`document.querySelectorAll('.bt-settings__cloud-switch').length`)) === 1);
  check('and it is off', (await js(`document.querySelector('.bt-settings__cloud-switch').checked`)) === false);
  await js(`document.querySelector('.bt-settings__cloud-switch').click()`);
  await until('switched on', `document.querySelector('.bt-settings__cloud-switch').checked`);
  await js(`document.querySelector('#bt-settings-cloud').scrollIntoView({ block: 'start' })`);
  await shot('settings-cloud');

  // Owner 2026-12-27, "start with AI settings" (RTM F-48). Off at first. Claude reads the key
  // from the clipboard in main: what is on it now is the copied agent-bridge command, not a key,
  // so it is refused without a word to Anthropic. A model on this computer is found through a
  // stand-in local server on 127.0.0.1, the same requests Ollama and LM Studio answer.
  console.log('Settings → AI is off; Claude refuses a clipboard with no key; a local model is found and chosen');
  const localModels = await startLocalModel('unused');
  const localAddress = localModels.address;
  try {
    await js(`document.querySelector('#bt-settings-ai').scrollIntoView({ block: 'start' })`);
    check('AI starts off', await js(`document.querySelector('.bt-ai__provider--off').checked && document.querySelector('.bt-ai__state').textContent.startsWith('Off.')`));
    await js(`document.querySelector('.bt-ai__provider--anthropic').click()`);
    await until('Claude chosen, with no key', `document.querySelector('.bt-ai__state')?.textContent.includes('no key yet')`);
    await js(`document.querySelector('.bt-ai__use-key').click()`);
    await until('a clipboard with no key, refused', `document.querySelector('.bt-ai__note')?.textContent.includes('has no Anthropic key on it')`);
    await shot('settings-ai-claude');
    await js(`document.querySelector('.bt-ai__provider--local').click()`);
    await until('the local address field', `document.querySelector('.bt-ai__address') !== null`);
    await js(`(() => { const input = document.querySelector('.bt-ai__address'); input.focus(); input.select(); })()`);
    await typeText(localAddress);
    await js(`document.querySelector('.bt-ai__find').click()`);
    await until('two local models found', `document.querySelector('.bt-ai__note')?.textContent === 'Found 2 models.'`);
    await js(`(() => {
      const select = document.querySelector('.bt-ai__local-model');
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
      setter.call(select, 'qwen3:8b');
      select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await until('the local model chosen', `document.querySelector('.bt-ai__state')?.textContent === 'Using qwen3:8b on this computer. Nothing leaves this computer.'`);
    await shot('settings-ai-local');
    await js(`document.querySelector('.bt-ai__provider--off').click()`);
    await until('AI off again', `document.querySelector('.bt-ai__state')?.textContent.startsWith('Off.')`);
  } finally {
    localModels.close();
  }
  await js(`[...document.querySelectorAll('.bt-dialog--wide button')].find((b) => b.textContent === 'Done').click()`);
  await until('settings closed', `document.querySelector('.bt-dialog--wide') === null`);

  console.log('The sidebar shows the server stopped; Start server starts it');
  await tag('cloud-box');
  await until('server stopped', `${hostRow('cloud-box')}.closest('li').textContent.includes('server stopped')`);
  check('nothing was started by switching it on', !awsCalls().some((line) => line.startsWith('ec2 start-instances')));
  await shot('cloud-stopped');
  await click('[data-e2e="row"] .bt-start-server');
  await until('server starting', `${hostRow('cloud-box')}.closest('li').textContent.includes('server starting')`);
  await until('server running', `${hostRow('cloud-box')}.closest('li').textContent.includes('server running')`, 20_000);
  check(
    'aws was asked for that instance in that region, and nothing else',
    awsCalls()
      .filter((line) => line !== '--version')
      .every((line) => /^ec2 (describe|start)-instances --instance-ids i-12345678 --query \S+ --output text --region ap-southeast-2$/.test(line)),
  );
  check('it started the server once', awsCalls().filter((line) => line.startsWith('ec2 start-instances')).length === 1);
  await shot('cloud-started');
  await rightClick('[data-e2e="row"]');
  await until('the host menu', `document.querySelector('.bt-contextmenu') !== null`);
  check(
    'the menu offers Stop server… now it runs',
    await js(`[...document.querySelectorAll('.bt-contextmenu__item')].some((b) => b.textContent === 'Stop server…' && !b.disabled)`),
  );
  await key('Escape', 'Escape', 27);
  await until('menu closed', `document.querySelector('.bt-contextmenu') === null`);

  // RTM F-57: the guide, from the sidebar's link; searching it finds the journal page.
  console.log('The guide opens, and its search finds what journal does');
  await click('.bt-guide-button');
  await until('the guide', `document.querySelector('.bt-guide__page')?.dataset.section === 'start'`);
  await js(`(() => { const box = document.querySelector('.bt-guide__search'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(box, 'journal'); box.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await until('the journal page', `document.querySelector('.bt-guide__page')?.dataset.section === 'journal'`);
  check('the guide fits in the window', await js(`(() => { const r = document.querySelector('.bt-guide').closest('dialog').getBoundingClientRect(); return r.top >= 0 && r.bottom <= window.innerHeight + 1; })()`));
  await shot('guide');
  await js(`[...document.querySelectorAll('.bt-dialog button')].find((b) => b.textContent === 'Done').click()`);
  await until('guide closed', `document.querySelector('.bt-guide') === null`);

  console.log('A short window: only the host list scrolls, and Add host scrolls inside itself');
  // Regression (macOS, 2026-12-23): visually-hidden labels low in a long list made the page
  // taller than the window (376px at 300 here), so scrolling moved the whole app. 300px is
  // below the window's 560px minimum on purpose: a squeeze no real window gets. (Until 0.1.6
  // the + button opened a note here; it now opens Add host, checked below.)
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 300, deviceScaleFactor: 1, mobile: false });
  await js(`[...document.querySelectorAll('.bt-tree__host .bt-tree__connect')].at(-1).focus()`);
  check('the list scrolls inside itself', await js(`(() => { const t = document.querySelector('.bt-tree'); return t.scrollHeight > t.clientHeight; })()`));
  check('the page is never taller than the window', await js(`document.scrollingElement.scrollHeight <= window.innerHeight`));
  // What a scroll wheel over the sidebar did when the page could scroll.
  await js(`document.scrollingElement.scrollTop = 500`);
  check('the app itself never scrolls', await js(`document.querySelector('.bt-app').scrollTop === 0 && document.scrollingElement.scrollTop === 0`));
  check(
    'the HOSTS header and the footer stay in the window',
    await js(`document.querySelector('.bt-sidebar__header').getBoundingClientRect().top >= 0 && document.querySelector('.bt-sidebar__footer').getBoundingClientRect().bottom <= window.innerHeight + 1`),
  );
  await shot('short-window');
  await click('.bt-add-host');
  await until('Add host', `document.querySelector('.bt-addhost') !== null`);
  const dialog = `document.querySelector('.bt-addhost').closest('dialog')`;
  check('Add host fits in the window', await js(`(() => { const r = ${dialog}.getBoundingClientRect(); return r.top >= 0 && r.bottom <= window.innerHeight + 1; })()`));
  check('and scrolls inside itself to reach its buttons', await js(`${dialog}.scrollHeight > ${dialog}.clientHeight`));
  await shot('short-window-add-host');
  await js(`[...${dialog}.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Cancel').click()`);
  await until('Add host closed', `document.querySelector('.bt-addhost') === null`);
  await send('Emulation.clearDeviceMetricsOverride');
}

/**
 * A stand-in for a model server on this computer (Ollama, LM Studio): the two requests they
 * all answer. Records what it was sent, so a test can see exactly what left belayterm.
 */
async function startLocalModel(answer) {
  const bodies = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      response.setHeader('content-type', 'application/json');
      if (request.url === '/v1/models') {
        response.end(JSON.stringify({ data: [{ id: 'llama3.2:3b' }, { id: 'qwen3:8b' }] }));
      } else if (request.url === '/v1/chat/completions') {
        bodies.push(JSON.parse(body));
        response.end(JSON.stringify({ choices: [{ message: { content: answer } }] }));
      } else {
        response.end('{}');
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { address: `http://127.0.0.1:${String(server.address().port)}`, bodies, close: () => server.close() };
}
