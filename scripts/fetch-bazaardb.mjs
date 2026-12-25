// Downloads bazaardb.gg/dump.json: every card's current text, values and monster boards.
//
//     npm run data:fetch
//
// The site's owner allows this as long as it's one light request a day, so a copy less than
// 20 hours old is reused (--force to override, please don't automate that).
//
// The site is behind Cloudflare, which turns away scripts. This opens a normal Chrome window and
// asks for the file from there. If a "verify you are human" check appears, solve it in that window;
// the script waits.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const SITE = 'https://bazaardb.gg/';
const root = path.resolve(import.meta.dirname, '..');
const out = path.join(root, '.cache/bazaardb/dump.json');
const PORT = 9388;
const WAIT_MINUTES = 5;
const CHROME = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
].find(p => p && fs.existsSync(p));

const age = fs.existsSync(out) ? (Date.now() - fs.statSync(out).mtimeMs) / 3.6e6 : Infinity;
if (age < 20 && !process.argv.includes('--force')) {
    console.log(`Using the copy from ${age.toFixed(1)} hours ago: ${path.relative(root, out)}`);
    process.exit();
}
if (!CHROME) throw new Error('Chrome not found. Set CHROME_PATH.');

fs.mkdirSync(path.dirname(out), { recursive: true });
const profile = path.join(root, '.cache/chrome').replaceAll('\\', '/'); // keeps the solved check for next time
const chrome = spawn(CHROME, [
    `--user-data-dir=${profile}`, `--remote-debugging-port=${PORT}`, '--mute-audio', '--no-first-run',
    '--no-default-browser-check', '--new-window', SITE,
], { stdio: 'ignore' });

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Runs an expression in the site's tab. */
async function inPage(expression) {
    const tabs = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
    const tab = tabs.find(t => t.type === 'page' && t.url.startsWith(SITE));
    if (!tab) throw new Error('page not open yet');
    const ws = new WebSocket(tab.webSocketDebuggerUrl);
    await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
    try {
        return await new Promise((ok, no) => {
            ws.onclose = () => no(new Error('page closed'));
            ws.onmessage = m => ok(JSON.parse(m.data).result?.result?.value);
            ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
        });
    } finally {
        ws.close();
    }
}

try {
    // The landing page has loaded once its own menu is there; until then it's the Cloudflare check.
    const deadline = Date.now() + WAIT_MINUTES * 60000;
    let ready = false, told = false;
    while (!ready && Date.now() < deadline) {
        await sleep(2000);
        ready = await inPage(`!!document.querySelector('a[href^="/search?c=items"]')`).catch(() => false);
        if (!ready && !told && Date.now() > deadline - (WAIT_MINUTES * 60000 - 15000)) {
            told = true;
            console.log('Waiting for the site. If Chrome shows a "verify you are human" check, please solve it.');
        }
    }
    if (!ready) throw new Error(`bazaardb.gg did not load within ${WAIT_MINUTES} minutes.`);
    const body = await inPage(`fetch('/dump.json').then(r => r.ok ? r.text() : 'HTTP ' + r.status)`);
    const cards = Object.values(JSON.parse(body.startsWith('HTTP') ? (() => { throw new Error(body); })() : body));
    if (cards.length < 1000) throw new Error(`Only ${cards.length} cards; keeping the old copy.`);
    fs.writeFileSync(out, body);
    console.log(`${cards.length} cards -> ${path.relative(root, out)}`);
} finally {
    await inPage('window.close()').catch(() => {});
    chrome.kill();
}
