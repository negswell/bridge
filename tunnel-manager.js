'use strict';

const http = require('node:http');
const https = require('node:https');
const { spawn: defaultSpawn, execSync: defaultExecSync } = require('node:child_process');

const DEFAULT_HEALTH_CHECK_INTERVAL_MS = 30000;
const DEFAULT_HEALTH_GRACE_MS = 15000;
const DEFAULT_HEALTH_CONFIRM_DELAY_MS = 4000;
const DEFAULT_HEALTH_TIMEOUT_MS = 8000;
const DEFAULT_LOCAL_HEALTH_TIMEOUT_MS = 2000;
const DEFAULT_HEALTH_FAILURE_THRESHOLD = 2;
const DEFAULT_ALLOCATION_TIMEOUT_MS = 25000;
const DEFAULT_STOP_TIMEOUT_MS = 2500;
const DEFAULT_BACKOFF_BASE_MS = 1000;
const DEFAULT_BACKOFF_MAX_MS = 30000;
const DEFAULT_HEALTHY_RESET_MS = 60000;
const DEFAULT_NAMED_TUNNEL_READY_DELAY_MS = 1800;
const MAX_TIMER_DELAY_MS = 2147483647;
const MAX_HEALTH_INTERVAL_SEC = Math.floor(MAX_TIMER_DELAY_MS / 1000);

const TRYCLOUDFLARE_URL_RE = /https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com(?=[^a-zA-Z0-9.-]|$)/;
const NAMED_TUNNEL_CONNECTED_RE = /Registered tunnel connection/i;
const VALID_TUNNEL_PROTOCOLS = new Set(['auto', 'quic', 'http2']);
const failedSpawnChildren = new WeakSet();

function parseTunnelProtocol(raw, sourceLabel) {
  const value = String(raw ?? '').trim().toLowerCase();
  if (!VALID_TUNNEL_PROTOCOLS.has(value)) {
    throw new Error(`Invalid value for ${sourceLabel}: "${raw ?? ''}". Expected one of: auto, quic, http2.`);
  }
  return value;
}

function computeTunnelBackoffMs(attempt, baseMs = DEFAULT_BACKOFF_BASE_MS, maxMs = DEFAULT_BACKOFF_MAX_MS) {
  const n = Math.max(1, Number(attempt) || 1);
  return Math.min(maxMs, baseMs * (2 ** (n - 1)));
}

