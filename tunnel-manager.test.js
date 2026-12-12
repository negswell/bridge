'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const { spawn: realSpawn } = require('node:child_process');
const { PassThrough } = require('node:stream');
const { setTimeout: delay } = require('node:timers/promises');

const {
  DEFAULT_HEALTH_CHECK_INTERVAL_MS,
  MAX_TIMER_DELAY_MS,
  MAX_HEALTH_INTERVAL_SEC,
  computeTunnelBackoffMs,
  parseTunnelCliOptions,
  buildTunnelSpawnSpec,
  probeJsonStatus,
  createTunnelManager
} = require('./tunnel-manager');

function createFakeProcess(pid = 1000) {
  const proc = new EventEmitter();
  proc.pid = pid;
  proc.exitCode = null;
  proc.signalCode = null;
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.killedSignals = [];
  proc.kill = (sig = 'SIGTERM') => {
    proc.killedSignals.push(sig);
    if (proc.exitCode === null) {
      proc.exitCode = 0;
      proc.signalCode = sig;
      queueMicrotask(() => {
        proc.stdout.end();
        proc.stderr.end();
        proc.emit('exit', null, sig);
        proc.emit('close', null, sig);
      });
    }
    return true;
  };
  proc.crash = (code = 1) => {
    if (proc.exitCode === null) {
      proc.exitCode = code;
      queueMicrotask(() => {
        proc.stdout.end();
        proc.stderr.end();
        proc.emit('exit', code, null);
        proc.emit('close', code, null);
      });
    }
  };
  return proc;
}

test('computeTunnelBackoffMs doubles up to maxMs', () => {
  assert.equal(computeTunnelBackoffMs(1, 1000, 30000), 1000);
  assert.equal(computeTunnelBackoffMs(2, 1000, 30000), 2000);
  assert.equal(computeTunnelBackoffMs(3, 1000, 30000), 4000);
  assert.equal(computeTunnelBackoffMs(5, 1000, 30000), 16000);
  assert.equal(computeTunnelBackoffMs(6, 1000, 30000), 30000);
  assert.equal(computeTunnelBackoffMs(10, 1000, 30000), 30000);
});

test('parseTunnelCliOptions parses interval flags, env var, and keeps positional args clean', () => {
  assert.deepEqual(parseTunnelCliOptions([], {}), {
    tunnelHealthIntervalMs: DEFAULT_HEALTH_CHECK_INTERVAL_MS,
    tunnelProtocol: '',
    positionalArgs: []
  });
  assert.deepEqual(parseTunnelCliOptions(['.', '--tunnel-health-interval', '45', '--fast'], {}), {
    tunnelHealthIntervalMs: 45000,
    tunnelProtocol: '',
    positionalArgs: ['.']
  });
  assert.deepEqual(parseTunnelCliOptions(['--tunnel-health-interval=0', '/tmp/proj'], {}), {
    tunnelHealthIntervalMs: 0,
    tunnelProtocol: '',
    positionalArgs: ['/tmp/proj']
  });
  assert.deepEqual(parseTunnelCliOptions(['--no-tunnel-health-check', 'setup'], { BRIDGE_TUNNEL_HEALTH_INTERVAL_MS: '12000' }), {
    tunnelHealthIntervalMs: 0,
    tunnelProtocol: '',
    positionalArgs: ['setup']
  });
  assert.equal(parseTunnelCliOptions([], { BRIDGE_TUNNEL_HEALTH_INTERVAL_MS: '15000' }).tunnelHealthIntervalMs, 15000);
  assert.throws(() => parseTunnelCliOptions(['--tunnel-health-interval'], {}), /Missing value for --tunnel-health-interval/);
  assert.throws(() => parseTunnelCliOptions(['--tunnel-health-interval=abc'], {}), /Invalid value for --tunnel-health-interval/);
  assert.throws(() => parseTunnelCliOptions([], { BRIDGE_TUNNEL_HEALTH_INTERVAL_MS: '-1' }), /Invalid value for BRIDGE_TUNNEL_HEALTH_INTERVAL_MS/);
  assert.equal(parseTunnelCliOptions(['--tunnel-health-interval', String(MAX_HEALTH_INTERVAL_SEC)], {}).tunnelHealthIntervalMs, MAX_HEALTH_INTERVAL_SEC * 1000);
  assert.equal(parseTunnelCliOptions([], { BRIDGE_TUNNEL_HEALTH_INTERVAL_MS: String(MAX_TIMER_DELAY_MS) }).tunnelHealthIntervalMs, MAX_TIMER_DELAY_MS);
  assert.throws(() => parseTunnelCliOptions(['--tunnel-health-interval', String(MAX_HEALTH_INTERVAL_SEC + 1)], {}), /must not exceed/);
  assert.throws(() => parseTunnelCliOptions([], { BRIDGE_TUNNEL_HEALTH_INTERVAL_MS: String(MAX_TIMER_DELAY_MS + 1) }), /must not exceed/);
});

