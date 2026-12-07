#!/usr/bin/env node
/**
 * Real-DSH end-to-end check for the published dsh-map plugin.
 *
 * Tier 1 boots the web profile, proves the plugin's browser bundle is served and registered in the module
 * graph, then proves the same graph loses it when the plugin is disabled. Tier 2 (opt-in) drives the headless
 * profile twice and asserts the model actually called the `map` tool.
 *
 * Deliberately not part of `npm test` and not in package.json `files`: it needs a machine-local DSH install and
 * a home that already links this repository.
 *
 * Usage:
 *   node tools/e2e-dsh.mjs --home D:\opencode\MAP\.dsh-dev --out %TEMP%\p25\e2e\<stamp> --keep-logs
 *   node tools/e2e-dsh.mjs --home ... --out ... --negative
 *   node tools/e2e-dsh.mjs --home ... --out ... --with-model --keep-logs --timeout 300
 */
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Locate the globally installed DSH entrypoint without baking a developer's
 * profile path into the repository. `where`/`which` finds the npm shim; the
 * package lives under the same prefix. `DSH_BIN` remains the escape hatch.
 */
function resolveDshBin() {
  if (process.env.DSH_BIN !== undefined && process.env.DSH_BIN.length > 0) {
    return process.env.DSH_BIN;
  }
  const finder = process.platform === 'win32' ? 'where' : 'which';
  const found = spawnSync(finder, ['dsh'], { encoding: 'utf8' });
  const first = (found.stdout ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (first !== undefined) {
    const candidate = join(dirname(first), 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    'dsh not found; install it globally or set DSH_BIN to <prefix>/node_modules/@deepseek-ai/dsh/lib/bin.js',
  );
}

const DSH_BIN = resolveDshBin();
const TOKEN_LINE = /^dsh web: (http:\/\/127\.0\.0\.1:(\d+)\/\?token=([A-Za-z0-9_-]+))\s*$/;
// The npm package name and the DSH plugin id are deliberately different: npm
// rejects `dsh-map` as too similar to the published `is-map`, so the package
// ships as `mapforge` while the loader still registers plugin id `dsh-map`.
const PACKAGE_NAME = 'mapforge';
const PLUGIN_ID = 'dsh-map';
const ENTRY_URL = new RegExp(
  `^plugins/\\?\\?${PACKAGE_NAME}/client\\.js&rev=[0-9a-f]{12}$`,
);

// ------------------------------------------------------------------------------------------------ args

function parseArgs(argv) {
  const out = {
    home: join(REPO, '.dsh-dev'),
    out: undefined,
    withModel: false,
    keepLogs: false,
    timeout: 120,
    negative: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--home') out.home = argv[++i];
    else if (arg === '--out') out.out = argv[++i];
    else if (arg === '--with-model') out.withModel = true;
    else if (arg === '--keep-logs') out.keepLogs = true;
    else if (arg === '--negative') out.negative = true;
    else if (arg === '--timeout') out.timeout = Number(argv[++i]);
    else if (arg === '--help' || arg === '-h') {
      console.log('usage: node tools/e2e-dsh.mjs [--home DIR] [--out DIR] [--with-model] [--keep-logs] [--timeout SEC] [--negative]');
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (!Number.isFinite(out.timeout) || out.timeout <= 0) throw new Error('--timeout must be a positive number');
  if (out.out === undefined) {
    const temp = process.env.TEMP ?? process.env.TMPDIR ?? REPO;
    const stamp = new Date().toISOString().replace(/[-:T.]/g, '').slice(0, 14);
    out.out = join(temp, 'p25', 'e2e', stamp);
  }
  if (!isAbsolute(out.home)) out.home = resolve(REPO, out.home);
  if (!isAbsolute(out.out)) out.out = resolve(REPO, out.out);
  return out;
}

const args = parseArgs(process.argv.slice(2));
const OUT = resolve(args.out);
mkdirSync(OUT, { recursive: true });

// --------------------------------------------------------------------------------------------- redaction

let token = '';
let tokenPresent = false;
let tokenLength = 0;

/** Remove the live token before anything reaches disk. */
function redact(text) {
  let out = String(text);
  if (token.length > 0) out = out.split(token).join('<REDACTED>');
  return out.replace(/([?&]token=)[^&\s"]+/g, '$1<REDACTED>');
}

const commandLog = [];
function recordCommand(label, argv) {
  commandLog.push(`${label}: ${argv.map((part) => redact(part)).join(' ')}`);
}

function writeEvidence(relative, content) {
  const target = join(OUT, relative);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, redact(typeof content === 'string' ? content : JSON.stringify(content, null, 2)), 'utf8');
  return target;
}

// --------------------------------------------------------------------------------------------- process

const spawned = [];

/**
 * Spawn a child and remember it, so the final cleanup can kill exactly the processes this script started.
 * Nothing here ever matches by image name: another node process on the machine is not ours to kill.
 */
function spawnTracked(command, argv, options) {
  const child = spawn(command, argv, { windowsHide: true, ...options });
  spawned.push(child);
  return child;
}

function killTree(child) {
  if (child === undefined || child.exitCode !== null || child.pid === undefined) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  } else {
    try {
      child.kill('SIGTERM');
    } catch {
      /* already gone */
    }
  }
}

function waitExit(child, ms) {
  if (child.exitCode !== null) return Promise.resolve(child.exitCode);
  return new Promise((resolveExit) => {
    const timer = setTimeout(() => resolveExit(null), ms);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolveExit(code);
    });
  });
}

// ----------------------------------------------------------------------------------------------- helpers

function section(id, status, detail) {
  return { id, status, ...(detail === undefined ? {} : { detail }) };
}

function summarize(list) {
  return {
    pass: list.filter((item) => item.status === 'PASS').length,
    fail: list.filter((item) => item.status === 'FAIL').length,
    checks: list,
  };
}

async function fetchWithTimeout(url, options, ms) {
  return fetch(url, { ...options, signal: AbortSignal.timeout(ms) });
}

function parseBoot(html) {
  const marker = 'globalThis["__DSH_BOOT__"] = ';
  const start = html.indexOf(marker);
  if (start < 0) throw new Error('__DSH_BOOT__ marker absent');
  const end = html.indexOf('</script>', start);
  if (end < 0) throw new Error('__DSH_BOOT__ closing tag absent');
  const json = html.slice(start + marker.length, end).trim().replace(/;$/, '');
  return JSON.parse(json);
}

/**
 * Boot the web profile and resolve the launch URL.
 *
 * The URL is parsed in memory and only ever written redacted. A timeout means no guessing: the caller gets
 * E2E-STOP-01 rather than a made-up port.
 */
async function bootWeb({ home, patch, label, timeoutSec, stdoutPath, stderrPath }) {
  const argv = [DSH_BIN, '--profile', 'web'];
  if (patch !== undefined) argv.push('--patch', patch);
  argv.push('--port', '0', '--no-open', '--host', '127.0.0.1');
  recordCommand(`boot ${label}`, [process.execPath, ...argv]);

  const child = spawnTracked(process.execPath, argv, {
    cwd: REPO,
    env: { ...process.env, DSH_HOME: home },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  let pending = '';
  let launch;
  let urlCount = 0;
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });

  const found = await new Promise((resolveFound) => {
    const timer = setTimeout(() => resolveFound(false), timeoutSec * 1000);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      pending += chunk.toString('utf8');
      let newline;
      while ((newline = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, newline).replace(/\r$/, '');
        pending = pending.slice(newline + 1);
        const match = TOKEN_LINE.exec(line);
        if (match !== null) {
          urlCount += 1;
          if (launch === undefined) launch = { url: match[1], port: Number(match[2]), token: match[3] };
        }
      }
      if (launch !== undefined) {
        clearTimeout(timer);
        resolveFound(true);
      }
    });
    child.once('exit', () => {
      clearTimeout(timer);
      resolveFound(false);
    });
  });

  writeEvidence(stdoutPath ?? `${label}.stdout.log`, stdout);
  writeEvidence(stderrPath ?? `${label}.stderr.log`, stderr);

  if (!found || launch === undefined) {
    killTree(child);
    return { ok: false, code: 'E2E-STOP-01', child, stdout, stderr, reason: 'launch URL not printed' };
  }

  token = launch.token;
  tokenPresent = true;
  tokenLength = launch.token.length;

  // Two seconds of stability: a crash-loop would also print a URL, but not survive this.
  await new Promise((resolveWait) => setTimeout(resolveWait, 2000));
  const alive = child.exitCode === null;
  const origin = `http://127.0.0.1:${launch.port}`;
  return {
    ok: true,
    child,
    origin,
    port: launch.port,
    url: launch.url,
    alive,
    urlCount,
    stdout,
    stderr,
  };
}