function parseNonNegativeInt(raw, sourceLabel) {
  const text = String(raw ?? '').trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`Invalid value for ${sourceLabel}: "${raw ?? ''}". Expected a non-negative integer.`);
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid value for ${sourceLabel}: "${raw ?? ''}". Expected a non-negative integer.`);
  }
  return value;
}

function parseTunnelCliOptions(argv = [], env = process.env) {
  let cliHealthIntervalRaw = null;
  let cliProtocolRaw = null;
  let disableHealthCheck = false;
  let endOfFlags = false;
  const positionalArgs = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i]);
    if (endOfFlags) {
      positionalArgs.push(arg);
      continue;
    }
    if (arg === '--') {
      endOfFlags = true;
      continue;
    }
    if (arg === '--no-tunnel-health-check') {
      disableHealthCheck = true;
    } else if (arg === '--tunnel-health-interval') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --tunnel-health-interval. Expected seconds (0 to disable).');
      }
      cliHealthIntervalRaw = argv[++i];
      disableHealthCheck = false;
    } else if (arg.startsWith('--tunnel-health-interval=')) {
      cliHealthIntervalRaw = arg.slice('--tunnel-health-interval='.length);
      if (!cliHealthIntervalRaw) {
        throw new Error('Missing value for --tunnel-health-interval. Expected seconds (0 to disable).');
      }
      disableHealthCheck = false;
    } else if (arg === '--tunnel-protocol') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --tunnel-protocol. Expected one of: auto, quic, http2.');
      }
      cliProtocolRaw = argv[++i];
    } else if (arg.startsWith('--tunnel-protocol=')) {
      cliProtocolRaw = arg.slice('--tunnel-protocol='.length);
      if (!cliProtocolRaw) {
        throw new Error('Missing value for --tunnel-protocol. Expected one of: auto, quic, http2.');
      }
    } else if (!arg.startsWith('-')) {
      positionalArgs.push(arg);
    }
  }

  let tunnelHealthIntervalMs = DEFAULT_HEALTH_CHECK_INTERVAL_MS;
  if (disableHealthCheck) {
    tunnelHealthIntervalMs = 0;
  } else if (cliHealthIntervalRaw !== null) {
    const seconds = parseNonNegativeInt(cliHealthIntervalRaw, '--tunnel-health-interval');
    if (seconds > MAX_HEALTH_INTERVAL_SEC) {
      throw new Error(`Invalid value for --tunnel-health-interval: must not exceed ${MAX_HEALTH_INTERVAL_SEC} seconds.`);
    }
    tunnelHealthIntervalMs = seconds * 1000;
  } else if (env && env.BRIDGE_TUNNEL_HEALTH_INTERVAL_MS !== undefined && String(env.BRIDGE_TUNNEL_HEALTH_INTERVAL_MS).trim() !== '') {
    const ms = parseNonNegativeInt(env.BRIDGE_TUNNEL_HEALTH_INTERVAL_MS, 'BRIDGE_TUNNEL_HEALTH_INTERVAL_MS');
    if (ms > MAX_TIMER_DELAY_MS) {
      throw new Error(`Invalid value for BRIDGE_TUNNEL_HEALTH_INTERVAL_MS: must not exceed ${MAX_TIMER_DELAY_MS} ms.`);
    }
    tunnelHealthIntervalMs = ms;
  }

  let tunnelProtocol = '';
  if (cliProtocolRaw !== null) {
    tunnelProtocol = parseTunnelProtocol(cliProtocolRaw, '--tunnel-protocol');
  } else if (env && env.BRIDGE_TUNNEL_PROTOCOL !== undefined && String(env.BRIDGE_TUNNEL_PROTOCOL).trim() !== '') {
    tunnelProtocol = parseTunnelProtocol(env.BRIDGE_TUNNEL_PROTOCOL, 'BRIDGE_TUNNEL_PROTOCOL');
  }

  return {
    tunnelHealthIntervalMs,
    tunnelProtocol,
    positionalArgs
  };
}

function isProcessExited(child) {
  return !child ||
    failedSpawnChildren.has(child) ||
    !child.pid ||
    child.exitCode !== null ||
    (child.signalCode !== null && child.signalCode !== undefined);
}

function defaultKillTree(child, execSyncFn = defaultExecSync) {
  if (isProcessExited(child) || !child.pid) return;
  try {
    if (process.platform === 'win32') {
      execSyncFn(`taskkill /PID ${child.pid} /T /F`, { stdio: 'ignore', windowsHide: true });
    } else {
      child.kill('SIGTERM');
    }
  } catch (e) {
    try { child.kill(); } catch (err) {}
  }
}

function buildTunnelSpawnSpec({
  cloudflaredBin,
  useNamedTunnel = false,
  tunnelToken = '',
  tunnelProtocol = '',
  connectHost = '127.0.0.1',
  bridgePort = 3000,
  formatHostPort = (host, port) => `${host}:${port}`,
  env = process.env
}) {
  // Do not let an unrelated TUNNEL_TOKEN from the machine leak into Bridge's tunnel.
  const tunnelEnv = { ...env };
  delete tunnelEnv.TUNNEL_TOKEN;
  delete tunnelEnv.TUNNEL_TOKEN_FILE;

  const protocolArgs = tunnelProtocol ? ['--protocol', tunnelProtocol] : [];

  if (useNamedTunnel) {
    tunnelEnv.TUNNEL_TOKEN = tunnelToken;
    return {
      bin: cloudflaredBin,
      args: ['tunnel', '--no-autoupdate', ...protocolArgs, 'run'],
      env: tunnelEnv
    };
  }

  return {
    bin: cloudflaredBin,
    args: ['tunnel', '--no-autoupdate', ...protocolArgs, '--url', `http://${formatHostPort(connectHost, bridgePort)}`],
    env: tunnelEnv
  };
}

