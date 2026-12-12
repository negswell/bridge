'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const http = require('node:http');
const zlib = require('node:zlib');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SERVER_PATH = path.join(__dirname, 'server.js');

function startHttpTestServer(rootDir, { extraArgs = [], env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const port = 34000 + Math.floor(Math.random() * 15000);
    const token = 'perf-test-token-1234';
    const proc = spawn(process.execPath, [
      SERVER_PATH,
      rootDir,
      '--http',
      String(port),
      '--token',
      token,
      '--approval-mode',
      'turbo',
      ...extraArgs
    ], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...env }
    });

    let stderr = '';
    const timer = setTimeout(() => {
      proc.kill();
      reject(new Error(`Server did not start in time. stderr:\n${stderr}`));
    }, 8000);

    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
      if (stderr.includes(`listening on`)) {
        clearTimeout(timer);
        resolve({ proc, port, token });
      }
    });

    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function httpPost({ port, token, path: reqPath = '/mcp', headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const raw = JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: reqPath,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`,
        'Content-Length': Buffer.byteLength(raw),
        ...headers
      }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const rawBuf = Buffer.concat(chunks);
        const decoded = res.headers['content-encoding'] === 'gzip'
          ? zlib.gunzipSync(rawBuf).toString('utf8')
          : rawBuf.toString('utf8');
        resolve({
          statusCode: res.statusCode,
          headers: res.headers,
          rawBytes: rawBuf.length,
          body: decoded
        });
      });
    });
    req.on('error', reject);
    req.write(raw);
    req.end();
  });
}

test('tools/list omits legacy aliases by default, keeps aliases callable, and --all-tools restores them', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-perf-tools-'));
  fs.writeFileSync(path.join(tmpDir, 'hello.txt'), 'hello world\n');

  const lean = await startHttpTestServer(tmpDir);
  try {
    const listRes = await httpPost({
      port: lean.port,
      token: lean.token,
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }
    });
    assert.equal(listRes.statusCode, 200);
    const names = JSON.parse(listRes.body).result.tools.map((t) => t.name);
    assert.ok(names.includes('read_file'));
    assert.ok(names.includes('execute_command'));
    assert.ok(!names.includes('bash'));
    assert.ok(!names.includes('read'));
    assert.ok(!names.includes('str_replace_editor'));

    // Legacy alias still executes cleanly for backwards compatibility.
    const aliasRes = await httpPost({
      port: lean.port,
      token: lean.token,
      body: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'read', arguments: { file_path: 'hello.txt' } } }
    });
    const parsedAlias = JSON.parse(aliasRes.body);
    assert.equal(parsedAlias.result.isError, false);
    assert.ok(parsedAlias.result.content[0].text.includes('hello world'));
  } finally {
    lean.proc.kill();
  }

  const full = await startHttpTestServer(tmpDir, { extraArgs: ['--all-tools'] });
  try {
    const listRes = await httpPost({
      port: full.port,
      token: full.token,
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }
    });
    const names = JSON.parse(listRes.body).result.tools.map((t) => t.name);
    assert.ok(names.includes('bash'));
    assert.ok(names.includes('read'));
    assert.ok(names.includes('str_replace_editor'));
  } finally {
    full.proc.kill();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('HTTP responses use gzip when accepted and delay SSE upgrade for fast tool calls', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-perf-http-'));
  fs.writeFileSync(path.join(tmpDir, 'large.txt'), 'alpha beta gamma delta\n'.repeat(200));

  const srv = await startHttpTestServer(tmpDir, { env: { BRIDGE_SSE_DELAY_MS: '250' } });
  try {
    // 1. Large JSON response compresses with gzip when Accept-Encoding: gzip is sent.
    const gzipRes = await httpPost({
      port: srv.port,
      token: srv.token,
      headers: { 'Accept': 'application/json, text/event-stream', 'Accept-Encoding': 'gzip' },
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_file', arguments: { path: 'large.txt' } } }
    });
    assert.equal(gzipRes.statusCode, 200);
    assert.equal(gzipRes.headers['content-type'], 'application/json');
    assert.equal(gzipRes.headers['content-encoding'], 'gzip');
    assert.ok(gzipRes.rawBytes < gzipRes.body.length / 2, 'gzip should substantially shrink repetitive payload');
    const fastParsed = JSON.parse(gzipRes.body);
    assert.equal(fastParsed.result.isError, false);
    assert.ok(fastParsed.result.content[0].text.includes('alpha beta gamma'));

    // 2. Slow tool call (> BRIDGE_SSE_DELAY_MS) upgrades to SSE to prevent Cloudflare 524 timeouts.
    const slowRes = await httpPost({
      port: srv.port,
      token: srv.token,
      headers: { 'Accept': 'application/json, text/event-stream' },
      body: {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'execute_command', arguments: { command: 'node -e "setTimeout(() => console.log(\'done-slow\'), 400)"' } }
      }
    });
    assert.equal(slowRes.statusCode, 200);
    assert.equal(slowRes.headers['content-type'], 'text/event-stream');
    assert.ok(slowRes.body.includes('event: message'));
    assert.ok(slowRes.body.includes('done-slow'));

    // 3. Respect gzip;q=0 (must not compress) and strict SSE-only Accept header.
    const noGzipRes = await httpPost({
      port: srv.port,
      token: srv.token,
      headers: { 'Accept': 'application/json', 'Accept-Encoding': 'gzip;q=0' },
      body: { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'read_file', arguments: { path: 'large.txt' } } }
    });
    assert.equal(noGzipRes.headers['content-encoding'], undefined);

    const sseOnlyRes = await httpPost({
      port: srv.port,
      token: srv.token,
      headers: { 'Accept': 'text/event-stream' },
      body: { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'read_file', arguments: { path: 'large.txt' } } }
    });
    assert.equal(sseOnlyRes.headers['content-type'], 'text/event-stream');
  } finally {
    srv.proc.kill();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('search_files supports regex, single-file path, sensitive-file exclusion, and JS fallback', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-perf-search-'));
  fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(tmpDir, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(tmpDir, 'src', 'app.js'), 'const alpha123 = true;\nconst beta456 = false;\n');
  fs.writeFileSync(path.join(tmpDir, 'node_modules', 'pkg', 'index.js'), 'const alpha123 = "ignored";\n');
  fs.writeFileSync(path.join(tmpDir, '.env'), 'SECRET=alpha123\n');

  for (const disableRg of ['0', '1']) {
    const srv = await startHttpTestServer(tmpDir, { env: { BRIDGE_DISABLE_RG: disableRg } });
    try {
      // Regex directory search
      const dirRes = await httpPost({
        port: srv.port,
        token: srv.token,
        body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_files', arguments: { query: 'alpha\\d+' } } }
      });
      const text = JSON.parse(dirRes.body).result.content[0].text;
      assert.ok(text.includes('src/app.js:1:'), `Expected src/app.js match (disableRg=${disableRg}), got: ${text}`);
      assert.ok(!text.includes('node_modules'), 'Must exclude node_modules');
      assert.ok(!text.includes('.env'), 'Must exclude .env');

      // Single-file search
      const fileRes = await httpPost({
        port: srv.port,
        token: srv.token,
        body: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search_files', arguments: { path: 'src/app.js', query: 'beta\\d+' } } }
      });
      const fileText = JSON.parse(fileRes.body).result.content[0].text;
      assert.ok(fileText.includes('src/app.js:2:'), `Expected single-file match, got: ${fileText}`);

      // Reject glob injection in file_extension
      const badExtRes = await httpPost({
        port: srv.port,
        token: srv.token,
        body: { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'search_files', arguments: { query: 'SECRET', file_extension: '*{env,pem}' } } }
      });
      assert.equal(JSON.parse(badExtRes.body).result.isError, true);
    } finally {
      srv.proc.kill();
    }
  }

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('execute_command truncates oversized output while preserving head and tail', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-perf-cmd-'));
  const srv = await startHttpTestServer(tmpDir);
  try {
    const res = await httpPost({
      port: srv.port,
      token: srv.token,
      body: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'execute_command',
          arguments: {
            command: 'node -e "console.log(\'HEAD_MARKER\'); for (let i = 0; i < 400; i++) console.log(\'line-\' + i + \'-\' + \'x\'.repeat(40)); console.log(\'TAIL_MARKER\');"',
            max_output_chars: 2000
          }
        }
      }
    });
    const text = JSON.parse(res.body).result.content[0].text;
    assert.ok(text.includes('HEAD_MARKER'), 'Should preserve head of output');
    assert.ok(text.includes('TAIL_MARKER'), 'Should preserve tail of output');
    assert.ok(text.includes('Bridge truncated'), 'Should include truncation notice');
    assert.ok(text.length < 3000, `Expected truncated output, got ${text.length} chars`);
  } finally {
    srv.proc.kill();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