/**
 * Exchange the launch token for the browser cookie, then fetch the real index.
 *
 * `GET /?token=…` answers 303 with `Set-Cookie`; the page itself needs that cookie. Node's fetch has no cookie
 * jar, so the cookie is carried by hand — this is the same two-step flow a browser performs.
 */
async function fetchHome(session, indexPath) {
  const first = await fetchWithTimeout(session.url, { redirect: 'manual' }, 30_000);
  const cookies = typeof first.headers.getSetCookie === 'function' ? first.headers.getSetCookie() : [];
  const cookie = (cookies[0] ?? '').split(';')[0];
  const home = await fetchWithTimeout(
    session.origin + '/',
    cookie.length > 0 ? { headers: { cookie } } : {},
    30_000,
  );
  const html = await home.text();
  writeEvidence(indexPath, html);
  let boot;
  try {
    boot = parseBoot(html);
  } catch {
    boot = undefined;
  }
  const bare = await fetchWithTimeout(session.origin + '/', {}, 30_000);
  return {
    tokenStatus: first.status,
    hadCookie: cookie.length > 0,
    status: home.status,
    contentType: home.headers.get('content-type') ?? '',
    bytes: Buffer.byteLength(html),
    html,
    boot,
    bareStatus: bare.status,
  };
}