function probeJsonStatus(urlStr, { headers = {}, timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS, signal, getHttp = http.get, getHttps = https.get } = {}) {
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch (error) {
      resolve({ ok: false, statusCode: 0, authRejected: false, error: `Invalid probe URL: ${error.message}` });
      return;
    }

    const getter = parsed.protocol === 'http:' ? getHttp : parsed.protocol === 'https:' ? getHttps : null;
    if (!getter) {
      resolve({ ok: false, statusCode: 0, authRejected: false, error: `Unsupported protocol: ${parsed.protocol}` });
      return;
    }

    if (signal && signal.aborted) {
      resolve({ ok: false, statusCode: 0, authRejected: false, aborted: true, error: 'Probe aborted' });
      return;
    }

    let settled = false;
    let req = null;
    let timer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
      resolve(result);
    };

    const onAbort = () => {
      if (req && !req.destroyed && typeof req.destroy === 'function') {
        req.destroy();
      }
      finish({ ok: false, statusCode: 0, authRejected: false, aborted: true, error: 'Probe aborted' });
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      req = getter(parsed, { headers, agent: false }, (res) => {
        const statusCode = res.statusCode || 0;
        let body = '';
        if (typeof res.setEncoding === 'function') res.setEncoding('utf8');
        res.on('data', (chunk) => {
          if (body.length < 8192) body += chunk;
        });
        res.on('error', (error) => {
          finish({ ok: false, statusCode, authRejected: false, error: error.message });
        });
        res.on('end', () => {
          if (statusCode === 401 || statusCode === 403) {
            finish({ ok: false, statusCode, authRejected: true, error: `HTTP ${statusCode}` });
            return;
          }
          if (statusCode !== 200) {
            finish({ ok: false, statusCode, authRejected: false, error: `HTTP ${statusCode}` });
            return;
          }
          try {
            const json = JSON.parse(body);
            if (json && json.status === 'online') {
              finish({ ok: true, statusCode, authRejected: false, data: json });
            } else {
              finish({ ok: false, statusCode, authRejected: false, error: 'Unexpected status payload' });
            }
          } catch (error) {
            finish({ ok: false, statusCode, authRejected: false, error: 'Invalid JSON response' });
          }
        });
      });
    } catch (error) {
      finish({ ok: false, statusCode: 0, authRejected: false, error: error.message });
      return;
    }

    timer = setTimeout(() => {
      if (req && !req.destroyed && typeof req.destroy === 'function') {
        req.destroy(new Error(`Timed out after ${timeoutMs}ms`));
      }
      finish({ ok: false, statusCode: 0, authRejected: false, error: `Timed out after ${timeoutMs}ms` });
    }, Math.max(1, timeoutMs));
    if (typeof timer.unref === 'function') timer.unref();

    req.on('error', (error) => {
      finish({ ok: false, statusCode: 0, authRejected: false, error: error.message });
    });
  });
}

