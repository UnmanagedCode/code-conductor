// Shared factory behind whisperInstall.ts and ttsInstall.ts, which drive a
// bin/install-*.sh script from the web UI. Each runner runs one install at a
// time; stdout+stderr go into a bounded in-memory ring the frontend polls, and
// a clean exit persists the item as the active model/voice.

import { spawn, type ChildProcess } from 'node:child_process';
import { orchStoreRoot } from './projects.ts';
import { httpError } from './httpError.ts';
import { errMsg } from '../shared/basics.ts';

const LOG_CAP = 64 * 1024; // bytes of tail kept in memory

// config:
//   scriptDefault  resolved by the caller from its own import.meta.url
//   scriptEnvVar   overrides the script path; read at start time, not earlier,
//                  so test injection works
//   childEnvVar    env var the script reads the item name from
//   validate       allow-list a name must pass before it reaches the script
interface InstallRunnerConfig {
  scriptDefault: string;
  scriptEnvVar: string;
  childEnvVar: string;
  validate: (name: string) => boolean;
  persist: (name: string) => Promise<unknown>;
  itemKey: 'model' | 'voice';
  unknownNoun: string;
  startLabel: string;
}

interface InstallState {
  item: string;
  child: ChildProcess | null;
  log: string;
  running: boolean;
  exitCode: number | null;
}

// status() carries the item name under the config's `itemKey` ('model' or
// 'voice'), so both are declared optional — a given runner has exactly one.
interface InstallStatus {
  running: boolean;
  exitCode: number | null;
  log: string;
  model?: string | null;
  voice?: string | null;
}

export interface InstallRunner {
  start(name: string): { started: boolean; running: boolean };
  status(): InstallStatus;
  isRunning(): boolean;
  _reset(): void;
}

export function makeInstallRunner(config: InstallRunnerConfig): InstallRunner {
  const { scriptDefault, scriptEnvVar, childEnvVar, validate, persist,
          itemKey, unknownNoun, startLabel } = config;

  let current: InstallState | null = null; // { item, child, log, running, exitCode }

  function scriptPath(): string {
    return process.env[scriptEnvVar] || scriptDefault;
  }

  function appendLog(state: InstallState, chunk: string): void {
    state.log += chunk;
    if (state.log.length > LOG_CAP) state.log = state.log.slice(-LOG_CAP);
  }

  function isRunning(): boolean {
    return !!(current && current.running);
  }

  // Start an install. Returns { started:true } or { started:false, running:true }
  // if one is already in flight. Throws (statusCode 400) on an unknown item.
  function start(name: string): { started: boolean; running: boolean } {
    if (!validate(name)) {
      throw httpError(400, `unknown ${unknownNoun}: ${name}`);
    }
    if (isRunning()) return { started: false, running: true };

    const state: InstallState = { item: name, child: null, log: '', running: true, exitCode: null };
    const child = spawn('bash', [scriptPath()], {
      // Pin INSTALL_ROOT to the orchestrator store so the script installs where
      // the server looks for the binary/venv + assets, regardless of the
      // script's own fallback default.
      env: { ...process.env, [childEnvVar]: name, INSTALL_ROOT: process.env.INSTALL_ROOT || orchStoreRoot() },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    state.child = child;
    appendLog(state, `==> Installing ${startLabel} "${name}"\n`);
    child.stdout.on('data', (b) => appendLog(state, b.toString()));
    child.stderr.on('data', (b) => appendLog(state, b.toString()));
    child.on('error', (err: Error) => {
      appendLog(state, `\nERROR: failed to launch installer: ${err.message}\n`);
      state.running = false;
      state.exitCode = -1;
    });
    child.on('close', async (code: number | null) => {
      state.exitCode = code;
      if (code === 0) {
        try {
          await persist(name);
          appendLog(state, `\n==> Done. Active ${itemKey} set to "${name}".\n`);
        } catch (e) {
          appendLog(state, `\nWARN: install succeeded but failed to persist active ${itemKey}: ${errMsg(e)}\n`);
        }
      } else {
        appendLog(state, `\nERROR: installer exited with code ${code}.\n`);
      }
      state.running = false;
    });

    current = state;
    return { started: true, running: true };
  }

  function status(): InstallStatus {
    if (!current) return { running: false, exitCode: null, log: '' };
    return {
      running: current.running,
      [itemKey]: current.item,
      exitCode: current.exitCode,
      log: current.log,
    };
  }

  // Test-only: drop the in-memory install state.
  function _reset(): void {
    if (current?.child && current.running) {
      try { current.child.kill('SIGKILL'); } catch { /* ignore */ }
    }
    current = null;
  }

  return { start, status, isRunning, _reset };
}
