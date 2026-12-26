'use strict';

/**
 * cpp-online - self-hosted online C++ compiler
 *
 * Endpoints:
 *   GET  /api/compiler   -> compiler info + selectable options
 *   POST /api/run        -> { code, stdin, options } -> { compile, run, timings }
 *   POST /api/run-stream -> same body, responds with text/event-stream (live output)
 *   GET  /api/health     -> { ok, compiler, cached }
 *
 * Security: each request compiles/runs in a fresh temp dir with a hard
 * wall-clock timeout and capped output. Intended for personal/local use.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '127.0.0.1';

// ---- compiler discovery ----------------------------------------------------
function findCompiler() {
  const candidates = [];
  if (process.env.CXX) candidates.push(process.env.CXX);
  candidates.push('g++', 'clang++');

  const bundledRoots = [
    path.join(__dirname, 'tools', 'winlibs'),
    path.join(__dirname, '..', 'tools', 'winlibs'),
  ];
  for (const bundled of bundledRoots) {
    if (!fs.existsSync(bundled)) continue;
    const direct = path.join(bundled, 'mingw64', 'bin', 'g++.exe');
    if (fs.existsSync(direct)) candidates.push(direct);
    for (const entry of fs.readdirSync(bundled)) {
      const p = path.join(bundled, entry, 'bin', 'g++.exe');
      if (fs.existsSync(p)) candidates.push(p);
    }
  }

  for (const c of candidates) {
    try {
      execFileSync(c, ['--version'], { stdio: 'pipe', timeout: 5000 });
      return c;
    } catch (_) {
      /* try next */
    }
  }
  return null;
}

const CXX = findCompiler();

function compilerVersion() {
  if (!CXX) return null;
  try {
    const out = execFileSync(CXX, ['--version'], { encoding: 'utf8', timeout: 5000 });
    return out.split('\n')[0].trim();
  } catch (_) {
    return null;
  }
}

// ---- selectable options (whitelisted; never pass raw user flags to g++) ----
const STD_OPTIONS = ['c++11', 'c++14', 'c++17', 'c++20', 'c++23'];
const OPT_LEVELS = ['O0', 'O1', 'O2', 'O3'];
const DEFAULT_OPTIONS = { std: 'c++17', opt: 'O2', warnings: true };
const WARNING_FLAGS = ['-Wall', '-Wextra', '-Wpedantic'];

function normalizeOptions(options) {
  const src = options && typeof options === 'object' ? options : {};
  const std = STD_OPTIONS.includes(src.std) ? src.std : DEFAULT_OPTIONS.std;
  const opt = OPT_LEVELS.includes(src.opt) ? src.opt : DEFAULT_OPTIONS.opt;
  const warnings = typeof src.warnings === 'boolean' ? src.warnings : DEFAULT_OPTIONS.warnings;
  return { std, opt, warnings };
}

function buildArgs(options, outFile, srcFile) {
  const o = normalizeOptions(options);
  // pass a relative source name so g++ diagnostics read `main.cpp:3:5: ...`
  const args = ['-' + o.opt, '-std=' + o.std, '-static', '-o', outFile, path.basename(srcFile)];
  if (o.warnings) args.push(...WARNING_FLAGS);
  return args;
}

// ---- limits ----------------------------------------------------------------
const LIMITS = {
  compileTimeoutMs: 15000,
  runTimeoutMs: 3000,
  maxOutputBytes: 64 * 1024,
  maxCodeBytes: 256 * 1024,
  maxStdinBytes: 64 * 1024,
  maxConcurrent: 8,
};

// ---- compile cache (in memory) ---------------------------------------------
const CACHE_MAX = 12;
const cache = new Map(); // key -> { dir, exe, compileResult }
const inflight = new Map(); // key -> Promise (dedupe concurrent compiles of same source)
let activeJobs = 0;

function makeCacheKey(code, options) {
  const h = crypto.createHash('sha1');
  h.update(code);
  h.update('\n');
  h.update(JSON.stringify(normalizeOptions(options)));
  return h.digest('hex');
}

// ---- helpers ---------------------------------------------------------------
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('request too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function childEnv() {
  const env = Object.assign({}, process.env);
  if (CXX) {
    const dir = path.dirname(CXX);
    env.PATH = dir + path.delimiter + (env.PATH || '');
  }
  return env;
}

