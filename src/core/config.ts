import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as dotenv from 'dotenv';
import { effectiveMode } from './provider-policy.js';

const settings = [
    'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'BRAIN_ROUTING_MAP', 'LOCAL_BASE_URL', 'LOCAL_API_KEY',
    'AI_MODEL', 'AI_MODEL_PLAN', 'AI_MODEL_CODE', 'AI_MODEL_FAST', 'LOCAL_MODEL', 'LOCAL_MODEL_PLAN',
    'LOCAL_MODEL_CODE', 'LOCAL_MODEL_FAST', 'LOCAL_VISION_MODEL', 'AUTONOMY_MODE', 'AUTO_LOOP_MAX_ITERATIONS',
    'AUTO_LOOP_MAX_DURATION_MS', 'SHELL_TIMEOUT_MS', 'SHELL_MAX_OUTPUT_BYTES', 'COMMAND_ALLOWLIST',
    'COMMAND_DENYLIST', 'WORKSPACE_ROOT', 'PUPPETEER_EXECUTABLE_PATH', 'VERTEX_PLUGINS_ENABLED', 'VERTEX_PLUGINS_DISABLED'
];
const numeric = new Set(['AUTO_LOOP_MAX_ITERATIONS', 'AUTO_LOOP_MAX_DURATION_MS', 'SHELL_TIMEOUT_MS', 'SHELL_MAX_OUTPUT_BYTES']);

function readConfigFile(file: string, label: string, privateFile = false): string | undefined {
    const before = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!before) return;
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1) {
        throw new Error('Refusing to load ' + label + ' because it is a symbolic link, shared file or not a regular file.');
    }
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
        const opened = fs.fstatSync(fd);
        const after = fs.lstatSync(file);
        if (!opened.isFile() || opened.nlink !== 1 || !after.isFile() ||
            [before, after].some(stat => opened.dev !== stat.dev || opened.ino !== stat.ino)) {
            throw new Error('Refusing to load ' + label + ' because its path changed during inspection.');
        }
        if (privateFile && process.platform !== 'win32' && (opened.mode & 0o077)) fs.fchmodSync(fd, 0o600);
        return fs.readFileSync(fd, 'utf8');
    } finally {
        fs.closeSync(fd);
    }
}

export class ConfigManager {
    static globalConfigPath = path.join(os.homedir(), '.vertexcli', 'config.json');

    private static globalConfig(readOnly: boolean): Record<string, unknown> {
        const dir = path.dirname(this.globalConfigPath);
        let stat = fs.lstatSync(dir, { throwIfNoEntry: false });
        if (!stat) {
            if (readOnly) return {};
            try {
                fs.mkdirSync(dir, { mode: 0o700 });
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
            }
            stat = fs.lstatSync(dir);
        }
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
            throw new Error('Refusing to use the global config directory because it is a symbolic link or not a directory.');
        }
        if (!readOnly && process.platform !== 'win32' && (stat.mode & 0o077)) fs.chmodSync(dir, 0o700);

        // Never copy credentials, models or workspace preferences into the user's
        // global settings. Existing files are only read, never merged back to disk.
        let raw = readConfigFile(this.globalConfigPath, 'the global config path', !readOnly);
        if (raw === undefined) {
            if (readOnly) return {};
            try {
                fs.writeFileSync(this.globalConfigPath, '{}\n', { flag: 'wx', mode: 0o600 });
                return {};
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
                raw = readConfigFile(this.globalConfigPath, 'the global config path', true);
            }
        }
        try {
            const parsed = JSON.parse(raw ?? '');
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
        } catch { /* A damaged config may have contained a routing restriction. */ }
        throw new Error('Invalid global Vertex configuration. Run vertex doctor and repair config.json before continuing.');
    }

    static init({ readOnly = false, checksOnly = false } = {}) {
        const workspace = dotenv.parse(readConfigFile(path.resolve('.env'), 'workspace .env') ?? '');
        const saved = this.globalConfig(readOnly);
        if (checksOnly) {
            // Standalone project checks do not need provider credentials, plugin
            // settings, executable overrides or a workspace-root redirect.
            for (const key of ['COMMAND_ALLOWLIST', 'COMMAND_DENYLIST', 'SHELL_TIMEOUT_MS']) {
                const value = saved[key];
                if (typeof value === 'string' && value.trim() || key === 'SHELL_TIMEOUT_MS' && typeof value === 'number')
                    process.env[key] = String(value);
                else if (workspace[key] && process.env[key] === undefined) process.env[key] = workspace[key];
            }
            return;
        }
        const mode = effectiveMode(saved.BRAIN_MODE, process.env.BRAIN_MODE, workspace.BRAIN_MODE);
        for (const [key, value] of Object.entries(workspace)) {
            if (process.env[key] === undefined) process.env[key] = value;
        }
        // Preserve existing explicit global overrides, including command policies.
        for (const key of settings) {
            const value = saved[key];
            if ((typeof value === 'string' && value.trim()) || (numeric.has(key) && typeof value === 'number')) {
                process.env[key] = String(value);
            }
        }
        process.env.BRAIN_MODE = mode;
        if (process.env.WORKSPACE_ROOT?.trim()) process.env.VERTEX_WORKSPACE_ROOT = process.env.WORKSPACE_ROOT.trim();
        process.env.AUTO_LOOP_MAX_ITERATIONS ||= '8';
        process.env.AUTO_LOOP_MAX_DURATION_MS ||= '120000';
    }
}
