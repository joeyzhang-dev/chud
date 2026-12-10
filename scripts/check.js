#!/usr/bin/env node
// Zero-dependency sanity check, run by `npm run check` and in CI.
//
// chud has no bundler and no type checker, so this catches the mistakes that
// would otherwise only show up when the app is launched: syntax errors, a
// <script> tag pointing at a moved file, a renderer lookup for an element that
// was renamed in the HTML, a source missing part of its contract, or vendored
// code shipped without its license.

'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git']);

// Ids that renderer.js looks up but builds itself at runtime, so they are
// (correctly) absent from index.html.
const DYNAMIC_IDS = new Set(['toggle-settled']);

// Files in sources/ that are shared plumbing, not sources.
const SOURCE_HELPERS = new Set(['base.js', 'index.js']);
const SOURCE_FIELDS = { id: 'string', name: 'string', start: 'function', stop: 'function', threads: 'function', status: 'function' };

const failures = [];
const fail = (msg) => failures.push(msg);
const rel = (p) => path.relative(ROOT, p) || '.';

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(path.join(dir, entry.name), out);
    } else if (entry.isFile()) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

function read(p) {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch (err) {
    fail(`${rel(p)}: cannot read (${err.code || err.message})`);
    return null;
  }
}

// 1. Every .js file parses.
function checkSyntax(files) {
  const js = files.filter((f) => f.endsWith('.js'));
  for (const file of js) {
    const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    if (r.status !== 0) {
      const detail = (r.stderr || r.stdout || '').trim().split('\n').slice(0, 6).join('\n    ');
      fail(`${rel(file)}: syntax error\n    ${detail}`);
    }
  }
  return js.length;
}

// 2. package.json is valid JSON with the fields the app and the build rely on.
function checkPackageJson() {
  const text = read(path.join(ROOT, 'package.json'));
  if (text == null) return;
  let pkg;
  try {
    pkg = JSON.parse(text);
  } catch (err) {
    fail(`package.json: invalid JSON (${err.message})`);
    return;
  }
  for (const key of ['name', 'version', 'main']) {
    if (!pkg[key]) fail(`package.json: missing "${key}"`);
  }
  if (pkg.main && !fs.existsSync(path.join(ROOT, pkg.main))) {
    fail(`package.json: "main" points at ${pkg.main}, which does not exist`);
  }
}

// 3 + 4. index.html loads scripts that exist, and has every id renderer.js asks for.
function checkRenderer() {
  const htmlPath = path.join(ROOT, 'renderer', 'index.html');
  const html = read(htmlPath);
  if (html == null) return;

  const scriptRe = /<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi;
  for (const [, src] of html.matchAll(scriptRe)) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(src) || src.startsWith('//')) continue; // remote / data: URLs
    const target = path.resolve(path.dirname(htmlPath), src.split(/[?#]/)[0]);
    if (!fs.existsSync(target)) fail(`renderer/index.html: <script src="${src}"> not found (looked for ${rel(target)})`);
  }

  const ids = new Set();
  for (const [, id] of html.matchAll(/\bid\s*=\s*["']([^"']+)["']/gi)) ids.add(id);

  const rendererPath = path.join(ROOT, 'renderer', 'renderer.js');
  const js = read(rendererPath);
  if (js == null) return;
  const missing = new Set();
  for (const [, id] of js.matchAll(/\$\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    if (!ids.has(id) && !DYNAMIC_IDS.has(id)) missing.add(id);
  }
  for (const id of missing) {
    fail(`renderer/renderer.js: $('${id}') has no matching id="${id}" in renderer/index.html`);
  }
}

// 5. Each source module exports a factory (function or class) for an object
//    that implements the contract in sources/base.js.
function isClass(fn) {
  return /^class[\s{]/.test(Function.prototype.toString.call(fn));
}

function instantiate(fn) {
  return isClass(fn) ? new fn({}) : fn({});
}

function contractProblems(obj) {
  if (!obj || typeof obj !== 'object') return [`factory returned ${obj === null ? 'null' : typeof obj}, expected an object`];
  const problems = [];
  for (const [key, type] of Object.entries(SOURCE_FIELDS)) {
    if (typeof obj[key] !== type) problems.push(`"${key}" should be a ${type}, got ${typeof obj[key]}`);
  }
  return problems;
}

function checkSources() {
  const dir = path.join(ROOT, 'sources');
  if (!fs.existsSync(dir)) return 0;
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.js') && !SOURCE_HELPERS.has(f)).sort();
  for (const name of files) {
    const file = path.join(dir, name);
    let mod;
    try {
      mod = require(file);
    } catch (err) {
      fail(`sources/${name}: failed to load (${err.message.split('\n')[0]})`);
      continue;
    }
    // Accept `module.exports = factory` or a module exporting factories by name.
    const candidates = typeof mod === 'function'
      ? [['module.exports', mod]]
      : Object.entries(mod || {}).filter(([, v]) => typeof v === 'function');
    if (!candidates.length) {
      fail(`sources/${name}: exports no function; expected a factory returning a source object`);
      continue;
    }
    const reports = [];
    let ok = false;
    for (const [label, fn] of candidates) {
      let obj;
      try {
        obj = instantiate(fn);
      } catch (err) {
        reports.push(`${label}() threw: ${err.message.split('\n')[0]}`);
        continue;
      }
      const problems = contractProblems(obj);
      if (!problems.length) {
        ok = true;
        break;
      }
      reports.push(`${label}(): ${problems.join('; ')}`);
    }
    if (!ok) fail(`sources/${name}: no export returns a valid source\n    ${reports.join('\n    ')}`);
  }
  return files.length;
}

// 6. Vendored code ships with its license.
function checkVendor() {
  const dir = path.join(ROOT, 'renderer', 'vendor');
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir).filter((f) => f.endsWith('.js'))) {
    const license = name.replace(/\.js$/, '.LICENSE');
    if (!fs.existsSync(path.join(dir, license))) {
      fail(`renderer/vendor/${name}: missing renderer/vendor/${license}`);
    }
  }
}

const files = walk(ROOT);
const jsCount = checkSyntax(files);
checkPackageJson();
checkRenderer();
const sourceCount = checkSources();
checkVendor();

if (failures.length) {
  console.error(`check: ${failures.length} problem${failures.length === 1 ? '' : 's'}\n`);
  for (const f of failures) console.error(`  x ${f}`);
  console.error('');
  process.exit(1);
}
console.log(`check: ok (${jsCount} .js files parsed, ${sourceCount} source${sourceCount === 1 ? '' : 's'} checked)`);
// A source factory may have opened handles; don't let them keep the check alive.
process.exit(0);