function createTunnelManager(options = {}) {
  const {
    getCloudflaredBin,
    useNamedTunnel = false,
    tunnelToken = '',
    tunnelProtocol = '',
    fixedPublicUrl = '',
    getConnectHost = () => '127.0.0.1',
    getTunnelTargetHost = getConnectHost,
    getPort = () => 3000,
    getAuthToken = () => '',
    isServerOnline = () => true,
    formatHostPort = (host, port) => `${host}:${port}`,
    healthCheckIntervalMs = DEFAULT_HEALTH_CHECK_INTERVAL_MS,
    healthGraceMs = DEFAULT_HEALTH_GRACE_MS,
    healthConfirmDelayMs = DEFAULT_HEALTH_CONFIRM_DELAY_MS,
    healthFailureThreshold = DEFAULT_HEALTH_FAILURE_THRESHOLD,
    healthTimeoutMs = DEFAULT_HEALTH_TIMEOUT_MS,
    localHealthTimeoutMs = DEFAULT_LOCAL_HEALTH_TIMEOUT_MS,
    allocationTimeoutMs = DEFAULT_ALLOCATION_TIMEOUT_MS,
    stopTimeoutMs = DEFAULT_STOP_TIMEOUT_MS,
    backoffBaseMs = DEFAULT_BACKOFF_BASE_MS,
    backoffMaxMs = DEFAULT_BACKOFF_MAX_MS,
    healthyResetMs = DEFAULT_HEALTHY_RESET_MS,
    namedTunnelReadyDelayMs = DEFAULT_NAMED_TUNNEL_READY_DELAY_MS,
    spawn = defaultSpawn,
    killTree = defaultKillTree,
    probeUrl = probeJsonStatus,
    now = () => Date.now(),
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
    env = process.env,
    onStateChange = () => {},
    onTunnelReady = () => {},
    onTunnelDown = () => {},
    onLog = () => {}
  } = options;

  let status = 'idle'; // idle | starting | online | reconnecting | down
  let url = useNamedTunnel ? fixedPublicUrl : '';
  let activeProcess = null;
  let currentGeneration = 0;
  let transitionSeq = 0;
  let activeStopPromise = null;
  let restarts = 0;
  let healthySince = 0;
  let urlCapturedAt = 0;
  let lastReason = '';
  let lastError = '';
  let healthFailures = 0;
  let probeInFlight = false;
  let probeAbortController = null;
  let shuttingDown = false;
  let notifiedDownForEpisode = false;
  let episodePreviousUrl = '';

  let restartTimer = null;
  let allocationTimer = null;
  let namedReadyTimer = null;
  let healthTimer = null;

  function clampTimerDelay(delayMs) {
    const n = Number(delayMs);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.min(MAX_TIMER_DELAY_MS, Math.floor(n));
  }

  function scheduleTimer(fn, delayMs) {
    const timer = setTimeoutFn(fn, clampTimerDelay(delayMs));
    if (timer && typeof timer.unref === 'function') timer.unref();
    return timer;
  }

  function clearTimer(timer) {
    if (timer) clearTimeoutFn(timer);
    return null;
  }

  function clearAllTimers() {
    restartTimer = clearTimer(restartTimer);
    allocationTimer = clearTimer(allocationTimer);
    namedReadyTimer = clearTimer(namedReadyTimer);
    healthTimer = clearTimer(healthTimer);
  }

  function abortActiveProbe() {
    if (probeAbortController) {
      try { probeAbortController.abort(); } catch (e) {}
      probeAbortController = null;
    }
    probeInFlight = false;
  }

  function getState() {
    return {
      status,
      url,
      alive: !isProcessExited(activeProcess),
      useNamedTunnel,
      restarts,
      healthFailures,
      lastReason,
      lastError
    };
  }

  function emitState() {
    onStateChange(getState());
  }

  function effectiveHealthIntervalMs() {
    if (useNamedTunnel) return 0;
    const val = Number(healthCheckIntervalMs);
    return Number.isFinite(val) && val > 0 ? Math.min(MAX_TIMER_DELAY_MS, val) : 0;
  }

  function scheduleNextHealthCheck(delayMs) {
    healthTimer = clearTimer(healthTimer);
    if (shuttingDown || status !== 'online' || !url) return;
    const interval = effectiveHealthIntervalMs();
    if (interval <= 0) return;

    const sinceCapture = urlCapturedAt > 0 ? Math.max(0, now() - urlCapturedAt) : healthGraceMs;
    const minGraceWait = Math.max(0, healthGraceMs - sinceCapture);
    const waitMs = Math.max(delayMs !== undefined ? delayMs : interval, minGraceWait);
    const gen = currentGeneration;

    healthTimer = scheduleTimer(() => {
      healthTimer = null;
      if (shuttingDown || gen !== currentGeneration) return;
      void runHealthCheckNow().catch((err) => {
        onLog(`Tunnel health check error: ${err && err.message ? err.message : String(err)}`);
      });
    }, waitMs);
  }

  async function runHealthCheckNow() {
    const interval = effectiveHealthIntervalMs();
    if (shuttingDown || interval <= 0) return { skipped: true, reason: 'disabled' };
    if (status !== 'online' || !url) return { skipped: true, reason: 'not-online' };
    if (probeInFlight) return { skipped: true, reason: 'in-flight' };
    if (!isServerOnline()) {
      scheduleNextHealthCheck(interval);
      return { skipped: true, reason: 'server-offline' };
    }

    const gen = currentGeneration;
    const targetUrl = url;
    const token = getAuthToken();
    const probeHeaders = {
      'X-Bridge-Health-Probe': '1'
    };
    if (token) probeHeaders.Authorization = `Bearer ${token}`;

    probeInFlight = true;
    const controller = new AbortController();
    probeAbortController = controller;

    try {
      const remoteResult = await probeUrl(`${targetUrl}/api/status`, {
        headers: probeHeaders,
        timeoutMs: healthTimeoutMs,
        signal: controller.signal
      });

      if (shuttingDown || gen !== currentGeneration || remoteResult.aborted) {
        return { skipped: true, reason: 'stale' };
      }

      if (remoteResult.ok) {
        healthFailures = 0;
        if (healthySince && now() - healthySince >= healthyResetMs) {
          restarts = 0;
        }
        scheduleNextHealthCheck(interval);
        return { ok: true };
      }

      if (remoteResult.authRejected) {
        onLog(`Tunnel health probe got HTTP ${remoteResult.statusCode}; check auth token.`);
        healthFailures = 0;
        scheduleNextHealthCheck(interval);
        return { ok: false, authRejected: true };
      }

      // Re-check local server before blaming the tunnel.
      if (!isServerOnline()) {
        scheduleNextHealthCheck(interval);
        return { skipped: true, reason: 'server-offline' };
      }

      const localUrl = `http://${formatHostPort(getConnectHost(), getPort())}/api/status`;
      const localResult = await probeUrl(localUrl, {
        headers: probeHeaders,
        timeoutMs: localHealthTimeoutMs,
        signal: controller.signal
      });

      if (shuttingDown || gen !== currentGeneration || localResult.aborted) {
        return { skipped: true, reason: 'stale' };
      }

      if (!localResult.ok) {
        onLog(`Tunnel health probe skipped: local MCP server is not responding (${localResult.error || localResult.statusCode}).`);
        scheduleNextHealthCheck(interval);
        return { skipped: true, reason: 'local-unhealthy' };
      }

      healthFailures += 1;
      const detail = remoteResult.error || `HTTP ${remoteResult.statusCode}`;
      if (healthFailures < healthFailureThreshold) {
        onLog(`Public tunnel probe failed (${detail}); confirming shortly...`);
        scheduleNextHealthCheck(Math.min(interval, healthConfirmDelayMs));
        return { ok: false, retrying: true, detail };
      }

      const failReason = `Public link failed health check (${detail})`;
      lastError = detail;
      onLog(`${failReason}; provisioning a new tunnel...`);
      void regenerate({ reason: 'health-check', previousUrl: targetUrl, detail: failReason }).catch((err) => {
        onLog(`Tunnel recovery error: ${err && err.message ? err.message : String(err)}`);
      });
      return { ok: false, triggeredRecovery: true, detail };
    } finally {
      if (probeAbortController === controller) {
        probeAbortController = null;
        probeInFlight = false;
      }
    }
  }

  function stopCurrentProcess() {
    if (activeStopPromise) return activeStopPromise;
    const proc = activeProcess;
    activeProcess = null;
    if (isProcessExited(proc)) {
      return Promise.resolve();
    }

    activeStopPromise = new Promise((resolve) => {
      let finished = false;
      let forceTimer = null;

      const done = () => {
        if (finished) return;
        finished = true;
        forceTimer = clearTimer(forceTimer);
        if (typeof proc.removeListener === 'function') {
          proc.removeListener('exit', done);
          proc.removeListener('close', done);
          proc.removeListener('error', done);
        }
        activeStopPromise = null;
        resolve();
      };

      proc.once('exit', done);
      proc.once('close', done);
      proc.once('error', done);
      killTree(proc);

      if (isProcessExited(proc)) {
        done();
        return;
      }

      forceTimer = scheduleTimer(() => {
        if (!isProcessExited(proc)) {
          try { proc.kill('SIGKILL'); } catch (e) {}
        }
        done();
      }, stopTimeoutMs);
    });

    return activeStopPromise;
  }

  function scheduleBackoffRetry(reasonLabel, isRecovery) {
    if (shuttingDown) return;
    restartTimer = clearTimer(restartTimer);
    restarts += 1;
    const delay = computeTunnelBackoffMs(restarts, backoffBaseMs, backoffMaxMs);
    status = 'reconnecting';
    lastReason = reasonLabel;
    emitState();
    onLog(`Tunnel ${reasonLabel}; retrying in ${Math.round(delay / 100) / 10}s...`);
    const scheduledSeq = transitionSeq;
    restartTimer = scheduleTimer(() => {
      restartTimer = null;
      if (shuttingDown || scheduledSeq !== transitionSeq) return;
      spawnAttempt({ reason: 'backoff-retry', isManual: false, isRecovery });
    }, delay);
  }

  function handleTunnelOutage(previousUrl, reasonText, extra = {}) {
    if (!notifiedDownForEpisode) {
      notifiedDownForEpisode = true;
      episodePreviousUrl = previousUrl || episodePreviousUrl;
      onTunnelDown({
        previousUrl: episodePreviousUrl,
        reason: reasonText,
        ...extra
      });
    }
  }

  function spawnAttempt({ reason = 'initial', isManual = false, isRecovery = false } = {}) {
    if (shuttingDown) return;
    clearAllTimers();
    abortActiveProbe();

    const gen = ++currentGeneration;
    const bin = typeof getCloudflaredBin === 'function' ? getCloudflaredBin() : getCloudflaredBin;
    const spec = buildTunnelSpawnSpec({
      cloudflaredBin: bin,
      useNamedTunnel,
      tunnelToken,
      tunnelProtocol,
      connectHost: getTunnelTargetHost(),
      bridgePort: getPort(),
      formatHostPort,
      env
    });

    if (!useNamedTunnel) {
      url = '';
    } else {
      url = fixedPublicUrl;
    }

    healthFailures = 0;
    lastReason = reason;
    lastError = '';
    status = reason === 'initial' ? 'starting' : 'reconnecting';
    emitState();

    let child;
    try {
      child = spawn(spec.bin, spec.args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: spec.env
      });
    } catch (err) {
      lastError = err.message;
      onLog(`Could not start cloudflared: ${err.message}`);
      if (isRecovery || notifiedDownForEpisode) {
        handleTunnelOutage(episodePreviousUrl, `Failed to start cloudflared (${err.message})`);
      } else {
        status = 'down';
        emitState();
      }
      scheduleBackoffRetry(`failed to start (${err.message})`, true);
      return;
    }

    activeProcess = child;
    let readyForAttempt = false;

    const markReady = (resolvedUrl) => {
      if (shuttingDown || gen !== currentGeneration || readyForAttempt) return;
      readyForAttempt = true;
      allocationTimer = clearTimer(allocationTimer);
      namedReadyTimer = clearTimer(namedReadyTimer);
      const recoveryEpisode = isRecovery || notifiedDownForEpisode;
      const prevUrl = episodePreviousUrl;
      notifiedDownForEpisode = false;
      episodePreviousUrl = '';
      url = resolvedUrl;
      status = 'online';
      healthySince = now();
      urlCapturedAt = now();
      healthFailures = 0;
      lastError = '';
      emitState();
      onTunnelReady({
        url: resolvedUrl,
        previousUrl: prevUrl,
        reason,
        isManual,
        isRecovery: recoveryEpisode
      });
      scheduleNextHealthCheck();
    };

    const matchReadyLine = (text) => {
      if (readyForAttempt) return;
      if (useNamedTunnel) {
        if (NAMED_TUNNEL_CONNECTED_RE.test(text)) {
          markReady(fixedPublicUrl);
        }
      } else if (!url) {
        const m = text.match(TRYCLOUDFLARE_URL_RE);
        if (m) markReady(m[0]);
      }
    };

    const createStreamHandler = () => {
      let lineBuf = '';
      const onData = (chunk) => {
        if (shuttingDown || gen !== currentGeneration) return;
        const text = String(chunk);
        lineBuf += text;
        if (lineBuf.length > 16384) {
          lineBuf = lineBuf.slice(-8192);
        }

        const lines = lineBuf.split(/\r?\n/);
        lineBuf = lines.pop() || '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (trimmed) onLog(`cloudflared ${trimmed}`);
          matchReadyLine(line);
        }

        // Also match if the URL or registration token arrived before a newline.
        if (!readyForAttempt && lineBuf) {
          matchReadyLine(lineBuf);
        }
      };
      const onEnd = () => {
        if (shuttingDown || gen !== currentGeneration) return;
        const trimmed = lineBuf.trim();
        lineBuf = '';
        if (!trimmed) return;
        onLog(`cloudflared ${trimmed}`);
        matchReadyLine(trimmed);
      };
      return { onData, onEnd };
    };

    if (child.stdout) {
      const h = createStreamHandler();
      child.stdout.on('data', h.onData);
      child.stdout.on('end', h.onEnd);
    }
    if (child.stderr) {
      const h = createStreamHandler();
      child.stderr.on('data', h.onData);
      child.stderr.on('end', h.onEnd);
    }

    child.on('error', (err) => {
      failedSpawnChildren.add(child);
      if (shuttingDown || gen !== currentGeneration) return;
      currentGeneration += 1; // ignore any late 'exit' or stream events from this failed child
      allocationTimer = clearTimer(allocationTimer);
      namedReadyTimer = clearTimer(namedReadyTimer);
      healthTimer = clearTimer(healthTimer);
      abortActiveProbe();
      if (activeProcess === child) activeProcess = null;

      const wasOnline = status === 'online';
      const prevUrl = url;
      if (!useNamedTunnel) url = '';

      if (wasOnline && healthySince && now() - healthySince >= healthyResetMs) {
        restarts = 0;
      }

      const errMsg = err && err.message ? err.message : String(err || 'spawn error');
      const errDesc = `error (${err && err.code ? err.code : errMsg})`;
      lastError = errMsg;
      onLog(`cloudflared error: ${errMsg}`);
      if (wasOnline || isRecovery || notifiedDownForEpisode) {
        handleTunnelOutage(prevUrl, `cloudflared ${errDesc}`, { error: err });
      }
      scheduleBackoffRetry(errDesc, wasOnline || isRecovery || notifiedDownForEpisode);
    });

    child.on('exit', (code, signal) => {
      if (shuttingDown || gen !== currentGeneration) return;
      allocationTimer = clearTimer(allocationTimer);
      namedReadyTimer = clearTimer(namedReadyTimer);
      healthTimer = clearTimer(healthTimer);
      abortActiveProbe();
      if (activeProcess === child) activeProcess = null;

      const wasOnline = status === 'online';
      const prevUrl = url;
      if (!useNamedTunnel) url = '';

      if (wasOnline && healthySince && now() - healthySince >= healthyResetMs) {
        restarts = 0;
      }

      const exitDesc = `exited (${code ?? signal ?? 'unknown'})`;
      lastError = exitDesc;
      if (wasOnline || notifiedDownForEpisode) {
        handleTunnelOutage(prevUrl, `cloudflared ${exitDesc}`, { code, signal });
      }
      scheduleBackoffRetry(exitDesc, wasOnline || isRecovery || notifiedDownForEpisode);
    });

    if (useNamedTunnel) {
      if (namedTunnelReadyDelayMs !== null && namedTunnelReadyDelayMs !== false && Number.isFinite(namedTunnelReadyDelayMs)) {
        namedReadyTimer = scheduleTimer(() => {
          namedReadyTimer = null;
          if (shuttingDown || gen !== currentGeneration || isProcessExited(child)) return;
          markReady(fixedPublicUrl);
        }, namedTunnelReadyDelayMs);
      }
    } else if (allocationTimeoutMs > 0) {
      allocationTimer = scheduleTimer(() => {
        allocationTimer = null;
        if (shuttingDown || gen !== currentGeneration || url) return;
        const timeoutMsg = `Timed out waiting for trycloudflare.com URL after ${Math.round(allocationTimeoutMs / 1000)}s`;
        lastError = timeoutMsg;
        onLog(timeoutMsg);
        currentGeneration += 1; // ignore exit from the hung process we are about to kill
        void stopCurrentProcess()
          .then(() => {
            if (shuttingDown || gen + 1 !== currentGeneration) return;
            if (notifiedDownForEpisode || isRecovery) {
              handleTunnelOutage(episodePreviousUrl, timeoutMsg);
            }
            scheduleBackoffRetry('URL allocation timed out', isRecovery || notifiedDownForEpisode);
          })
          .catch((err) => {
            onLog(`Tunnel timeout cleanup error: ${err && err.message ? err.message : String(err)}`);
          });
      }, allocationTimeoutMs);
    }
  }

  function start() {
    if (shuttingDown) return;
    transitionSeq += 1;
    restarts = 0;
    notifiedDownForEpisode = false;
    episodePreviousUrl = '';
    spawnAttempt({ reason: 'initial', isManual: false, isRecovery: false });
  }

  async function regenerate({ reason = 'manual', previousUrl, detail } = {}) {
    if (shuttingDown) return;
    const isManual = reason === 'manual';

    if (!isManual && activeStopPromise) {
      return activeStopPromise;
    }

    const seq = ++transitionSeq;
    clearAllTimers();
    abortActiveProbe();

    const prevUrl = previousUrl || url || episodePreviousUrl;
    const hadOutage = reason === 'health-check' || notifiedDownForEpisode || status !== 'online';

    if (isManual) {
      restarts = 0;
      lastError = '';
    }

    if (reason === 'health-check') {
      handleTunnelOutage(prevUrl, detail || 'Public link failed health check');
    }

    if (!useNamedTunnel) {
      url = '';
    }
    status = 'reconnecting';
    lastReason = reason;
    currentGeneration += 1; // ignore events from the process we're replacing
    emitState();

    await stopCurrentProcess();
    if (shuttingDown || seq !== transitionSeq) return;

    spawnAttempt({
      reason,
      isManual,
      isRecovery: hadOutage
    });
  }

  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    transitionSeq += 1;
    currentGeneration += 1;
    clearAllTimers();
    abortActiveProbe();
    await stopCurrentProcess();
  }

  return {
    start,
    regenerate,
    shutdown,
    runHealthCheckNow,
    getState
  };
}