/** Stop a booted server and prove the listener is gone. */
async function shutdown(session, label) {
  const child = session.child;
  const pid = child.pid;
  killTree(child);
  const code = await waitExit(child, 15_000);

  let portClosed = false;
  let lastStatus;
  try {
    const response = await fetchWithTimeout(session.origin + '/', {}, 3000);
    lastStatus = response.status;
  } catch {
    portClosed = true;
  }
  const detail = `pid=${String(pid)} exit=${String(code)} port_closed=${String(portClosed)}` +
    (portClosed ? '' : ` still_answering=${String(lastStatus)}`);
  return { status: code !== null && portClosed ? 'PASS' : 'FAIL', detail, code, portClosed };
}

// ------------------------------------------------------------------------------------------ Tier 1

function tier1Checks(state) {
  const checks = [];

  // C1: artefacts + module exports (collected before boot).
  checks.push(section('C1', state.c1 ? 'PASS' : 'FAIL', state.c1Detail));

  // C2: the composed config carries the plugin id and the package name, which differ by design.
  checks.push(section('C2', state.c2 ? 'PASS' : 'FAIL', state.c2Detail));

  const home = state.home;

  // C3: token URL + authenticated index + bare origin 401 + assets entry.
  const c3 =
    state.tokenStatus === 303 &&
    state.hadCookie === true &&
    state.homeStatus === 200 &&
    state.homeType.startsWith('text/html') &&
    state.homeBytes > 30_000 &&
    state.bareStatus === 401 &&
    /\.\/assets\/index-[^"]+\.js/.test(state.homeHtml);
  checks.push(
    section(
      'C3',
      c3 ? 'PASS' : 'FAIL',
      `token=${String(state.tokenStatus)} cookie=${String(state.hadCookie)} home=${String(state.homeStatus)} ` +
        `type=${state.homeType} bytes=${String(state.homeBytes)} bare=${String(state.bareStatus)} ` +
        `assets=${String(/\.\/assets\/index-[^"]+\.js/.test(state.homeHtml))}`,
    ),
  );

  // C4: graph entry with a 12-hex rev, also listed by the application batch. Entries are keyed by the
  // npm package name; the plugin id inside the bundle is asserted separately in C5.
  const entry = state.boot?.entries?.find((item) => item.id === PACKAGE_NAME);
  const entryUrl = entry?.url ?? '';
  // Two batches share phase "application": the core app and the plugin batch. The plugin may be in either, so
  // ask whether *any* application batch lists it rather than only looking at the first.
  const inApplication = (state.boot?.batches ?? []).some(
    (batch) => batch.phase === 'application' && (batch.entries ?? []).includes(PACKAGE_NAME),
  );
  const c4 = entry !== undefined && ENTRY_URL.test(entryUrl) && inApplication;
  checks.push(
    section(
      'C4',
      c4 ? 'PASS' : 'FAIL',
      `entry=${String(entry !== undefined)} url=${entryUrl || '(none)'} application=${String(inApplication)}`,
    ),
  );

  // C5: the bundle really is served, and carries the registration markers.
  const bundle = state.bundle ?? {};
  const markers = bundle.markers ?? {};
  const c5 =
    bundle.status === 200 &&
    String(bundle.type ?? '').startsWith('text/javascript') &&
    (bundle.bytes ?? 0) > 50_000 &&
    markers.loader === true &&
    markers.id === true &&
    markers.settings === true &&
    markers.icon === true &&
    markers.react === true &&
    bundle.revMatches === true;
  checks.push(
    section(
      'C5',
      c5 ? 'PASS' : 'FAIL',
      `status=${String(bundle.status)} type=${String(bundle.type)} bytes=${String(bundle.bytes)} ` +
        `rev=${String(bundle.revMatches)} markers=${JSON.stringify(markers)}`,
    ),
  );

  // C6: negative sample.
  const neg = state.negative ?? {};
  const c6 =
    neg.homeStatus === 200 &&
    neg.entryMissing === true &&
    neg.scriptMissing === true &&
    neg.batchMissing === true &&
    neg.basePresent === true &&
    neg.loaderPresent === true;
  checks.push(
    section(
      'C6',
      c6 ? 'PASS' : 'FAIL',
      `home=${String(neg.homeStatus)} entry_missing=${String(neg.entryMissing)} ` +
        `script_missing=${String(neg.scriptMissing)} batch_missing=${String(neg.batchMissing)} ` +
        `base_present=${String(neg.basePresent)} loader=${String(neg.loaderPresent)}`,
    ),
  );

  // C7: process shutdown.
  const down = state.shutdown ?? {};
  checks.push(section('C7', down.status === 'PASS' ? 'PASS' : 'FAIL', down.detail));

  return checks;
}

async function runTier1() {
  const state = { home: args.home };

  // C1: build + artefacts + module exports.
  recordCommand('build', ['npm', 'run', 'build']);
  const build = spawnSync(
    process.platform === 'win32' ? (process.env.ComSpec ?? 'cmd.exe') : 'npm',
    process.platform === 'win32' ? ['/d', '/s', '/c', 'npm run build'] : ['run', 'build'],
    {
      cwd: REPO,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 300_000,
    },
  );
  writeEvidence('build.log', `${build.stdout ?? ''}${build.stderr ?? ''}`);
  const sizes = {};
  for (const name of ['index.js', 'plugin.js', 'client.js', 'mapforge.js']) {
    const path = join(REPO, 'lib', name);
    sizes[name] = existsSync(path) ? readFileSync(path).length : -1;
  }
  const clientText = existsSync(join(REPO, 'lib', 'client.js'))
    ? readFileSync(join(REPO, 'lib', 'client.js'), 'utf8')
    : '';
  const probe = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', "const m=await import('file:///D:/opencode/MAP/lib/plugin.js'); console.log(m.name, typeof m.apply, m.inject.join(','))"],
    { encoding: 'utf8', windowsHide: true, timeout: 60_000 },
  );
  const exportsLine = (probe.stdout ?? '').trim();
  state.c1 =
    build.status === 0 &&
    sizes['index.js'] > 500_000 &&
    sizes['plugin.js'] > 500_000 &&
    sizes['client.js'] > 50_000 &&
    sizes['mapforge.js'] > 500_000 &&
    clientText.startsWith('window.__ModuleLoader__.load({') &&
    exportsLine === 'dsh-map function tools,systemPrompt';
  state.c1Detail =
    `build=${String(build.status)} bytes=${JSON.stringify(sizes)} ` +
    `clientFirstLine=${JSON.stringify(clientText.split('\n')[0] ?? '')} exports=${JSON.stringify(exportsLine)}`;
  if (!state.c1) return { checks: tier1Checks(state), state };

  // C2: composed config.
  recordCommand('dump-config', [process.execPath, DSH_BIN, '--profile', 'web', '--dump-config']);
  const dump = spawnSync(process.execPath, [DSH_BIN, '--profile', 'web', '--dump-config'], {
    cwd: REPO,
    env: { ...process.env, DSH_HOME: args.home },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 120_000,
  });
  const yaml = `${dump.stdout ?? ''}`;
  writeEvidence('dump-config.yml', yaml);
  const count = (pattern) => (yaml.match(pattern) ?? []).length;
  // `id` is the plugin identity and stays `dsh-map`; `name` and the banner are the npm package.
  const idCount = count(new RegExp(`^- id: ${PLUGIN_ID}\\s*$`, 'gm'));
  const nameCount = count(new RegExp(`^\\s+name: ${PACKAGE_NAME}\\s*$`, 'gm'));
  const defaultCount = count(/defaultMap: rpg_dungeon_2/g);
  const headerCount = count(new RegExp(`^# == ${PACKAGE_NAME}\\s*$`, 'gm'));
  state.c2 = dump.status === 0 && idCount === 1 && nameCount === 1 && defaultCount === 1 && headerCount === 1;
  state.c2Detail = `exit=${String(dump.status)} id=${idCount} name=${nameCount} defaultMap=${defaultCount} header=${headerCount}`;
  if (!state.c2) return { checks: tier1Checks(state), state };

  // C3/C4/C5: positive boot.
  const session = await bootWeb({ home: args.home, label: 'boot.positive', timeoutSec: args.timeout });
  if (!session.ok) {
    state.tokenStatus = 0;
    state.c3 = false;
    state.c3Detail = 'E2E-STOP-01: launch URL not printed';
    state.shutdown = await shutdown(session, 'boot.positive');
    return { checks: tier1Checks(state), state, stop: 'E2E-STOP-01' };
  }
  let home;
  try {
    home = await fetchHome(session, 'index.positive.html');
  } finally {
    // Saved below even if parsing failed.
  }
  state.tokenStatus = home.tokenStatus;
  state.hadCookie = home.hadCookie;
  state.homeStatus = home.status;
  state.homeType = home.contentType;
  state.homeBytes = home.bytes;
  state.homeHtml = home.html;
  state.bareStatus = home.bareStatus;
  state.boot = home.boot;
  state.port = session.port;
  state.alive = session.alive;
  state.urlCount = session.urlCount;

  // C4 needs the graph; fetch the bundle when the entry exists. The loader keys client modules by the
  // npm package name (`mapforge`), while the bundle itself registers the plugin id (`dsh-map`).
  const entry = home.boot?.entries?.find((item) => item.id === PACKAGE_NAME);
  if (entry !== undefined) {
    const bundleUrl = new URL(entry.url, session.origin + '/');
    recordCommand('bundle', ['GET', bundleUrl.pathname]);
    const response = await fetchWithTimeout(bundleUrl, {}, 30_000);
    const text = await response.text();
    writeEvidence('bundle.headers.txt', [...response.headers.entries()].map(([k, v]) => `${k}: ${v}`).join('\n'));
    writeEvidence('bundle.client.js', text);
    const revOfEntry = /rev=([0-9a-f]{12})$/.exec(entry.url)?.[1];
    const revOfBundle = /rev=([0-9a-f]{12})/.exec(text)?.[1];
    state.bundle = {
      status: response.status,
      type: response.headers.get('content-type') ?? '',
      bytes: Buffer.byteLength(text),
      markers: {
        loader: text.includes('window.__ModuleLoader__.load({'),
        id: text.includes(`id: "${PLUGIN_ID}"`),
        settings: text.includes('settings.section'),
        icon: text.includes('settings.section.icon'),
        react: text.includes('require("react")'),
      },
      revMatches: revOfEntry !== undefined && revOfBundle === revOfEntry,
    };
  }

  state.shutdown = await shutdown(session, 'boot.positive');
  return { checks: tier1Checks(state), state };
}

