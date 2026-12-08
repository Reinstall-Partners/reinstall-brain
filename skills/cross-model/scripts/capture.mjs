#!/usr/bin/env node
// capture.mjs: the design profile's inputs from a live page — stills, section shots, and motion
// as frame strips (models judge images, not video) plus a WebM for people.
//
//   node capture.mjs --url http://localhost:8080 --out <run>/inputs \
//     [--widths 390,768,1280,1920] [--sections "main > section"] [--section-widths 1280,390] \
//     [--motion motion.json] [--headed]
//
// Puppeteer is resolved from the current directory (npm i -D puppeteer in a scratch folder works).
// Stills are taken with prefers-reduced-motion: reduce, so nothing is caught mid-animation.
//
// motion.json: a list of effects to record, each
//   { "name": "hero-load", "kind": "load", "width": 1280, "frames": 10, "interval": 150 }
//   { "name": "parallax", "kind": "scroll", "width": 1280, "selector": "#how", "from": -600, "to": 400, "frames": 10 }
//   { "name": "faq-open", "kind": "click", "width": 390, "selector": "details summary", "frames": 8, "interval": 60, "clip": "details" }
// load: frames from navigation start. scroll: steady steps from the element's top + from to + to,
// one frame per step (scroll-driven effects line up run to run). click: frames after a click.
// clip: screenshot only that element (else the viewport). Each effect writes
// motion/<name>/frame-NN.png, motion/<name>/strip.png (frames side by side, labelled), a WebM when
// ffmpeg is on PATH, and the running animations' timing in motion/<name>/timing.json.

import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(path.join(process.cwd(), 'noop.js'));
let puppeteer;
try { puppeteer = require('puppeteer'); } catch {
  console.error('capture: puppeteer not found from this directory. Install it here: npm i -D puppeteer');
  process.exit(1);
}

function args(argv) {
  const a = { widths: '390,768,1280,1920', sectionWidths: '1280,390', sections: '' };
  const map = { '--url': 'url', '--out': 'out', '--widths': 'widths', '--sections': 'sections',
    '--section-widths': 'sectionWidths', '--motion': 'motion' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--headed') a.headed = true;
    else if (map[argv[i]]) a[map[argv[i]]] = argv[++i];
    else throw new Error(`unknown argument ${argv[i]}`);
  }
  if (!a.url || !a.out) throw new Error('--url and --out are required');
  return a;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const heightFor = (w) => (w <= 480 ? 844 : w <= 900 ? 1024 : w <= 1440 ? 800 : 1080);
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

async function page(browser, width, reduced) {
  const p = await browser.newPage();
  await p.setViewport({ width, height: heightFor(width), deviceScaleFactor: 1 });
  await p.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: reduced ? 'reduce' : 'no-preference' }]);
  return p;
}

// A full-page screenshot doesn't scroll, so loading="lazy" images below the fold stay empty.
// Make every image eager, walk the page once, and wait for the images to finish.
async function loadLazy(p) {
  await p.evaluate(async () => {
    document.querySelectorAll('img[loading="lazy"]').forEach((i) => { i.loading = 'eager'; });
    for (let y = 0; y < document.body.scrollHeight; y += window.innerHeight) {
      window.scrollTo({ top: y, behavior: 'instant' });
      await new Promise((r) => setTimeout(r, 60));
    }
    window.scrollTo({ top: 0, behavior: 'instant' });
    await Promise.all([...document.images].filter((i) => !i.complete).map((i) => new Promise((r) => { i.onload = i.onerror = r; })));
  });
  await sleep(300);
}

async function stills(browser, a) {
  const dir = path.join(a.out, 'stills');
  fs.mkdirSync(dir, { recursive: true });
  for (const w of a.widths.split(',').map(Number)) {
    const p = await page(browser, w, true);
    await p.goto(a.url, { waitUntil: 'networkidle0' });
    await loadLazy(p);
    await p.screenshot({ path: path.join(dir, `full-${w}.png`), fullPage: true });
    if (a.sections && a.sectionWidths.split(',').map(Number).includes(w)) {
      const els = await p.$$(a.sections);
      for (let i = 0; i < els.length; i++) {
        const name = await els[i].evaluate((e, i) => e.id || e.getAttribute('aria-label') || `section-${i + 1}`, i);
        await els[i].screenshot({ path: path.join(dir, `${String(i + 1).padStart(2, '0')}-${name}-${w}.png`) });
      }
    }
    await p.close();
  }
}

