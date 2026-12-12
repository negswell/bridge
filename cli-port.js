'use strict';

const DEFAULT_PORT = 3000;
const FALLBACK_PORT_COUNT = 20;
const MAX_PORT = 65535;
const VALID_MODES = new Set(['turbo', 'review', 'default', 'auto']);
const SERVER_FLAG_NAMES = new Set(['--disable-shell', '--all-tools', '--read-only', '--allow-env']);

function createCliError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/**
 * Validate and parse a TCP port string/number in the range 1..65535.
 */
function parsePortValue(raw, sourceLabel = '--port') {
  const text = String(raw ?? '').trim();
  if (!/^\d+$/.test(text)) {
    throw createCliError('INVALID_PORT', `Invalid port for ${sourceLabel}: "${raw ?? ''}". Expected an integer between 1 and 65535.`);
  }
  const port = Number(text);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw createCliError('INVALID_PORT', `Invalid port for ${sourceLabel}: "${raw ?? ''}". Expected an integer between 1 and 65535.`);
  }
  return port;
}

function parseNonNegativeBudget(raw, sourceLabel = '--context-budget') {
  const text = String(raw ?? '').trim();
  if (!/^\d+$/.test(text)) {
    throw createCliError('INVALID_OPTION', `Invalid value for ${sourceLabel}: "${raw ?? ''}". Expected a non-negative integer.`);
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw createCliError('INVALID_OPTION', `Invalid value for ${sourceLabel}: "${raw ?? ''}". Expected a non-negative integer.`);
  }
  return value;
}

/**
 * Parse Bridge CLI arguments and environment variables without side effects.
 */
function parseCliArgs(argv = [], env = process.env) {
  let cliPortRaw = null;
  let cliPortSource = '--port';
  let mode = '';
  let skipAnimation = false;
  let isLaunchFromBat = false;
  let quickTunnel = false;
  let showHelp = false;
  let endOfFlags = false;
  const positionalArgs = [];
  const serverArgs = [];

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
    } else if (arg === '--quick' || arg === '--no-named-tunnel') {
      quickTunnel = true;
    } else if (arg === '--port' || arg === '-p') {
      if (i + 1 >= argv.length) {
        throw createCliError('INVALID_PORT', `Missing value for ${arg}. Expected an integer between 1 and 65535.`);
      }
      cliPortRaw = argv[++i];
      cliPortSource = arg;
    } else if (arg.startsWith('--port=') || arg.startsWith('-p=')) {
      const eqIdx = arg.indexOf('=');
      cliPortSource = arg.slice(0, eqIdx);
      cliPortRaw = arg.slice(eqIdx + 1);
      if (!cliPortRaw) {
        throw createCliError('INVALID_PORT', `Missing value for ${cliPortSource}. Expected an integer between 1 and 65535.`);
      }
    } else if (/^-p.+/.test(arg)) {
      cliPortSource = '-p';
      cliPortRaw = arg.slice(2);
    } else if (arg === '--mode') {
      if (i + 1 >= argv.length) {
        throw createCliError('INVALID_OPTION', 'Missing value for --mode. Expected one of: turbo, review, default, auto.');
      }
      mode = String(argv[++i]);
    } else if (arg.startsWith('--mode=')) {
      mode = arg.slice('--mode='.length);
      if (!mode) {
        throw createCliError('INVALID_OPTION', 'Missing value for --mode. Expected one of: turbo, review, default, auto.');
      }
    } else if (arg === '--tunnel-health-interval' || arg === '--tunnel-protocol') {
      if (i + 1 < argv.length) {
        i++;
      }
    } else if (
      arg === '--no-tunnel-health-check' ||
      arg.startsWith('--tunnel-health-interval=') ||
      arg.startsWith('--tunnel-protocol=')
    ) {
      // Validated by parseTunnelCliOptions in tunnel-manager.js.
    } else if (SERVER_FLAG_NAMES.has(arg)) {
      serverArgs.push(arg);
    } else if (arg === '--context-budget') {
      if (i + 1 >= argv.length) {
        throw createCliError('INVALID_OPTION', 'Missing value for --context-budget. Expected a non-negative integer.');
      }
      const budget = parseNonNegativeBudget(argv[++i], '--context-budget');
      serverArgs.push('--context-budget', String(budget));
    } else if (arg.startsWith('--context-budget=')) {
      const rawBudget = arg.slice('--context-budget='.length);
      if (!rawBudget) {
        throw createCliError('INVALID_OPTION', 'Missing value for --context-budget. Expected a non-negative integer.');
      }
      const budget = parseNonNegativeBudget(rawBudget, '--context-budget');
      serverArgs.push('--context-budget', String(budget));
    } else if (arg.startsWith('-')) {
      throw createCliError('INVALID_OPTION', `Unknown option: ${arg}. Run "bridge --help" for usage.`);
    } else {
      positionalArgs.push(arg);
    }
  }

  let normalizedMode = '';
  if (mode) {
    normalizedMode = mode.trim().toLowerCase();
    if (!VALID_MODES.has(normalizedMode)) {
      throw createCliError('INVALID_OPTION', `Invalid value for --mode: "${mode}". Expected one of: turbo, review, default, auto.`);
    }
  }

  let port = DEFAULT_PORT;
  let explicitPort = false;
  if (!showHelp) {
    if (cliPortRaw !== null) {
      port = parsePortValue(cliPortRaw, cliPortSource);
      explicitPort = true;
    } else if (env && env.BRIDGE_PORT !== undefined && String(env.BRIDGE_PORT).trim() !== '') {
      port = parsePortValue(env.BRIDGE_PORT, 'BRIDGE_PORT');
      explicitPort = true;
    }
  }

  const subcommand = positionalArgs[0] ? positionalArgs[0].toLowerCase() : '';
  const projectArg = positionalArgs[0] && subcommand !== 'setup' && subcommand !== 'rotate-token'
    ? positionalArgs[0]
    : null;

  return {
    port,
    explicitPort,
    mode: normalizedMode,
    skipAnimation,
    isLaunchFromBat,
    quickTunnel,
    showHelp,
    positionalArgs,
    serverArgs,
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
    '      --quick                       Use an ephemeral quick tunnel instead of a saved named tunnel',
    '      --mode <mode>                 Approval mode: turbo, review, default, auto (also --mode=<mode>)',
    '      --fast                        Skip startup crossing animation (alias: --no-animation)',
    '      --tunnel-health-interval <s>  Quick-tunnel probe interval in seconds (default: 30; 0 disables)',
    '      --no-tunnel-health-check      Disable periodic quick-tunnel health probing',
    '      --tunnel-protocol <proto>     Cloudflared protocol: auto, quic, http2',
    '      --disable-shell               Disable remote shell execution tools',
    '      --all-tools                   Advertise all MCP tool aliases',
    '      --context-budget <tokens>     Token budget before compaction notices (default: 100000; 0 disables)',
    '  -h, --help                        Show this help message and exit',
    '',
    'Environment:',
    '  BRIDGE_PORT                       Default local MCP port (overridden by --port / -p)',
    '  BRIDGE_TOKEN                      Custom Bearer authentication token',
    '  BRIDGE_HOST                       Bind host for local MCP server (default: 127.0.0.1)',
    '  BRIDGE_TUNNEL_HEALTH_INTERVAL_MS  Quick-tunnel health probe interval in ms (0 disables)',
    '  BRIDGE_TUNNEL_PROTOCOL            Cloudflared protocol (overridden by --tunnel-protocol)',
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