// --------------------------------------------------------------------------------------- Tier 1 negative

async function runNegative(home) {
  const dir = args.negative ? OUT : join(OUT, 'negative');
  mkdirSync(dir, { recursive: true });
  const overlay = join(dir, 'disable.yml');
  writeFileSync(overlay, '- id: dsh-map\n  disabled: true\n', 'ascii');

  const session = await bootWeb({
    home,
    patch: overlay,
    label: 'boot.negative',
    timeoutSec: args.timeout,
    stdoutPath: join('negative', 'boot.stdout.log'),
    stderrPath: join('negative', 'boot.stderr.log'),
  });
  if (!session.ok) {
    return { ok: false, code: 'E2E-STOP-01', detail: 'negative launch URL not printed' };
  }
  let homeResult;
  try {
    homeResult = await fetchHome(session, join('negative', 'index.html'));
  } finally {
    /* fall through to shutdown */
  }
  const boot = homeResult.boot;
  const ids = (boot?.entries ?? []).map((item) => item.id);
  const batchIds = (boot?.batches ?? []).flatMap((batch) => batch.entries ?? []);
  const graph = {
    entries: ids.length,
    hasDshMapEntry: ids.includes(PACKAGE_NAME),
    hasDshMapScript: homeResult.html.includes(`plugins/??${PACKAGE_NAME}/`),
    batchesInclude: batchIds.includes(PACKAGE_NAME),
    basePresent: ids.includes('@deepseek-ai/dsh-client-ui-settings'),
    loaderPresent: homeResult.html.includes('__ModuleLoader__'),
  };
  writeEvidence(join('negative', 'graph.json'), graph);
  writeEvidence(join('negative', 'boot.stdout.log'), session.stdout);
  const shutdownResult = await shutdown(session, 'boot.negative');
  const ok =
    homeResult.status === 200 &&
    graph.hasDshMapEntry === false &&
    graph.hasDshMapScript === false &&
    graph.batchesInclude === false &&
    graph.basePresent === true &&
    graph.loaderPresent === true &&
    shutdownResult.status === 'PASS';
  return {
    ok,
    homeStatus: homeResult.status,
    entryMissing: graph.hasDshMapEntry === false,
    scriptMissing: graph.hasDshMapScript === false,
    batchMissing: graph.batchesInclude === false,
    basePresent: graph.basePresent,
    loaderPresent: graph.loaderPresent,
    graph,
    shutdown: shutdownResult,
  };
}

