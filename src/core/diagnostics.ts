import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as dotenv from 'dotenv';
import { gitConflicts } from '../../scripts/build-info.mjs';
import { inspectInstallation } from '../installation.js';
import { defaultLocalURL, effectiveMode, loopbackURL, offlineProvider } from './provider-policy.js';

export type DiagnosticStatus = 'pass' | 'warn' | 'fail';
export type DiagnosticItem = { name: string; status: DiagnosticStatus; message: string };
export type DiagnosticReport = {
  items: DiagnosticItem[];
  failedCount: number;
  warningCount: number;
  ok: boolean;
};

export type DiagnosticOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  nodeVersion?: string;
  configPath?: string;
  platform?: NodeJS.Platform;
  checkGit?: boolean;
  checkDocker?: boolean;
};

function checkCommand(command: string, args: string[], cwd: string): boolean {
  try {
    const result = spawnSync(command, args, {
      cwd,
      encoding: 'utf8',
      stdio: 'ignore',
      shell: false,
      timeout: 2500,
      windowsHide: true
    });
    return !result.error && result.status === 0;
  } catch {
    return false;
  }
}

function parseMajor(version: string): number {
  const match = version.replace(/^v/, '').match(/^(\d+)/);
  return match ? Number(match[1]) : 0;
}

/**
 * Read-only local diagnostics. This function never prints, returns, or logs credential values
 * and never invokes a shell or makes a network request.
 */
function readRegularFileNoFollow(filePath: string): { stat: fs.Stats; content: string } {
  const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | noFollow);
  try {
    const openedStat = fs.fstatSync(fd);
    if (!openedStat.isFile()) throw new Error('Not a regular file.');
    const pathStat = fs.lstatSync(filePath);
    if (pathStat.isSymbolicLink()
      || !pathStat.isFile()
      || pathStat.dev !== openedStat.dev
      || pathStat.ino !== openedStat.ino) {
      throw new Error('File path changed during inspection.');
    }
    return { stat: openedStat, content: fs.readFileSync(fd, 'utf8') };
  } finally {
    fs.closeSync(fd);
  }
}