function truncate(s, max) {
  if (Buffer.byteLength(s) <= max) return s;
  return s.slice(0, max) + '\n... (output truncated)';
}

function isCachedWorkdir(dir) {
  for (const v of cache.values()) {
    if (v.dir === dir) return true;
  }
  return false;
}

function resolveCachedExe(key) {
  const hit = cache.get(key);
  if (hit && fs.existsSync(hit.exe) && fs.existsSync(hit.dir)) return hit;
  if (hit) cache.delete(key);
  return null;
}

function storeInCache(key, dir, exe, compileResult) {
  const existing = cache.get(key);
  if (existing && (existing.dir !== dir || existing.exe !== exe)) {
    try { fs.rmSync(existing.dir, { recursive: true, force: true }); } catch (_) {}
  }
  if (!cache.has(key) && cache.size >= CACHE_MAX) {
    const oldestKey = cache.keys().next().value;
    const old = cache.get(oldestKey);
    cache.delete(oldestKey);
    if (old && old.dir !== dir) {
      try { fs.rmSync(old.dir, { recursive: true, force: true }); } catch (_) {}
    }
  }
  cache.set(key, { dir, exe, compileResult });
}

function rmDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
}

// ---- core: compile (cached/deduped) then run -------------------------------
/**
 * @param {object} job { code, stdin, options }
 * @param {(ev: string, data: object) => void} [onEvent] optional live events:
 *        'compile-start' | 'compile-output' {text} | 'compile-done' {exitCode, ms, cached}
 *        | 'run-start' | 'run-output' {text} | 'run-done' {exitCode, ms, timedOut}
 * @returns {Promise<object>} final result payload
 */