// --------------------------------------------------------------------------------------------- Tier 2

function tier2Home() {
  const home = join(OUT, 'home-headless');
  const profile = join(home, 'profiles', 'headless');
  mkdirSync(join(profile, 'node_modules'), { recursive: true });
  const pkg = {
    name: 'dsh-profile-headless',
    private: true,
    dependencies: { [PACKAGE_NAME]: 'link:D:/opencode/MAP' },
    dsh: {
      profile: {
        bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless', PACKAGE_NAME],
      },
    },
  };
  writeFileSync(join(profile, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
  writeFileSync(join(profile, 'cordis.yml'), '[]\n', 'utf8');
  writeFileSync(
    join(profile, 'pnpm-workspace.yaml'),
    'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n',
    'utf8',
  );
  const link = join(profile, 'node_modules', PACKAGE_NAME);
  if (!existsSync(link)) {
    try {
      symlinkSync(REPO, link, 'junction');
    } catch {
      /* an existing junction is fine; a missing one surfaces as a run failure */
    }
  }
  const maps = join(OUT, 'maps');
  mkdirSync(maps, { recursive: true });
  cpSync(join(REPO, 'maps', 'rpg_dungeon_2'), join(maps, 'rpg_dungeon_2'), { recursive: true });
  return { home, maps };
}

function parseNdjson(text) {
  const events = [];
  const bad = [];
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      bad.push(line.slice(0, 120));
    }
  }
  return { events, bad };
}