function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return ['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

export function collectDiagnostics(options: DiagnosticOptions = {}): DiagnosticReport {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const nodeVersion = options.nodeVersion ?? process.versions.node;
  const configPath = options.configPath ?? path.join(os.homedir(), '.vertexcli', 'config.json');
  const items: DiagnosticItem[] = [];
  let config: Record<string, unknown> | null = null;
  let configFileMode: number | undefined;

  const add = (name: string, status: DiagnosticStatus, message: string) => {
    items.push({ name, status, message });
  };

  const build = inspectInstallation(cwd);
  add('Vertex build', build.state === 'ready' ? 'pass' : 'fail',
    [build.label, build.message, build.other ? undefined : build.hint].filter(Boolean).join(' '));
  add('CLI entry', build.other ? 'warn' : 'pass',
    build.other ? `${build.entry} — ${build.hint}` : build.entry);

  if (parseMajor(nodeVersion) >= 22) {
    add('Node.js', 'pass', `Node.js ${nodeVersion} meets the minimum supported major version (22).`);
  } else {
    add('Node.js', 'fail', `Node.js ${nodeVersion || '(unknown)'} is too old; install Node.js 22 or newer.`);
  }

  try {
    const stat = fs.statSync(cwd);
    if (!stat.isDirectory()) {
      add('Workspace', 'fail', 'The current workspace path is not a directory.');
    } else {
      fs.accessSync(cwd, fs.constants.R_OK | fs.constants.W_OK);
      add('Workspace', 'pass', 'The current workspace exists and is readable and writable.');
    }
  } catch {
    add('Workspace', 'fail', 'The current workspace does not exist or is not readable and writable.');
  }

  try {
    const lstat = fs.lstatSync(configPath);
    if (lstat.isSymbolicLink()) {
      add('Global config', 'fail', 'The global config path is a symbolic link; inspect it before running VERTEX.');
    } else if (!lstat.isFile()) {
      add('Global config', 'fail', 'The global config path exists but is not a regular file.');
    } else {
      fs.accessSync(configPath, fs.constants.R_OK);
      try {
        const configFile = readRegularFileNoFollow(configPath);
        configFileMode = configFile.stat.mode;
        const parsed: unknown = JSON.parse(configFile.content);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          add('Global config', 'fail', 'The global config must contain a JSON object.');
        } else {
          config = parsed as Record<string, unknown>;
          add('Global config', 'pass', 'The global config exists and contains valid JSON.');
        }
      } catch {
        add('Global config', 'fail', 'The global config is unreadable or contains invalid JSON.');
      }

      const inspectedMode = configFileMode ?? lstat.mode;
      if (platform !== 'win32' && (inspectedMode & 0o077) !== 0) {
        add('Config permissions', 'warn', 'The global config is accessible to group/other users; restrict it to the current user (chmod 600).');
      } else if (platform !== 'win32') {
        add('Config permissions', 'pass', 'The global config has user-only filesystem permissions.');
      } else {
        add('Config permissions', 'warn', 'Verify Windows ACLs on the global config directory and file.');
      }
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      add('Global config', 'warn', 'No global config exists yet; VERTEX can initialize one when the app starts.');
    } else {
      add('Global config', 'fail', 'The global config cannot be inspected; check its path and permissions.');
    }
  }

  let workspaceEnv: Record<string, string> = {};
  const workspaceEnvPath = path.join(cwd, '.env');
  try {
    const envStat = fs.lstatSync(workspaceEnvPath);
    if (envStat.isSymbolicLink()) {
      add('Workspace .env', 'warn', 'The workspace .env is a symbolic link and was not read; inspect it before relying on provider settings.');
    } else if (!envStat.isFile()) {
      add('Workspace .env', 'warn', 'The workspace .env path is not a regular file and was not read.');
    } else {
      fs.accessSync(workspaceEnvPath, fs.constants.R_OK);
      const envFile = readRegularFileNoFollow(workspaceEnvPath);
      workspaceEnv = dotenv.parse(envFile.content);
      if (platform !== 'win32' && (envFile.stat.mode & 0o077) !== 0) {
        add('Workspace .env permissions', 'warn', 'The workspace .env is accessible to group/other users; restrict it to the current user (chmod 600).');
      } else if (platform !== 'win32') {
        add('Workspace .env permissions', 'pass', 'The workspace .env has user-only filesystem permissions.');
      } else {
        add('Workspace .env permissions', 'warn', 'Verify Windows ACLs on the workspace .env file.');
      }
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      add('Workspace .env', 'warn', 'The workspace .env could not be inspected; check its path and permissions.');
    }
  }

  const configured = (key: string): string => {
    const fromConfig = config?.[key];
    if (typeof fromConfig === 'string' && fromConfig.trim()) return fromConfig.trim();
    const fromEnv = env[key];
    if (typeof fromEnv === 'string' && fromEnv.trim()) return fromEnv.trim();
    const fromWorkspaceEnv = workspaceEnv[key];
    return typeof fromWorkspaceEnv === 'string' ? fromWorkspaceEnv.trim() : '';
  };
  const mode = effectiveMode(config?.BRAIN_MODE, env.BRAIN_MODE, workspaceEnv.BRAIN_MODE);
  const offline = mode === 'offline';
  const apiKeyConfigured = Boolean(configured('OPENAI_API_KEY'));
  const localModelConfigured = Boolean(configured('LOCAL_MODEL') || configured('AI_MODEL'));
  const cloudBaseUrl = configured('OPENAI_BASE_URL');
  const localBaseUrl = configured('LOCAL_BASE_URL') || defaultLocalURL;
  const cloudEndpointValid = !cloudBaseUrl || isValidHttpUrl(cloudBaseUrl);
  let localEndpointValid = isValidHttpUrl(localBaseUrl);
  if (offline) {
    try { loopbackURL(localBaseUrl); } catch { localEndpointValid = false; }
  }

  if (offline) {
    try {
      offlineProvider('AgentManager', {
        LOCAL_MODEL: configured('LOCAL_MODEL'), LOCAL_MODEL_FAST: configured('LOCAL_MODEL_FAST'),
        LOCAL_BASE_URL: localBaseUrl
      });
      add('Model provider', 'pass', 'Offline model requests use loopback only. Cloud fallback, redirects and daemon forwarding are disabled.');
    } catch (error) {
      add('Model provider', 'fail', (error as Error).message);
    }
    if (configured('BRAIN_ROUTING_MAP')) {
      add('Model routing', 'warn', 'Offline agents ignore the routing map. Horizon requires a single matching local route.');
    }
  } else if (!['cloud', 'hybrid', 'local'].includes(mode)) {
    add('Model provider', 'fail', 'Unknown BRAIN_MODE. Choose cloud, local, hybrid or offline.');
  } else if (mode === 'local') {
    if (localEndpointValid && localModelConfigured) {
      add('Model provider', 'pass', 'Local-first routing permits cloud fallback. Use BRAIN_MODE=offline for loopback-only model requests.');
    } else {
      add('Model provider', 'warn', 'Local mode needs a valid HTTP(S) endpoint without embedded credentials and a model identifier.');
    }
  } else if (apiKeyConfigured && cloudEndpointValid) {
    add('Model provider', 'pass', 'A cloud-provider API key is configured; the value is never displayed.');
  } else if (apiKeyConfigured) {
    add('Model provider', 'warn', 'A cloud-provider API key exists, but the custom endpoint is invalid; the key value is never displayed.');
  } else {
    add('Model provider', 'warn', 'No cloud-provider API key was detected; model requests may fail until credentials are configured.');
  }

  if (cloudBaseUrl) {
    if (cloudEndpointValid) {
      add('Cloud provider URL', 'pass', 'The configured cloud provider URL uses HTTP(S) and contains no embedded username/password.');
    } else {
      add('Cloud provider URL', 'warn', 'The configured cloud provider URL is invalid, uses an unsupported scheme, or embeds credentials; review it locally without sharing the URL publicly.');
    }
  } else {
    add('Cloud provider URL', 'pass', 'No custom cloud provider URL is set; the SDK default endpoint may be used.');
  }

  if (localBaseUrl) {
    if (localEndpointValid) {
      add('Local provider URL', 'pass', 'The configured local provider URL uses HTTP(S) and contains no embedded username/password.');
    } else {
      add('Local provider URL', 'warn', 'The local provider URL does not meet the selected mode’s requirements. Review it privately.');
    }
  }
  if (['OPENAI_API_KEY', 'LOCAL_API_KEY'].some(key => {
    const value = config?.[key];
    return typeof value === 'string' && value.trim() && value !== 'local-key';
  })) add('Saved credentials', 'warn', 'The global config contains provider credentials. Review the file privately before sharing this account across projects.');

  if (options.checkGit !== false) {
    if (!checkCommand('git', ['--version'], cwd)) {
      add('Git', 'warn', 'Git is not available on PATH; repository-aware workflows may be limited.');
    } else if (checkCommand('git', ['rev-parse', '--show-toplevel'], cwd)) {
      const { conflicts, hint } = gitConflicts(cwd);
      if (conflicts.length) add('Git', 'warn', `${conflicts.length} unresolved Git path(s). ${hint}`);
      else add('Git', 'pass', 'Git is available and the workspace is inside a repository.');
    } else {
      add('Git', 'warn', 'Git is installed, but the current workspace is not inside a Git repository.');
    }
  }

  if (options.checkDocker !== false) {
    if (checkCommand('docker', ['info', '--format', '{{.ServerVersion}}'], cwd)) {
      add('Docker', 'pass', 'The Docker CLI and local daemon are reachable.');
    } else {
      add('Docker', 'warn', 'Docker daemon is unavailable; sandbox features that require Docker will not work until it is running.');
    }
  }

  const failedCount = items.filter((item) => item.status === 'fail').length;
  const warningCount = items.filter((item) => item.status === 'warn').length;
  return { items, failedCount, warningCount, ok: failedCount === 0 };
}

export function formatDiagnosticReport(report: DiagnosticReport): string {
  const icon: Record<DiagnosticStatus, string> = { pass: 'PASS', warn: 'WARN', fail: 'FAIL' };
  return [
    'VERTEX Doctor',
    '',
    ...report.items.map((item) => `[${icon[item.status]}] ${item.name}: ${item.message}`),
    '',
    `Summary: ${report.items.length - report.failedCount - report.warningCount} passed, ${report.warningCount} warning(s), ${report.failedCount} failure(s).`,
    report.ok ? 'No blocking environment problems were detected.' : 'Resolve the failures above before relying on VERTEX.'
  ].join('\n');
}