test('createTunnelManager clamps oversized timer delays to avoid 32-bit setTimeout overflow', async () => {
  const scheduledDelays = [];
  const spawned = [];
  const mgr = createTunnelManager({
    getCloudflaredBin: () => 'cloudflared',
    useNamedTunnel: false,
    healthCheckIntervalMs: MAX_TIMER_DELAY_MS + 500000,
    healthGraceMs: 0,
    allocationTimeoutMs: MAX_TIMER_DELAY_MS + 999999,
    setTimeoutFn: (fn, ms) => {
      scheduledDelays.push(ms);
      return setTimeout(fn, Math.min(ms, 50));
    },
    clearTimeoutFn: clearTimeout,
    spawn: () => {
      const p = createFakeProcess(9000 + spawned.length);
      spawned.push(p);
      return p;
    },
    killTree: (p) => p.kill('SIGTERM'),
    probeUrl: async () => ({ ok: true, statusCode: 200, authRejected: false })
  });

  mgr.start();
  spawned[0].stderr.write('https://clamp-test.trycloudflare.com\n');
  await delay(10);

  assert.ok(scheduledDelays.length >= 2);
  for (const ms of scheduledDelays) {
    assert.ok(ms >= 0 && ms <= MAX_TIMER_DELAY_MS, `Expected clamped delay <= ${MAX_TIMER_DELAY_MS}, got ${ms}`);
  }
  assert.ok(scheduledDelays.includes(MAX_TIMER_DELAY_MS));

  await mgr.shutdown();
});

test('buildTunnelSpawnSpec strips ambient TUNNEL_TOKEN and sets mode-specific args', () => {
  const quick = buildTunnelSpawnSpec({
    cloudflaredBin: '/usr/local/bin/cloudflared',
    useNamedTunnel: false,
    connectHost: '::1',
    bridgePort: 3010,
    formatHostPort: (h, p) => (h.includes(':') ? `[${h}]:${p}` : `${h}:${p}`),
    env: { PATH: '/bin', TUNNEL_TOKEN: 'leaked', TUNNEL_TOKEN_FILE: '/tmp/tok' }
  });
  assert.deepEqual(quick.args, ['tunnel', '--no-autoupdate', '--url', 'http://[::1]:3010']);
  assert.equal(quick.env.TUNNEL_TOKEN, undefined);
  assert.equal(quick.env.TUNNEL_TOKEN_FILE, undefined);

  const named = buildTunnelSpawnSpec({
    cloudflaredBin: '/usr/local/bin/cloudflared',
    useNamedTunnel: true,
    tunnelToken: 'saved-secret',
    env: { TUNNEL_TOKEN: 'leaked', TUNNEL_TOKEN_FILE: '/tmp/tok' }
  });
  assert.deepEqual(named.args, ['tunnel', '--no-autoupdate', 'run']);
  assert.equal(named.env.TUNNEL_TOKEN, 'saved-secret');
  assert.equal(named.env.TUNNEL_TOKEN_FILE, undefined);

  const namedQuic = buildTunnelSpawnSpec({
    cloudflaredBin: '/usr/local/bin/cloudflared',
    useNamedTunnel: true,
    tunnelToken: 'saved-secret',
    tunnelProtocol: 'quic',
    env: {}
  });
  assert.deepEqual(namedQuic.args, ['tunnel', '--no-autoupdate', '--protocol', 'quic', 'run']);

  const quickQuic = buildTunnelSpawnSpec({
    cloudflaredBin: '/usr/local/bin/cloudflared',
    useNamedTunnel: false,
    tunnelProtocol: 'quic',
    connectHost: '127.0.0.1',
    bridgePort: 3000,
    env: {}
  });
  assert.deepEqual(quickQuic.args, ['tunnel', '--no-autoupdate', '--protocol', 'quic', '--url', 'http://127.0.0.1:3000']);
});

