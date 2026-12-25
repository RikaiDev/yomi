#!/usr/bin/env node
/**
 * Yomi entry point — the npm shim.
 *
 * Usage:
 *   yomi                Start the MCP stdio server (default)
 *   yomi serve          Same as above, explicit
 *   yomi login [...]    Run the passwordless login flow in a terminal
 *   yomi help           Show this help
 *   yomi version        Print version
 */

import { closeSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Yomi runs from the compiled `dist/` build and only from `dist/`.
//
// The npm tarball, the MCPB bundle, and the desktop core bundle all ship
// `dist/`; the TypeScript sources under `src/` are never executed directly.
// A source fallback could not have rescued an installed package anyway —
// Node refuses to strip types for files under node_modules
// (ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING), which is exactly how every
// 0.1.x release failed to start — so it only ever let a checkout run code
// that was never published and never gated by the release workflow.
//
// A repo checkout therefore needs `npm run build` before `node run.mjs`
// works. To exercise the released product, install the published package
// instead of building this repo:
//
//   npm install -g @rikaidev/yomi@<version>
//
const distUrl = new URL('./dist/', import.meta.url);
const distServerPath = fileURLToPath(new URL('mcp/server.js', distUrl));

if (!existsSync(distServerPath)) {
  console.error(
    'yomi: dist/mcp/server.js is missing — this checkout has not been built.\n' +
      'Build it with `npm run build`, or test the released product by installing it:\n' +
      '  npm install -g @rikaidev/yomi@<version>',
  );
  process.exit(1);
}

const base = distUrl;
const ext = '.js';

/** Import a module by its path under dist/. */
const load = (path) => import(new URL(path + ext, base).href);

const writeStdout = (text) =>
  new Promise((resolve, reject) => {
    process.stdout.write(text, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
const writeJson = (value) => writeStdout(`${JSON.stringify(value)}\n`);

const args = process.argv.slice(2);
const cmd = args[0] ?? 'serve';

// Bridgeable desktop/CLI commands share one implementation. Prefer the
// running daemon's single LINE session; fall back to the same executor in a
// local process only when no bridge-capable daemon is available.
const { isBridgeCommand, bridgeCommandReadsStdin } = await load('bridge/contract');
if (isBridgeCommand(cmd)) {
  const bridgeOptions = {};
  if (bridgeCommandReadsStdin(cmd)) {
    let input = '';
    for await (const chunk of process.stdin) input += chunk;
    bridgeOptions.stdin = input;
  }
  if (cmd === 'send-message') {
    try {
      bridgeOptions.mentions = JSON.parse(process.env.YOMI_MENTIONS_JSON || '[]');
    } catch {
      bridgeOptions.mentions = [];
    }
  }
  const { callDaemonBridge } = await load('bridge/client');
  let result = await callDaemonBridge(cmd, args.slice(1), bridgeOptions);
  if (!result) {
    const { executeBridgeCommandLocal } = await load('bridge/commands');
    result = await executeBridgeCommandLocal(cmd, args.slice(1), bridgeOptions);
  }
  await writeStdout(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exit(result.exitCode);
}

switch (cmd) {
  case 'login': {
    const { cliLogin } = await load('cli/login');
    const code = await cliLogin(args.slice(1));
    process.exit(code);
  }
  case 'status': {
    const { LineProtocolService } = await load('line/core/service');
    const service = new LineProtocolService();
    const store = service.credentialStore;
    const mid = await store?.get?.('line_mid');
    const clientType = await store?.get?.('line_client_type');
    const issue = Number((await store?.get?.('line_token_issue_time_epoch_sec')) || 0);
    const duration = Number((await store?.get?.('line_token_duration_until_refresh_sec')) || 0);
    if (!mid) {
      console.log('[Yomi] No session. Run `yomi login <identity> <method>` to sign in.');
      process.exit(0);
    }
    const expiry = issue + duration ? new Date((issue + duration) * 1000).toISOString() : 'unknown';
    console.log(JSON.stringify({ mid, clientType, tokenRefreshDue: expiry }, null, 2));
    process.exit(0);
  }
  case 'logout': {
    const { LineProtocolService } = await load('line/core/service');
    const service = new LineProtocolService();
    service.on('error', (error) =>
      console.error(`[Yomi] service error: ${error?.message ?? error}`),
    );
    const hadSession = Boolean(service.client);
    await service.logout();
    console.log(
      hadSession
        ? '[Yomi] Logged out from LINE. Credentials cleared; run `yomi login` to sign in again.'
        : '[Yomi] No live session — already logged out.',
    );
    process.exit(0);
  }
  case 'setup-mcp':
  case 'integrate': {
    const { integrateAllClients, integrateClient, getClientTargets } = await load('mcp/integrator');
    const targetArg = args[1];
    if (targetArg) {
      const targets = getClientTargets();
      const matched = targets.find(t => t.id === targetArg || t.name.toLowerCase().includes(targetArg.toLowerCase()));
      if (matched) {
        const res = integrateClient(matched);
        console.log(JSON.stringify(res));
        if (!res.success) process.exit(1);
      } else {
        console.error(`Target client "${targetArg}" not recognized.`);
        process.exit(1);
      }
    } else {
      const report = integrateAllClients();
      console.log(JSON.stringify(report));
      if (report.results.some(r => !r.success)) process.exit(1);
    }
    process.exit(0);
  }
  case 'work-item': {
    const operation = args[1] || 'create';
    let input = '';
    for await (const chunk of process.stdin) input += chunk;
    let payload;
    try {
      payload = JSON.parse(input || '{}');
    } catch {
      console.error(JSON.stringify({ error: 'invalid JSON payload' }));
      process.exit(1);
    }
    const { cliCreateWorkItemDraftJson, cliWorkItemOperationJson } = await load('cli/work-item');
    try {
      const result = operation === 'create'
        ? await cliCreateWorkItemDraftJson(
            payload.messages || payload.message,
            payload.options || {},
          )
        : await cliWorkItemOperationJson(operation, payload.draft);
      await writeJson(result);
      process.exit(0);
    } catch (error) {
      console.error(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      process.exit(1);
    }
  }
  case 'persona-graph': {
    const { cliPersonaGraph } = await load('cli/persona-graph');
    const code = await cliPersonaGraph(args.slice(1));
    process.exit(code);
  }
  case 'persona-fact': {
    const { cliPersonaFact } = await load('cli/persona-fact');
    const code = await cliPersonaFact(args.slice(1));
    process.exit(code);
  }
  case 'work-items': {
    await writeJson([]);
    process.exit(0);
  }
  case 'serve':
    await load('mcp/server');
    break;
  case 'daemon': {
    const subCmd = args[1] && !args[1].startsWith('-') ? args[1] : 'start';
    const { stopDaemon, getRunningDaemon } = await load('mcp/daemon');
    const { openDaemonStderr } = await load('util/daemon-log');

    if (subCmd === 'status') {
      const daemon = await getRunningDaemon();
      if (!daemon) {
        console.log(JSON.stringify({ running: false }));
      } else {
        console.log(JSON.stringify({ running: true, ...daemon }));
      }
      process.exit(0);
    }

    if (subCmd === 'stop') {
      const res = await stopDaemon();
      if (res.stopped) {
        console.log(JSON.stringify({ stopped: true, pid: res.pid }));
      } else {
        console.log(JSON.stringify({ stopped: false, message: 'Daemon is not running' }));
      }
      process.exit(0);
    }

    if (subCmd === 'start' || subCmd === 'run') {
      const isForeground = args.includes('--foreground') || args.includes('-f');
      const portIdx = args.indexOf('--port');
      const port = portIdx >= 0 && args[portIdx + 1] ? parseInt(args[portIdx + 1], 10) : undefined;

      if (isForeground) {
        // Supervised start: when a daemon is already serving, stand by until
        // it exits and take over, so a supervisor (launchd KeepAlive
        // {SuccessfulExit: false}) never reads this process's exit 0 as
        // "done" and stops watching a port held by a daemon it does not own.
        // --no-takeover keeps one-shot semantics for internal detached spawns.
        const { startForegroundDaemon } = await load('mcp/daemon-standby');
        const result = await startForegroundDaemon({
          port,
          takeover: !args.includes('--no-takeover'),
        });
        if (!result.started) {
          console.log(JSON.stringify({
            started: false,
            ...(result.info ?? {}),
            message:
              result.reason === 'already-running'
                ? 'Daemon already running'
                : 'Standby timed out waiting for the running daemon',
          }));
          process.exit(result.reason === 'already-running' ? 0 : 1);
        }
        break;
      }

      const existing = await getRunningDaemon();
      if (existing) {
        console.log(JSON.stringify({ started: false, message: 'Daemon already running', ...existing }));
        process.exit(0);
      }

      const { spawn } = await import('node:child_process');
      const stderrFd = openDaemonStderr();
      let child;
      try {
        child = spawn(
          process.execPath,
          [
            process.argv[1],
            'daemon',
            'start',
            '--foreground',
            // One-shot: a detached auto-start child must serve once, not linger
            // as a second standby supervisor for every racing client connect.
            '--no-takeover',
            ...(port ? ['--port', String(port)] : []),
          ],
          {
            detached: true,
            // Keep the daemon's own logs: 'ignore' discarded the evidence every
            // time the daemon wedged.
            stdio: ['ignore', 'ignore', stderrFd],
            env: process.env,
          },
        );
      } finally {
        if (typeof stderrFd === 'number') closeSync(stderrFd);
      }
      child.unref();

      let running = null;
      for (let i = 0; i < 100; i++) {
        await new Promise((r) => setTimeout(r, 100));
        running = await getRunningDaemon();
        if (running) break;
      }

      if (running) {
        console.log(JSON.stringify({ started: true, ...running }));
        process.exit(0);
      } else {
        console.error(JSON.stringify({ started: false, error: 'Daemon failed to initialize in background' }));
        process.exit(1);
      }
    }

    if (subCmd === 'restart') {
      await stopDaemon();
      await new Promise((r) => setTimeout(r, 500));
      const { spawn } = await import('node:child_process');
      const stderrFd = openDaemonStderr();
      let child;
      try {
        child = spawn(process.execPath, [process.argv[1], 'daemon', 'start', '--foreground', '--no-takeover'], {
          detached: true,
          stdio: ['ignore', 'ignore', stderrFd],
          env: process.env,
        });
      } finally {
        if (typeof stderrFd === 'number') closeSync(stderrFd);
      }
      child.unref();
      let running = null;
      for (let i = 0; i < 100; i++) {
        await new Promise((r) => setTimeout(r, 100));
        running = await getRunningDaemon();
        if (running) break;
      }
      if (running) {
        console.log(JSON.stringify({ restarted: true, ...running }));
        process.exit(0);
      } else {
        console.error(JSON.stringify({ restarted: false, error: 'Daemon failed to restart' }));
        process.exit(1);
      }
    }

    console.error(`Unknown daemon command: ${subCmd}\nUsage: yomi daemon [start|stop|status|restart] [--foreground] [--no-takeover] [--port <number>]`);
    process.exit(1);
  }
  case 'help':
  case '--help':
  case '-h':
    console.log(`Yomi (読み) — read, reply, send images to, and search your LINE from any AI agent.

Usage:
  yomi                Start the MCP stdio server (default, proxies to daemon if running)
  yomi serve          Same as above, explicit
  yomi daemon [...]   Manage background persistent MCP daemon (start|stop|status|restart)
                      Foreground start stands by and takes over when a daemon
                      already serves; --no-takeover keeps one-shot semantics.
  yomi login [...]    Run the passwordless login flow in a terminal
  yomi unsend <id>    Retract (unsend) a message sent within the last hour
  yomi help           Show this help
  yomi version        Print version

Examples:
  npx @rikaidev/yomi                  # start MCP server
  npx @rikaidev/yomi daemon start     # start persistent shared daemon
  npx @rikaidev/yomi daemon status    # check daemon status
  npx @rikaidev/yomi daemon stop      # stop background daemon
  npx @rikaidev/yomi login            # interactive login
  npx @rikaidev/yomi login --phone +886912345678 --region TW`);
    break;
  case 'version':
  case '--version':
  case '-v': {
    const { YOMI_VERSION } = await load('version');
    console.log(YOMI_VERSION);
    break;
  }
  default:
    console.error(`Unknown command: ${cmd}\nRun 'yomi help' for usage.`);
    process.exit(1);
}
