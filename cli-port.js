'use strict';

const {
  DEFAULT_HEALTH_CHECK_INTERVAL_MS,
  MAX_TIMER_DELAY_MS,
  MAX_HEALTH_INTERVAL_SEC,
  parseNonNegativeInt
} = require('./tunnel-manager');

const DEFAULT_PORT = 3000;
const FALLBACK_PORT_COUNT = 20;
const MAX_PORT = 65535;

/**
 * Validate and parse a TCP port string/number in the range 1..65535.
 */
function parsePortValue(raw, sourceLabel = '--port') {
  const text = String(raw ?? '').trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`Invalid port for ${sourceLabel}: "${raw ?? ''}". Expected an integer between 1 and 65535.`);
  }
  const port = Number(text);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port for ${sourceLabel}: "${raw ?? ''}". Expected an integer between 1 and 65535.`);
  }
  return port;
}

/**
 * Parse Bridge CLI arguments and environment variables without side effects.
 */
function parseCliArgs(argv = [], env = process.env) {
  let cliPortRaw = null;
  let cliPortSource = '--port';
  let cliHealthIntervalRaw = null;
  let disableHealthCheck = false;
  let mode = '';
  let skipAnimation = false;
  let isLaunchFromBat = false;
  let showHelp = false;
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

    if (arg === '--help' || arg === '-h') {
      showHelp = true;
    } else if (arg === '--launch') {
      isLaunchFromBat = true;
    } else if (arg === '--no-animation' || arg === '--fast') {
      skipAnimation = true;
    } else if (arg === '--port' || arg === '-p') {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for ${arg}. Expected an integer between 1 and 65535.`);
      }
      cliPortRaw = argv[++i];
      cliPortSource = arg;
    } else if (arg.startsWith('--port=') || arg.startsWith('-p=')) {
      const eqIdx = arg.indexOf('=');
      cliPortSource = arg.slice(0, eqIdx);
      cliPortRaw = arg.slice(eqIdx + 1);
      if (!cliPortRaw) {
        throw new Error(`Missing value for ${cliPortSource}. Expected an integer between 1 and 65535.`);
      }
    } else if (/^-p\d+$/.test(arg)) {
      cliPortSource = '-p';
      cliPortRaw = arg.slice(2);
    } else if (arg === '--mode') {
      if (i + 1 < argv.length) {
        mode = String(argv[++i]);
      }
    } else if (arg.startsWith('--mode=')) {
      mode = arg.slice('--mode='.length);
    } else if (arg === '--no-tunnel-health-check') {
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
    } else if (arg.startsWith('-')) {
      // Ignore unrecognized flags without consuming positional arguments.
    } else {
      positionalArgs.push(arg);
    }
  }

  let port = DEFAULT_PORT;
  let explicitPort = false;
  let tunnelHealthIntervalMs = DEFAULT_HEALTH_CHECK_INTERVAL_MS;
  if (!showHelp) {
    if (cliPortRaw !== null) {
      port = parsePortValue(cliPortRaw, cliPortSource);
      explicitPort = true;
    } else if (env && env.BRIDGE_PORT !== undefined && String(env.BRIDGE_PORT).trim() !== '') {
      port = parsePortValue(env.BRIDGE_PORT, 'BRIDGE_PORT');
      explicitPort = true;
    }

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
  }

  const subcommand = positionalArgs[0] ? positionalArgs[0].toLowerCase() : '';
  const projectArg = positionalArgs[0] && subcommand !== 'setup' && subcommand !== 'rotate-token'
    ? positionalArgs[0]
    : null;

  return {
    port,
    explicitPort,
    tunnelHealthIntervalMs,
    mode,
    skipAnimation,
    isLaunchFromBat,
    showHelp,
    positionalArgs,
    subcommand,
    projectArg
  };
}

/**
 * Format CLI usage text for `--help` / `-h`.
 */