function runResultText(result) {
  if (typeof result === 'string') return result;
  if (result !== null && typeof result === 'object' && typeof result.text === 'string') return result.text;
  return JSON.stringify(result ?? '');
}

function evaluateRun(events) {
  const calls = events.filter((event) => event.type === 'tool_call' && (event.tool === 'map' || event.tool === 'nav'));
  const results = events.filter((event) => event.type === 'tool_result');
  const finals = events.filter((event) => event.type === 'final');
  const call = calls[0];
  const result = call === undefined ? undefined : results.find((item) => item.callId === call.callId);
  const text = result === undefined ? '' : runResultText(result.result);
  const input = call?.input ?? {};
  const mapOk = call?.tool === 'map' ? text.startsWith('MAP rpg_dungeon_2 ') : true;
  const navOk = call?.tool === 'nav' ? !text.startsWith('E ') : true;
  return {
    calls: calls.length,
    results: results.length,
    finals: finals.length,
    tool: call?.tool,
    hasOp: typeof input.op === 'string' && input.op.length > 0,
    mapId: input.map_id,
    completed: result?.status === 'completed',
    resultNonEmpty: text.length > 0,
    mapTextOk: mapOk,
    navTextOk: navOk,
    ok:
      calls.length > 0 &&
      typeof input.op === 'string' &&
      input.op.length > 0 &&
      result !== undefined &&
      result.status === 'completed' &&
      text.length > 0 &&
      mapOk &&
      navOk &&
      finals.length > 0,
  };
}