function compileAndRun(job, onEvent) {
  const emit = (ev, data) => {
    if (typeof onEvent === 'function') {
      try { onEvent(ev, data); } catch (_) {}
    }
  };

  const code = job.code;
  const stdin = job.stdin || '';
  const options = normalizeOptions(job.options);
  const cacheKey = makeCacheKey(code, options);

  return new Promise((resolve) => {
    if (!CXX) {
      return resolve(brokenResult());
    }
    if (activeJobs >= LIMITS.maxConcurrent) {
      return resolve({
        ok: false,
        error: 'server busy, try again in a moment',
        compile: { stdout: '', stderr: '', exitCode: -1, cached: false },
        run: null,
        timings: { compileMs: 0, runMs: 0 },
      });
    }

    activeJobs++;

    const finish = (result) => {
      activeJobs--;
      resolve(result);
    };

    // ---- 1) try cache ----
    const cached = resolveCachedExe(cacheKey);
    if (cached) {
      emit('compile-start', { cached: true });
      emit('compile-done', { exitCode: 0, ms: 0, cached: true });
      return runCompiled(cached.exe, cached.compileResult.stdout, cached.compileResult.stderr, 0, true, finish, emit, stdin);
    }

    // ---- 2) dedupe: if same source is compiling right now, wait for it ----
    if (inflight.has(cacheKey)) {
      emit('compile-start', { cached: true });
      inflight.get(cacheKey).then((entry) => {
        if (entry && entry.exe && fs.existsSync(entry.exe)) {
          emit('compile-done', { exitCode: 0, ms: 0, cached: true });
          runCompiled(entry.exe, entry.compileResult.stdout, entry.compileResult.stderr, 0, true, finish, emit, stdin);
        } else {
          // the first compile failed or was evicted; recompile ourselves
          // (undo our reservation; the recursive call reserves its own)
          activeJobs--;
          compileAndRun(job, onEvent).then(resolve, () =>
            resolve({ ok: false, error: 'internal error', compile: { stdout: '', stderr: '', exitCode: -1, cached: false }, run: null, timings: null })
          );
        }
      });
      return;
    }

    // ---- 3) compile fresh ----
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpp-online-'));
    const srcFile = path.join(workdir, 'main.cpp');
    const exeFile = path.join(workdir, process.platform === 'win32' ? 'main.exe' : 'main');
    fs.writeFileSync(srcFile, code, 'utf8');

    const cleanup = () => {
      if (isCachedWorkdir(workdir)) return;
      rmDir(workdir);
    };

    const compileStart = Date.now();
    let stderr = '';
    let stdout = '';
    let timedOut = false;

    emit('compile-start', { cached: false });

    const compiler = spawn(CXX, buildArgs(options, exeFile, srcFile), {
      cwd: workdir,
      windowsHide: true,
      env: childEnv(),
    });

    compiler.stdout.on('data', (d) => {
      const t = d.toString();
      if (Buffer.byteLength(stdout) < LIMITS.maxOutputBytes) {
        stdout += t;
        emit('compile-output', { text: t, stream: 'stdout' });
      }
    });
    compiler.stderr.on('data', (d) => {
      const t = d.toString();
      if (Buffer.byteLength(stderr) < LIMITS.maxOutputBytes) {
        stderr += t;
        emit('compile-output', { text: t, stream: 'stderr' });
      }
    });

    const compileTimer = setTimeout(() => {
      timedOut = true;
      try { compiler.kill(); } catch (_) {}
    }, LIMITS.compileTimeoutMs);

    compiler.on('error', (err) => {
      clearTimeout(compileTimer);
      inflight.delete(cacheKey);
      cleanup();
      emit('compile-done', { exitCode: -1, ms: Date.now() - compileStart, cached: false });
      finish({
        ok: false,
        error: 'failed to start compiler: ' + err.message,
        compile: { stdout: '', stderr: '', exitCode: -1, cached: false },
        run: null,
        timings: { compileMs: Date.now() - compileStart, runMs: 0 },
      });
    });

    compiler.on('close', (exitCode) => {
      clearTimeout(compileTimer);
      const compileMs = Date.now() - compileStart;
      inflight.delete(cacheKey);

      if (timedOut) {
        cleanup();
        emit('compile-done', { exitCode: -1, ms: compileMs, cached: false });
        return finish({
          ok: false,
          error: 'compilation timed out',
          compile: { stdout: truncate(stdout, LIMITS.maxOutputBytes), stderr: truncate(stderr, LIMITS.maxOutputBytes), exitCode: -1, cached: false },
          run: null,
          timings: { compileMs, runMs: 0 },
        });
      }

      if (exitCode !== 0) {
        cleanup();
        emit('compile-done', { exitCode, ms: compileMs, cached: false });
        return finish({
          ok: false,
          error: 'compilation failed',
          compile: { stdout: truncate(stdout, LIMITS.maxOutputBytes), stderr: truncate(stderr, LIMITS.maxOutputBytes), exitCode, cached: false },
          run: null,
          timings: { compileMs, runMs: 0 },
        });
      }

      storeInCache(cacheKey, workdir, exeFile, { stdout, stderr });
      emit('compile-done', { exitCode: 0, ms: compileMs, cached: false });
      runCompiled(exeFile, stdout, stderr, compileMs, false, finish, emit, stdin);
    });

    // register the compile attempt so identical concurrent requests can piggyback
    inflight.set(cacheKey, new Promise((resolveAttempt) => {
      compiler.on('close', () => {
        const hit = cache.get(cacheKey);
        resolveAttempt(hit || null);
      });
      compiler.on('error', () => resolveAttempt(null));
    }));
  });
}