function formatCliHelp(version = '') {
  const header = version ? `Bridge v${version}` : 'Bridge';
  return [
    `${header} — Universal Local-to-Web AI Coding Harness`,
    '',
    'Usage:',
    '  bridge [folder] [options]',
    '  bridge setup [--port <port>]',
    '  bridge rotate-token',
    '',
    'Options:',
    '  -p, --port <port>                 Local MCP HTTP port (1-65535, default: 3000; fails if busy)',
    '      --mode=<mode>                 Approval mode: turbo, review, default, auto',
    '      --tunnel-health-interval <s>  Quick tunnel probe interval in seconds (default: 30, 0=off)',
    '      --no-tunnel-health-check      Disable periodic quick tunnel health probes',
    '      --fast                        Skip startup crossing animation (alias: --no-animation)',
    '  -h, --help                        Show this help message and exit',
    '',
    'Environment:',
    '  BRIDGE_PORT                       Default local MCP port (overridden by --port / -p)',
    '  BRIDGE_TOKEN                      Custom Bearer authentication token',
    '  BRIDGE_HOST                       Bind host for local MCP server (default: 127.0.0.1)',
    '  BRIDGE_TUNNEL_HEALTH_INTERVAL_MS  Quick tunnel probe interval in ms (default: 30000, 0=off)',
    ''
  ].join('\n');
}

/**
 * Resolve listen and local-client connect hosts from BRIDGE_HOST without altering defaults.
 */
function resolveBridgeHosts(env = process.env) {
  const configured = env && typeof env.BRIDGE_HOST === 'string' ? env.BRIDGE_HOST.trim() : '';
  const listenHost = configured || '127.0.0.1';
  const connectHost = listenHost === '0.0.0.0'
    ? '127.0.0.1'
    : listenHost === '::'
      ? '::1'
      : listenHost;
  return {
    configured,
    listenHost,
    connectHost
  };
}

/**
 * Format host:port, wrapping IPv6 addresses in brackets.
 */
function formatHostPort(host, port) {
  const value = String(host || '127.0.0.1').trim() || '127.0.0.1';
  const formattedHost = value.includes(':') && !value.startsWith('[') ? `[${value}]` : value;
  return `${formattedHost}:${port}`;
}

/**
 * Choose a listening port for Bridge.
 * Explicit ports (via --port / -p / BRIDGE_PORT) and named tunnels are strict and fail if busy;
 * default quick-tunnel runs fall back across basePort+1..basePort+20 when basePort is busy.
 */
async function choosePort({
  basePort = DEFAULT_PORT,
  explicitPort = false,
  useNamedTunnel = false,
  isPortFree,
  freePort,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
}) {
  if (await isPortFree(basePort)) {
    return { port: basePort, reason: 'ok', otherBridge: null, checkedPort: basePort };
  }

  const result = freePort(basePort) || { free: false, otherBridge: null };
  if (result.free) {
    // A stale Bridge server was stopped: give the OS a moment to release the port.
    for (let i = 0; i < 20 && !(await isPortFree(basePort)); i++) {
      await sleep(100);
    }
    return { port: basePort, reason: 'ok', otherBridge: null, checkedPort: basePort };
  }

  if (explicitPort || useNamedTunnel) {
    return {
      port: null,
      reason: result.otherBridge ? 'other-bridge' : 'busy',
      otherBridge: result.otherBridge || null,
      checkedPort: basePort
    };
  }

  const maxFallbackPort = Math.min(MAX_PORT, basePort + FALLBACK_PORT_COUNT);
  for (let p = basePort + 1; p <= maxFallbackPort; p++) {
    if (await isPortFree(p)) {
      return { port: p, reason: 'ok', otherBridge: null, checkedPort: basePort };
    }
  }

  return {
    port: null,
    reason: 'exhausted',
    otherBridge: result.otherBridge || null,
    checkedPort: basePort
  };
}

module.exports = {
  DEFAULT_PORT,
  FALLBACK_PORT_COUNT,
  parsePortValue,
  parseCliArgs,
  formatCliHelp,
  resolveBridgeHosts,
  formatHostPort,
  choosePort
};