module.exports = {
  DEFAULT_HEALTH_CHECK_INTERVAL_MS,
  DEFAULT_HEALTH_GRACE_MS,
  DEFAULT_HEALTH_CONFIRM_DELAY_MS,
  DEFAULT_HEALTH_TIMEOUT_MS,
  DEFAULT_LOCAL_HEALTH_TIMEOUT_MS,
  DEFAULT_HEALTH_FAILURE_THRESHOLD,
  DEFAULT_ALLOCATION_TIMEOUT_MS,
  DEFAULT_STOP_TIMEOUT_MS,
  DEFAULT_BACKOFF_BASE_MS,
  DEFAULT_BACKOFF_MAX_MS,
  DEFAULT_HEALTHY_RESET_MS,
  DEFAULT_NAMED_TUNNEL_READY_DELAY_MS,
  MAX_TIMER_DELAY_MS,
  MAX_HEALTH_INTERVAL_SEC,
  TRYCLOUDFLARE_URL_RE,
  NAMED_TUNNEL_CONNECTED_RE,
  VALID_TUNNEL_PROTOCOLS,
  computeTunnelBackoffMs,
  parseTunnelProtocol,
  parseTunnelCliOptions,
  buildTunnelSpawnSpec,
  probeJsonStatus,
  createTunnelManager
};