test('parseTunnelCliOptions parses --tunnel-protocol and BRIDGE_TUNNEL_PROTOCOL', () => {
  assert.equal(parseTunnelCliOptions([], {}).tunnelProtocol, '');
  assert.equal(parseTunnelCliOptions(['--tunnel-protocol', 'quic'], {}).tunnelProtocol, 'quic');
  assert.equal(parseTunnelCliOptions(['--tunnel-protocol=HTTP2'], {}).tunnelProtocol, 'http2');
  assert.equal(parseTunnelCliOptions([], { BRIDGE_TUNNEL_PROTOCOL: 'auto' }).tunnelProtocol, 'auto');
  assert.equal(parseTunnelCliOptions(['--tunnel-protocol', 'quic'], { BRIDGE_TUNNEL_PROTOCOL: 'http2' }).tunnelProtocol, 'quic');
  assert.throws(() => parseTunnelCliOptions(['--tunnel-protocol', 'udp'], {}), /Expected one of: auto, quic, http2/);
  assert.throws(() => parseTunnelCliOptions(['--tunnel-protocol'], {}), /Missing value for --tunnel-protocol/);
});

test('probeJsonStatus handles 200 online, 530, 401, invalid JSON, timeout, and abort', async (t) => {
  let mode = 'online';
  const server = http.createServer((req, res) => {
    if (mode === 'online') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'online' }));
    } else if (mode === '530') {
      res.writeHead(530, { 'Content-Type': 'text/plain' });
      res.end('Cloudflare Tunnel error');
    } else if (mode === '401') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
    } else if (mode === 'html') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html>not json</html>');
    } else if (mode === 'hang') {
      // Leave open to trigger timeout/abort
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}/api/status`;

  assert.equal((await probeJsonStatus(baseUrl)).ok, true);

  mode = '530';
  const r530 = await probeJsonStatus(baseUrl);
  assert.equal(r530.ok, false);
  assert.equal(r530.statusCode, 530);
  assert.equal(r530.authRejected, false);

  mode = '401';
  const r401 = await probeJsonStatus(baseUrl);
  assert.equal(r401.ok, false);
  assert.equal(r401.authRejected, true);

  mode = 'html';
  const rHtml = await probeJsonStatus(baseUrl);
  assert.equal(rHtml.ok, false);
  assert.match(rHtml.error, /Invalid JSON/);

  mode = 'hang';
  const rTimeout = await probeJsonStatus(baseUrl, { timeoutMs: 40 });
  assert.equal(rTimeout.ok, false);
  assert.match(rTimeout.error, /Timed out/);

  const ac = new AbortController();
  const pending = probeJsonStatus(baseUrl, { timeoutMs: 2000, signal: ac.signal });
  ac.abort();
  const rAbort = await pending;
  assert.equal(rAbort.ok, false);
  assert.equal(rAbort.aborted, true);
});

test('createTunnelManager extracts chunked URL and manual regenerate replaces process without leakage', async () => {
  const spawned = [];
  const readyEvents = [];
  const downEvents = [];

  const mgr = createTunnelManager({
    getCloudflaredBin: () => 'cloudflared',
    useNamedTunnel: false,
    healthCheckIntervalMs: 0,
    allocationTimeoutMs: 5000,
    spawn: () => {
      const p = createFakeProcess(2000 + spawned.length);
      spawned.push(p);
      return p;
    },
    killTree: (p) => p.kill('SIGTERM'),
    onTunnelReady: (ev) => readyEvents.push(ev),
    onTunnelDown: (ev) => downEvents.push(ev)
  });

  mgr.start();
  assert.equal(spawned.length, 1);

  // Split URL across chunks
  spawned[0].stderr.write('INF +-------------------------------+\nINF |  https://alpha-one');
  spawned[0].stderr.write('.trycloudflare.com  |\n');
  await delay(10);

  assert.equal(mgr.getState().status, 'online');
  assert.equal(mgr.getState().url, 'https://alpha-one.trycloudflare.com');
  assert.equal(readyEvents.length, 1);
  assert.equal(readyEvents[0].isManual, false);
  assert.equal(readyEvents[0].isRecovery, false);

  // Manual regenerate kills proc 0, clears url immediately, spawns proc 1
  const regenPromise = mgr.regenerate({ reason: 'manual' });
  assert.equal(mgr.getState().url, '');
  assert.equal(mgr.getState().status, 'reconnecting');
  await regenPromise;

  assert.equal(spawned.length, 2);
  assert.ok(spawned[0].killedSignals.includes('SIGTERM'));

  spawned[1].stderr.write('https://beta-two.trycloudflare.com\n');
  await delay(10);

  assert.equal(mgr.getState().status, 'online');
  assert.equal(mgr.getState().url, 'https://beta-two.trycloudflare.com');
  assert.equal(readyEvents.length, 2);
  assert.equal(readyEvents[1].isManual, true);
  assert.equal(readyEvents[1].isRecovery, false);
  assert.equal(downEvents.length, 0);

  await mgr.shutdown();
});

test('createTunnelManager serializes rapid manual regenerate calls into a single replacement spawn', async () => {
  const spawned = [];
  const mgr = createTunnelManager({
    getCloudflaredBin: () => 'cloudflared',
    useNamedTunnel: false,
    healthCheckIntervalMs: 0,
    allocationTimeoutMs: 5000,
    spawn: () => {
      const p = createFakeProcess(3000 + spawned.length);
      // Delay exit slightly to simulate async process termination
      p.kill = (sig = 'SIGTERM') => {
        p.killedSignals.push(sig);
        setTimeout(() => {
          if (p.exitCode === null) {
            p.exitCode = 0;
            p.emit('exit', 0, null);
            p.emit('close', 0, null);
          }
        }, 25);
        return true;
      };
      spawned.push(p);
      return p;
    },
    killTree: (p) => p.kill('SIGTERM')
  });

  mgr.start();
  spawned[0].stderr.write('https://first-link.trycloudflare.com\n');
  await delay(10);

  await Promise.all([
    mgr.regenerate({ reason: 'manual' }),
    mgr.regenerate({ reason: 'manual' }),
    mgr.regenerate({ reason: 'manual' })
  ]);

  assert.equal(spawned.length, 2);
  await mgr.shutdown();
});

test('createTunnelManager auto-recovers on unexpected cloudflared exit with backoff', async () => {
  const spawned = [];
  const readyEvents = [];
  const downEvents = [];

  const mgr = createTunnelManager({
    getCloudflaredBin: () => 'cloudflared',
    useNamedTunnel: false,
    healthCheckIntervalMs: 0,
    allocationTimeoutMs: 5000,
    backoffBaseMs: 25,
    backoffMaxMs: 100,
    spawn: () => {
      const p = createFakeProcess(4000 + spawned.length);
      spawned.push(p);
      return p;
    },
    killTree: (p) => p.kill('SIGTERM'),
    onTunnelReady: (ev) => readyEvents.push(ev),
    onTunnelDown: (ev) => downEvents.push(ev)
  });

  mgr.start();
  spawned[0].stderr.write('https://live-one.trycloudflare.com\n');
  await delay(10);

  // Unexpected exit
  spawned[0].crash(1);
  await delay(10);

  assert.equal(mgr.getState().url, '');
  assert.equal(mgr.getState().status, 'reconnecting');
  assert.equal(downEvents.length, 1);
  assert.equal(downEvents[0].previousUrl, 'https://live-one.trycloudflare.com');

  await delay(50);
  assert.equal(spawned.length, 2);
  spawned[1].stderr.write('https://live-two.trycloudflare.com\n');
  await delay(10);

  assert.equal(mgr.getState().status, 'online');
  assert.equal(mgr.getState().url, 'https://live-two.trycloudflare.com');
  assert.equal(readyEvents.length, 2);
  assert.equal(readyEvents[1].isRecovery, true);

  await mgr.shutdown();
});

test('createTunnelManager retries if Quick Tunnel URL allocation times out', async () => {
  const spawned = [];
  const mgr = createTunnelManager({
    getCloudflaredBin: () => 'cloudflared',
    useNamedTunnel: false,
    healthCheckIntervalMs: 0,
    allocationTimeoutMs: 40,
    backoffBaseMs: 20,
    backoffMaxMs: 50,
    spawn: () => {
      const p = createFakeProcess(5000 + spawned.length);
      spawned.push(p);
      return p;
    },
    killTree: (p) => p.kill('SIGTERM')
  });

  mgr.start();
  assert.equal(spawned.length, 1);

  await delay(90);
  assert.equal(spawned.length, 2);
  assert.ok(spawned[0].killedSignals.includes('SIGTERM'));

  spawned[1].stderr.write('https://recovered-after-timeout.trycloudflare.com\n');
  await delay(10);
  assert.equal(mgr.getState().status, 'online');
  assert.equal(mgr.getState().url, 'https://recovered-after-timeout.trycloudflare.com');

  await mgr.shutdown();
});

test('periodic health checks detect broken Quick Tunnel only when local server is healthy', async () => {
  const spawned = [];
  const downEvents = [];
  const readyEvents = [];
  let remoteBehavior = 'ok';
  let localBehavior = 'ok';
  let serverOnline = true;
  let fakeNow = 1000;

  const mgr = createTunnelManager({
    getCloudflaredBin: () => 'cloudflared',
    useNamedTunnel: false,
    getPort: () => 3010,
    isServerOnline: () => serverOnline,
    healthCheckIntervalMs: 500,
    healthGraceMs: 0,
    healthConfirmDelayMs: 500,
    healthFailureThreshold: 2,
    backoffBaseMs: 10,
    allocationTimeoutMs: 5000,
    now: () => fakeNow,
    spawn: () => {
      const p = createFakeProcess(6000 + spawned.length);
      spawned.push(p);
      return p;
    },
    killTree: (p) => p.kill('SIGTERM'),
    probeUrl: async (urlStr) => {
      if (urlStr.startsWith('http://127.0.0.1:')) {
        return localBehavior === 'ok'
          ? { ok: true, statusCode: 200, authRejected: false }
          : { ok: false, statusCode: 0, authRejected: false, error: 'ECONNREFUSED' };
      }
      if (remoteBehavior === 'ok') return { ok: true, statusCode: 200, authRejected: false };
      if (remoteBehavior === '401') return { ok: false, statusCode: 401, authRejected: true, error: 'HTTP 401' };
      return { ok: false, statusCode: 530, authRejected: false, error: 'HTTP 530' };
    },
    onTunnelDown: (ev) => downEvents.push(ev),
    onTunnelReady: (ev) => readyEvents.push(ev)
  });

  mgr.start();
  spawned[0].stderr.write('https://probe-one.trycloudflare.com\n');
  await delay(10);

  // 1. Auth rejection must NOT restart the tunnel
  remoteBehavior = '401';
  assert.equal((await mgr.runHealthCheckNow()).authRejected, true);
  assert.equal(spawned.length, 1);

  // 2. Local server down must NOT restart the tunnel
  remoteBehavior = '530';
  localBehavior = 'down';
  assert.equal((await mgr.runHealthCheckNow()).reason, 'local-unhealthy');
  assert.equal(spawned.length, 1);

  // 3. Single transient remote failure followed by 200 resets failure count
  localBehavior = 'ok';
  assert.equal((await mgr.runHealthCheckNow()).retrying, true);
  assert.equal(mgr.getState().healthFailures, 1);
  remoteBehavior = 'ok';
  assert.equal((await mgr.runHealthCheckNow()).ok, true);
  assert.equal(mgr.getState().healthFailures, 0);
  assert.equal(spawned.length, 1);

  // 4. Two consecutive remote failures with healthy local server triggers reprovisioning
  remoteBehavior = '530';
  assert.equal((await mgr.runHealthCheckNow()).retrying, true);
  const second = await mgr.runHealthCheckNow();
  assert.equal(second.triggeredRecovery, true);
  await delay(20);

  assert.equal(downEvents.length, 1);
  assert.equal(downEvents[0].previousUrl, 'https://probe-one.trycloudflare.com');
  assert.equal(spawned.length, 2);

  remoteBehavior = 'ok';
  spawned[1].stderr.write('https://probe-two.trycloudflare.com\n');
  await delay(10);
  assert.equal(mgr.getState().status, 'online');
  assert.equal(mgr.getState().url, 'https://probe-two.trycloudflare.com');
  assert.equal(readyEvents[1].isRecovery, true);

  await mgr.shutdown();
});

test('named tunnel mode preserves fixedPublicUrl across manual regenerate and crash recovery', async () => {
  const spawned = [];
  const readyEvents = [];

  const mgr = createTunnelManager({
    getCloudflaredBin: () => 'cloudflared',
    useNamedTunnel: true,
    tunnelToken: 'tok-123',
    fixedPublicUrl: 'https://mcp.example.com',
    namedTunnelReadyDelayMs: 25,
    healthCheckIntervalMs: 50,
    backoffBaseMs: 20,
    spawn: () => {
      const p = createFakeProcess(7000 + spawned.length);
      spawned.push(p);
      return p;
    },
    killTree: (p) => p.kill('SIGTERM'),
    onTunnelReady: (ev) => readyEvents.push(ev)
  });

  mgr.start();
  assert.equal(mgr.getState().status, 'starting');
  assert.equal(readyEvents.length, 0);
  await delay(40);
  assert.equal(mgr.getState().status, 'online');
  assert.equal(mgr.getState().url, 'https://mcp.example.com');
  assert.equal(readyEvents.length, 1);
  // Health checks are skipped in named tunnel mode
  assert.equal((await mgr.runHealthCheckNow()).reason, 'disabled');

  await mgr.regenerate({ reason: 'manual' });
  assert.equal(spawned.length, 2);
  // Logs matching Registered tunnel connection mark ready immediately without waiting
  spawned[1].stderr.write('2026-12-07 INF Registered tunnel connection connIndex=0\n');
  await delay(10);
  assert.equal(mgr.getState().status, 'online');
  assert.equal(mgr.getState().url, 'https://mcp.example.com');
  assert.equal(readyEvents.length, 2);
  assert.equal(readyEvents[1].isManual, true);

  spawned[1].crash(1);
  await delay(65);
  assert.equal(spawned.length, 3);
  assert.equal(mgr.getState().status, 'online');
  assert.equal(mgr.getState().url, 'https://mcp.example.com');
  assert.equal(readyEvents.length, 3);
  assert.equal(readyEvents[2].isRecovery, true);

  await mgr.shutdown();
});

test('named tunnel crash loop does not oscillate online or fire onTunnelReady before stabilizing', async () => {
  const spawned = [];
  const readyEvents = [];
  const downEvents = [];
  const seenStatuses = [];

  const mgr = createTunnelManager({
    getCloudflaredBin: () => 'cloudflared',
    useNamedTunnel: true,
    tunnelToken: 'tok-loop',
    fixedPublicUrl: 'https://mcp.example.com',
    namedTunnelReadyDelayMs: 60,
    backoffBaseMs: 15,
    backoffMaxMs: 30,
    spawn: () => {
      const p = createFakeProcess(7500 + spawned.length);
      spawned.push(p);
      return p;
    },
    killTree: (p) => p.kill('SIGTERM'),
    onStateChange: (s) => seenStatuses.push(s.status),
    onTunnelReady: (ev) => readyEvents.push(ev),
    onTunnelDown: (ev) => downEvents.push(ev)
  });

  mgr.start();
  await delay(75);
  assert.equal(readyEvents.length, 1);
  assert.equal(mgr.getState().status, 'online');

  // Tunnel drops and enters rapid crash loop (attempts 2 and 3 die before 60ms readiness window)
  spawned[0].crash(1);
  await delay(25);
  assert.equal(spawned.length, 2);
  spawned[1].crash(1);
  await delay(45);
  assert.equal(spawned.length, 3);
  spawned[2].crash(1);
  await delay(10);

  // Neither attempt 2 nor 3 should have flipped to 'online' or fired onTunnelReady
  assert.equal(readyEvents.length, 1);
  assert.equal(downEvents.length, 1);
  assert.equal(mgr.getState().status, 'reconnecting');

  // Attempt 4 survives past the readiness window and recovers cleanly once
  await delay(100);
  assert.equal(spawned.length, 4);
  assert.equal(mgr.getState().status, 'online');
  assert.equal(readyEvents.length, 2);
  assert.equal(readyEvents[1].isRecovery, true);

  await mgr.shutdown();
});

test('async child error without exit transitions to reconnecting and retries in quick and named modes', async () => {
  // Quick tunnel: ENOENT emits only 'error' (pid undefined, no 'exit') and must NOT wait for allocationTimeoutMs
  const quickSpawned = [];
  const quickReady = [];
  const quickMgr = createTunnelManager({
    getCloudflaredBin: () => '/missing/cloudflared',
    useNamedTunnel: false,
    allocationTimeoutMs: 5000,
    backoffBaseMs: 20,
    backoffMaxMs: 50,
    healthCheckIntervalMs: 0,
    spawn: () => {
      const idx = quickSpawned.length;
      const p = createFakeProcess(idx === 0 ? undefined : 8100 + idx);
      quickSpawned.push(p);
      if (idx === 0) {
        queueMicrotask(() => {
          p.emit('error', Object.assign(new Error('spawn /missing/cloudflared ENOENT'), { code: 'ENOENT' }));
        });
      }
      return p;
    },
    killTree: (p) => p.kill('SIGTERM'),
    onTunnelReady: (ev) => quickReady.push(ev)
  });

  quickMgr.start();
  await delay(5);
  assert.equal(quickMgr.getState().status, 'reconnecting');
  assert.equal(quickMgr.getState().alive, false);
  assert.match(quickMgr.getState().lastError, /ENOENT/);

  await delay(40);
  assert.equal(quickSpawned.length, 2);
  quickSpawned[1].stderr.write('https://after-enoent.trycloudflare.com\n');
  await delay(10);
  assert.equal(quickMgr.getState().status, 'online');
  assert.equal(quickMgr.getState().url, 'https://after-enoent.trycloudflare.com');
  assert.equal(quickReady.length, 1);
  await quickMgr.shutdown();

  // Named tunnel: ENOENT emits only 'error' (no 'exit') and must NOT stick online or fire onTunnelReady
  const namedSpawned = [];
  const namedReady = [];
  const namedMgr = createTunnelManager({
    getCloudflaredBin: () => '/missing/cloudflared',
    useNamedTunnel: true,
    tunnelToken: 'tok-enoent',
    fixedPublicUrl: 'https://mcp.example.com',
    namedTunnelReadyDelayMs: 20,
    backoffBaseMs: 20,
    backoffMaxMs: 50,
    spawn: () => {
      const idx = namedSpawned.length;
      const p = createFakeProcess(idx === 0 ? undefined : 8200 + idx);
      namedSpawned.push(p);
      if (idx === 0) {
        queueMicrotask(() => {
          p.emit('error', Object.assign(new Error('spawn /missing/cloudflared ENOENT'), { code: 'ENOENT' }));
        });
      }
      return p;
    },
    killTree: (p) => p.kill('SIGTERM'),
    onTunnelReady: (ev) => namedReady.push(ev)
  });

  namedMgr.start();
  await delay(10);
  assert.equal(namedMgr.getState().status, 'reconnecting');
  assert.equal(namedMgr.getState().alive, false);
  assert.equal(namedReady.length, 0);

  await delay(60);
  assert.equal(namedSpawned.length, 2);
  assert.equal(namedMgr.getState().status, 'online');
  assert.equal(namedReady.length, 1);
  await namedMgr.shutdown();
});

test('restarts counter resets to 0 after healthyResetMs of sustained uptime', async () => {
  const spawned = [];
  let fakeNow = 1000;

  const mgr = createTunnelManager({
    getCloudflaredBin: () => 'cloudflared',
    useNamedTunnel: false,
    getPort: () => 3010,
    isServerOnline: () => true,
    healthCheckIntervalMs: 5000,
    healthGraceMs: 0,
    backoffBaseMs: 15,
    backoffMaxMs: 50,
    healthyResetMs: 60000,
    allocationTimeoutMs: 5000,
    now: () => fakeNow,
    spawn: () => {
      const p = createFakeProcess(8500 + spawned.length);
      spawned.push(p);
      return p;
    },
    killTree: (p) => p.kill('SIGTERM'),
    probeUrl: async () => ({ ok: true, statusCode: 200, authRejected: false })
  });

  mgr.start();
  spawned[0].stderr.write('https://uptime-1.trycloudflare.com\n');
  await delay(10);

  // Two quick crashes accumulate restarts = 2
  spawned[0].crash(1);
  await delay(25);
  assert.equal(mgr.getState().restarts, 1);
  spawned[1].crash(1);
  await delay(40);
  assert.equal(mgr.getState().restarts, 2);

  fakeNow = 10000;
  spawned[2].stderr.write('https://uptime-2.trycloudflare.com\n');
  await delay(10);

  // Before healthyResetMs (60000ms), restarts stays 2
  fakeNow = 40000;
  assert.equal((await mgr.runHealthCheckNow()).ok, true);
  assert.equal(mgr.getState().restarts, 2);

  // After healthyResetMs (10000 + 60000 = 70000ms), passing health check resets restarts to 0
  fakeNow = 75000;
  assert.equal((await mgr.runHealthCheckNow()).ok, true);
  assert.equal(mgr.getState().restarts, 0);

  // Also verify exit after sustained uptime resets restarts before incrementing to 1
  spawned[2].crash(1);
  await delay(25);
  assert.equal(mgr.getState().restarts, 1);
  fakeNow = 100000;
  spawned[3].stderr.write('https://uptime-3.trycloudflare.com\n');
  await delay(10);
  fakeNow = 165000;
  spawned[3].crash(1);
  await delay(25);
  assert.equal(mgr.getState().restarts, 1);

  await mgr.shutdown();
});

test('real child_process + real HTTP probe regenerates broken tunnel and cleans up cleanly', async (t) => {
  let edgeAlive = true;
  const localServer = http.createServer((req, res) => {
    if (req.url === '/api/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'online' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const edgeServer = http.createServer((req, res) => {
    if (!edgeAlive) {
      res.writeHead(530, { 'Content-Type': 'text/plain' });
      res.end('Tunnel not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'online' }));
  });

  await new Promise((resolve) => localServer.listen(0, '127.0.0.1', resolve));
  await new Promise((resolve) => edgeServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => localServer.close(resolve)));
  t.after(() => new Promise((resolve) => edgeServer.close(resolve)));

  const localPort = localServer.address().port;
  const edgePort = edgeServer.address().port;

  let spawnCount = 0;
  const children = [];
  const readyEvents = [];
  const downEvents = [];

  const mgr = createTunnelManager({
    getCloudflaredBin: () => process.execPath,
    useNamedTunnel: false,
    getPort: () => localPort,
    isServerOnline: () => true,
    healthCheckIntervalMs: 40,
    healthGraceMs: 0,
    healthConfirmDelayMs: 30,
    healthFailureThreshold: 2,
    backoffBaseMs: 10,
    allocationTimeoutMs: 5000,
    spawn: (_bin, _args, opts) => {
      spawnCount += 1;
      const slug = `real-test-${spawnCount}`;
      const child = realSpawn(
        process.execPath,
        ['-e', `console.error("INF |  https://${slug}.trycloudflare.com  |"); setInterval(() => {}, 1000);`],
        opts
      );
      children.push(child);
      return child;
    },
    probeUrl: (urlStr, opts) => {
      // Route remote trycloudflare probes to our real local edgeServer over HTTP.
      if (urlStr.includes('.trycloudflare.com')) {
        return probeJsonStatus(`http://127.0.0.1:${edgePort}/api/status`, opts);
      }
      return probeJsonStatus(urlStr, opts);
    },
    onTunnelDown: (ev) => downEvents.push(ev),
    onTunnelReady: (ev) => readyEvents.push(ev)
  });
  t.after(() => mgr.shutdown());

  mgr.start();
  for (let i = 0; i < 40 && readyEvents.length < 1; i++) await delay(25);
  assert.equal(readyEvents.length, 1);
  assert.equal(readyEvents[0].url, 'https://real-test-1.trycloudflare.com');

  // Break the simulated Cloudflare edge while keeping local server healthy.
  edgeAlive = false;
  for (let i = 0; i < 60 && readyEvents.length < 2; i++) await delay(25);

  assert.equal(downEvents.length, 1);
  assert.equal(downEvents[0].previousUrl, 'https://real-test-1.trycloudflare.com');
  assert.equal(readyEvents.length, 2);
  assert.equal(readyEvents[1].url, 'https://real-test-2.trycloudflare.com');
  assert.equal(readyEvents[1].isRecovery, true);
  assert.ok(children[0].exitCode !== null || children[0].signalCode !== null);

  await mgr.shutdown();
  assert.ok(children[1].exitCode !== null || children[1].signalCode !== null);
});