function runCompiled(exePath, compileOut, compileErr, compileMs, compileCached, finish, emit, stdin) {
  const runStart = Date.now();
  const workdir = path.dirname(exePath);
  let runStdout = '';
  let runStderr = '';
  let runTimedOut = false;

  emit('run-start', {});

  const runner = spawn(exePath, [], {
    cwd: workdir,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: childEnv(),
  });

  try {
    if (stdin) runner.stdin.write(stdin);
    runner.stdin.end();
  } catch (_) {}

  runner.stdout.on('data', (d) => {
    const t = d.toString();
    if (Buffer.byteLength(runStdout) < LIMITS.maxOutputBytes) {
      runStdout += t;
      emit('run-output', { text: t, stream: 'stdout' });
    }
  });
  runner.stderr.on('data', (d) => {
    const t = d.toString();
    if (Buffer.byteLength(runStderr) < LIMITS.maxOutputBytes) {
      runStderr += t;
      emit('run-output', { text: t, stream: 'stderr' });
    }
  });

  const runTimer = setTimeout(() => {
    runTimedOut = true;
    try { runner.kill(); } catch (_) {}
  }, LIMITS.runTimeoutMs);

  runner.on('error', (err) => {
    clearTimeout(runTimer);
    emit('run-done', { exitCode: -1, ms: Date.now() - runStart, timedOut: false });
    finish({
      ok: false,
      error: 'failed to run program: ' + err.message,
      compile: { stdout: truncate(compileOut, LIMITS.maxOutputBytes), stderr: truncate(compileErr, LIMITS.maxOutputBytes), exitCode: 0, cached: compileCached },
      run: null,
      timings: { compileMs, runMs: Date.now() - runStart },
    });
  });

  runner.on('close', (runExitCode) => {
    clearTimeout(runTimer);
    const runMs = Date.now() - runStart;
    emit('run-done', { exitCode: runExitCode, ms: runMs, timedOut: runTimedOut });
    finish({
      ok: true,
      error: null,
      compile: { stdout: truncate(compileOut, LIMITS.maxOutputBytes), stderr: truncate(compileErr, LIMITS.maxOutputBytes), exitCode: 0, cached: compileCached },
      run: {
        stdout: truncate(runStdout, LIMITS.maxOutputBytes),
        stderr: truncate(runStderr, LIMITS.maxOutputBytes),
        exitCode: runExitCode,
        timedOut: runTimedOut,
      },
      timings: { compileMs, runMs },
    });
  });
}

// ---- static files ----------------------------------------------------------
function brokenResult() {
  return {
    ok: false,
    error: 'no C++ compiler found on server',
    compile: { stdout: '', stderr: '', exitCode: -1, cached: false },
    run: null,
    timings: null,
  };
}

const PUBLIC_DIR = path.join(__dirname, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  rel = decodeURIComponent(rel.split('?')[0]);
  const filePath = path.join(PUBLIC_DIR, rel);

  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not found');
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

// ---- server ----------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;

  if (pathname === '/api/health' && req.method === 'GET') {
    return sendJson(res, 200, {
      ok: true,
      compiler: CXX || null,
      version: compilerVersion(),
      cachedEntries: cache.size,
      activeJobs,
    });
  }

  if (pathname === '/api/compiler' && req.method === 'GET') {
    return sendJson(res, 200, {
      compiler: CXX || null,
      version: compilerVersion(),
      limits: LIMITS,
      options: {
        stds: STD_OPTIONS,
        optLevels: OPT_LEVELS,
        defaults: DEFAULT_OPTIONS,
      },
    });
  }

  if ((pathname === '/api/run' || pathname === '/api/run-stream') && req.method === 'POST') {
    try {
      const raw = await readBody(req, LIMITS.maxCodeBytes + LIMITS.maxStdinBytes + 4096);
      const body = JSON.parse(raw || '{}');
      const code = typeof body.code === 'string' ? body.code : '';
      const stdin = typeof body.stdin === 'string' ? body.stdin : '';
      const options = normalizeOptions(body.options);

      if (Buffer.byteLength(code) > LIMITS.maxCodeBytes) return sendJson(res, 413, { error: 'code too large' });
      if (Buffer.byteLength(stdin) > LIMITS.maxStdinBytes) return sendJson(res, 413, { error: 'stdin too large' });
      if (!code.trim()) return sendJson(res, 400, { error: 'code is empty' });

      const streaming = pathname === '/api/run-stream';

      if (!streaming) {
        const result = await compileAndRun({ code, stdin, options });
        return sendJson(res, 200, result);
      }

      // ---- SSE stream ----
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      const send = (ev, data) => {
        res.write('event: ' + ev + '\n');
        res.write('data: ' + JSON.stringify(data) + '\n\n');
      };

      const result = await compileAndRun(
        { code, stdin, options },
        (ev, data) => send(ev, data)
      );
      send('result', result);
      res.end();
      return;
    } catch (e) {
      if (!res.headersSent) return sendJson(res, 400, { error: e.message });
      try { res.end(); } catch (_) {}
      return;
    }
  }

  if (req.method === 'GET') {
    return serveStatic(req, res, pathname);
  }

  res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Method Not Allowed');
});

server.listen(PORT, HOST, () => {
  console.log(`cpp-online running at http://${HOST}:${PORT}`);
  console.log(`compiler: ${CXX ? CXX + '  (' + (compilerVersion() || 'unknown') + ')' : 'NOT FOUND'}`);
});