async function timing(p) {
  return p.evaluate(() => document.getAnimations().map((an) => {
    const t = an.effect?.getTiming?.() || {};
    const el = an.effect?.target;
    return {
      type: an.constructor.name, name: an.animationName || an.transitionProperty || an.id || '',
      target: el ? `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}${el.classList?.length ? '.' + [...el.classList].join('.') : ''}` : '',
      duration: t.duration, delay: t.delay, iterations: t.iterations,
      // CSS puts the easing on the keyframes, so the effect's own easing reads 'linear'; take the element's.
      easing: el ? (an.constructor.name === 'CSSTransition' ? getComputedStyle(el).transitionTimingFunction : getComputedStyle(el).animationTimingFunction) : t.easing,
      timeline: an.timeline && an.timeline.constructor.name,
    };
  }));
}

async function strip(browser, files, labels, out) {
  const imgs = files.map((f) => `data:image/png;base64,${fs.readFileSync(f).toString('base64')}`);
  const W = 480, cols = Math.min(4, files.length);
  const html = `<body style="margin:0;background:#fff;font:14px system-ui;display:flex;gap:8px;padding:8px;flex-wrap:wrap;width:${cols * (W + 8)}px">${
    imgs.map((s, i) => `<figure style="margin:0;width:${W}px"><img src="${s}" style="width:${W}px;border:1px solid #ccc;display:block"><figcaption>${i + 1}. ${labels[i]}</figcaption></figure>`).join('')}</body>`;
  const p = await browser.newPage();
  await p.setViewport({ width: cols * (W + 8) + 16, height: 200 });
  await p.setContent(html, { waitUntil: 'load' });
  await p.screenshot({ path: out, fullPage: true });
  await p.close();
}

async function motion(browser, a, m) {
  const dir = path.join(a.out, 'motion', m.name);
  fs.mkdirSync(dir, { recursive: true });
  const p = await page(browser, m.width || 1280, false);
  const frames = m.frames || 10;
  const shot = async (i) => {
    const file = path.join(dir, `frame-${String(i).padStart(2, '0')}.png`);
    const el = m.clip ? await p.$(m.clip) : null;
    if (el) await el.screenshot({ path: file }); else await p.screenshot({ path: file });
    return file;
  };
  let rec = null;
  if (hasFfmpeg && p.screencast) rec = await p.screencast({ path: path.join(dir, `${m.name}.webm`) }).catch(() => null);
  const files = [], labels = [];
  const timings = [];
  if (m.kind === 'load') {
    const t0 = Date.now();
    await p.goto(a.url, { waitUntil: 'domcontentloaded' });
    for (let i = 0; i < frames; i++) {
      files.push(await shot(i)); labels.push(`${Date.now() - t0} ms`);
      if (i === 1) timings.push(...await timing(p));
      await sleep(m.interval || 150);
    }
  } else {
    await p.goto(a.url, { waitUntil: 'networkidle0' });
    await sleep(800);
    if (m.kind === 'scroll') {
      const top = await p.$eval(m.selector, (e) => e.getBoundingClientRect().top + window.scrollY);
      const from = top + (m.from ?? -600), to = top + (m.to ?? 400);
      for (let i = 0; i < frames; i++) {
        const y = Math.round(from + ((to - from) * i) / Math.max(1, frames - 1));
        await p.evaluate((y) => window.scrollTo({ top: y, behavior: 'instant' }), y); // pages with scroll-behavior: smooth would animate
        await sleep(m.settle || 120);
        files.push(await shot(i)); labels.push(`scroll ${y}px`);
        if (i === Math.floor(frames / 2)) timings.push(...await timing(p));
      }
    } else if (m.kind === 'click') {
      await p.$eval(m.selector, (e) => e.scrollIntoView({ block: 'center' }));
      await sleep(300);
      files.push(await shot(0)); labels.push('before');
      const t0 = Date.now();
      await p.click(m.selector);
      for (let i = 1; i < frames; i++) {
        await sleep(m.interval || 60);
        files.push(await shot(i)); labels.push(`${Date.now() - t0} ms`);
        if (i === 1) timings.push(...await timing(p));
      }
    } else throw new Error(`motion ${m.name}: kind must be load, scroll or click`);
  }
  if (rec) { await sleep(300); await rec.stop().catch(() => {}); }
  fs.writeFileSync(path.join(dir, 'timing.json'), JSON.stringify(timings, null, 2));
  await strip(browser, files, labels, path.join(dir, 'strip.png'));
  await p.close();
  return { name: m.name, frames: files.length, webm: !!rec };
}

const a = args(process.argv.slice(2));
fs.mkdirSync(a.out, { recursive: true });
const browser = await puppeteer.launch({ headless: !a.headed, args: ['--hide-scrollbars'] });
try {
  await stills(browser, a);
  const done = [];
  if (a.motion) for (const m of JSON.parse(fs.readFileSync(a.motion, 'utf8'))) done.push(await motion(browser, a, m));
  console.log(JSON.stringify({ out: a.out, motion: done }));
} finally {
  await browser.close();
}