async function runHeadless(run, home, maps, timeoutSec, permissionMode) {
  const task =
    '先调用 map 工具，参数 op=status, map_id=rpg_dungeon_2；然后只根据工具返回的文本回答，不要凭记忆回答。';
  const argv = [DSH_BIN, '--profile', 'headless', '--json'];
  if (permissionMode !== undefined) argv.push('--permission-mode', permissionMode);
  argv.push('--approval-policy', 'never', task);
  recordCommand(`tier2 run${run}`, [process.execPath, ...argv]);
  const child = spawnTracked(process.execPath, argv, {
    cwd: REPO,
    env: { ...process.env, DSH_HOME: home, DSH_MAP_ROOT: maps },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });
  const finished = await Promise.race([
    new Promise((resolveExit) => child.once('exit', (code) => resolveExit({ code }))),
    new Promise((resolveTimeout) => setTimeout(() => resolveTimeout({ code: null, timeout: true }), timeoutSec * 1000)),
  ]);
  if (finished.timeout === true) killTree(child);
  const code = finished.timeout === true ? await waitExit(child, 10_000) : finished.code;

  writeEvidence(join('tier2', `run${run}.ndjson`), stdout);
  writeEvidence(join('tier2', `run${run}.stderr.log`), stderr);
  const { events, bad } = parseNdjson(stdout);
  const evaluation = evaluateRun(events);
  return { run, code, timeout: finished.timeout === true, badLines: bad.length, events: events.length, ...evaluation };
}

async function runTier2() {
  // Provider check: the deepseek key is the only one we are allowed to rely on.
  const key = process.env.DEEPSEEK_API_KEY ?? '';
  if (key.length === 0) {
    return { status: 'UNVERIFIED', reason: 'E2E-STOP-02: DEEPSEEK_API_KEY absent' };
  }
  const { home, maps } = tier2Home();

  // 修正 1: only use --permission-mode read-only when dump-config actually declares that preset.
  const dump = spawnSync(process.execPath, [DSH_BIN, '--profile', 'headless', '--dump-config'], {
    cwd: REPO,
    env: { ...process.env, DSH_HOME: home },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 120_000,
  });
  const dumpText = `${dump.stdout ?? ''}`;
  writeEvidence(join('tier2', 'headless-dump-config.yml'), dumpText);
  const presetConfirmed = /^\s+read-only:/m.test(dumpText);
  if (!presetConfirmed) {
    // Record the deviation and drop the flag: an unknown preset would abort every run.
    // (The flag is added in runHeadless only after this point, so the deviation is expressed in the report.)
  }

  const permissionMode = presetConfirmed ? 'read-only' : undefined;
  const first = await runHeadless(1, home, maps, args.timeout, permissionMode);
  const second = await runHeadless(2, home, maps, args.timeout, permissionMode);
  const runs = [first, second];
  writeEvidence(join('tier2', 'runs.json'), runs);
  if (!args.keepLogs) rmSync(home, { recursive: true, force: true });

  const passCount = runs.filter((item) => item.ok).length;
  const status = passCount === 2 ? 'PASS' : passCount === 1 ? 'PARTIAL' : 'FAIL';
  return {
    status,
    passCount,
    presetConfirmed,
    permissionMode: permissionMode ?? 'not set (preset not confirmed)',
    provider: 'deepseek-official',
    runs,
  };
}

// ----------------------------------------------------------------------------------------------- driver

async function main() {
  const startedAt = new Date().toISOString();
  const envFacts = {
    node: process.version,
    platform: `${process.platform}/${process.arch}`,
    dsh_bin: DSH_BIN,
    dsh_bin_present: existsSync(DSH_BIN),
    tier1_home: args.home,
    out: OUT,
    deepseek_key_present: (process.env.DEEPSEEK_API_KEY ?? '').length > 0,
    deepseek_key_length: (process.env.DEEPSEEK_API_KEY ?? '').length,
    commandcode_key_present: (process.env.COMMANDCODE_API_KEY ?? '').length > 0,
    credentials_present: existsSync(join(args.home, '.credentials.yaml')),
    credentials_bytes: existsSync(join(args.home, '.credentials.yaml'))
      ? readFileSync(join(args.home, '.credentials.yaml')).length
      : 0,
  };
  writeEvidence('env.json', envFacts);

  let result;
  if (args.negative) {
    const negative = await runNegative(args.home);
    result = {
      mode: 'negative',
      started_at: startedAt,
      finished_at: new Date().toISOString(),
      negative,
      token_present: tokenPresent,
      token_length: tokenLength,
    };
    writeEvidence('negative/result.json', result);
    writeEvidence('commands.txt', commandLines());
    return negative.ok ? 0 : 3;
  }

  const tier1 = await runTier1();
  const checks = tier1.checks;
  const tier1Pass = checks.every((item) => item.status === 'PASS');

  // The positive run already shut its server down. The negative sample runs regardless, so a positive failure
  // still gets its counter-evidence saved (E2E-STOP-05 exists precisely to prevent skipping it).
  const negative = await runNegative(args.home);
  const negCheck = checks.find((item) => item.id === 'C6');
  if (negCheck !== undefined) {
    negCheck.status = negative.ok ? 'PASS' : 'FAIL';
    negCheck.detail =
      `home=${String(negative.homeStatus)} entry_missing=${String(negative.entryMissing)} ` +
      `script_missing=${String(negative.scriptMissing)} batch_missing=${String(negative.batchMissing)} ` +
      `base_present=${String(negative.basePresent)} loader=${String(negative.loaderPresent)}`;
  }

  const allTier1 = checks.every((item) => item.status === 'PASS');
  let tier2;
  if (args.withModel) {
    tier2 = allTier1 ? await runTier2() : { status: 'SKIPPED', reason: 'Tier 1 not green' };
  }

  const summary = summarize(checks);
  result = {
    mode: args.withModel ? 'tier1+tier2' : 'tier1',
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    tier1: {
      status: allTier1 ? 'PASS' : 'FAIL',
      pass: summary.pass,
      fail: summary.fail,
      checks,
      boot: {
        port: tier1.state.port,
        stable: tier1.state.alive,
        url_count: tier1.state.urlCount,
        entries: tier1.state.boot?.entries?.length ?? null,
      },
      negative,
      shutdown: tier1.state.shutdown,
    },
    tier2: tier2 ?? null,
    token_present: tokenPresent,
    token_length: tokenLength,
  };
  writeEvidence('result.json', result);
  writeEvidence('commands.txt', commandLines());

  if (!allTier1) return 3;
  if (tier2 === undefined) return 0;
  if (tier2.status === 'UNVERIFIED') return 4;
  if (tier2.status === 'PASS') return 0;
  return 5;
}

function commandLines() {
  return `${commandLog.join('\n')}\n`;
}

let exitCode = 6;
try {
  exitCode = await main();
} catch (error) {
  writeEvidence('result.json', {
    status: 'ERROR',
    message: error instanceof Error ? error.message : String(error),
    token_present: tokenPresent,
    token_length: tokenLength,
  });
  exitCode = 6;
} finally {
  for (const child of spawned) killTree(child);
}
process.exit(exitCode);
