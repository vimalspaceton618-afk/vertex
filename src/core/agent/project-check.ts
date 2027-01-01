import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { getWorkspaceRoot } from '../../tools/PathSecurity.js';
import { commandPolicyError } from '../../tools/Shell.js';
import { mask } from '../../defense/provider.js';
import { stripVTControlCharacters } from 'node:util';

export type Command = 'npm run typecheck' | 'npm run lint' | 'npm run build' | 'npm run test:acceptance' | 'npm test' | 'cargo test' | 'go test ./...' | 'python -m pytest';
export type Plan = {
    root: string; manifest: string; digest: string; command: Command;
    commands: readonly Command[]; full: boolean;
};
export type Attempt = { command: Command; exitCode: number | null; elapsedMs: number; reason?: string };
export type Verification = {
    status: 'passed' | 'failed' | 'unverified' | 'cancelled' | 'skipped';
    command?: Command;
    attempts: Attempt[];
    repairs: number;
    reason: string;
};
const candidates: [string, Command][] = [
    ['package.json', 'npm test'], ['Cargo.toml', 'cargo test'], ['go.mod', 'go test ./...'],
    ['pytest.ini', 'python -m pytest'], ['pyproject.toml', 'python -m pytest']
];

// Fixed root commands only. Neither model text nor a shell result can supply
// a command. Pin the original manifest before granting the developer tools.
export function projectCheck(root = getWorkspaceRoot(), full = false): Plan | undefined {
    try { root = realpathSync(root); } catch { return; }
    for (const [manifest, command] of candidates) {
        const file = join(root, manifest);
        try {
            const stat = lstatSync(file, {throwIfNoEntry:false});
            if (!stat) continue;
            if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) return;
            const bytes = readFileSync(file);
            const content = bytes.toString('utf8').replace(/^\uFEFF/, '');
            const commands: Command[] = [command];
            if (manifest === 'package.json') {
                const scripts = JSON.parse(content)?.scripts;
                const script = scripts?.test;
                if (typeof script !== 'string' || !script.trim() ||
                    /^(?:echo\b|true\b|exit\b|:)/i.test(script.trim())) continue;
                const present = (key: string) => typeof scripts[key] === 'string' && scripts[key].trim();
                if (full && present('lint')) commands.unshift('npm run lint');
                if (full && present('typecheck')) commands.unshift('npm run typecheck');
                if (present('test:acceptance')) commands.push('npm run test:acceptance');
                if (full && present('build')) commands.push('npm run build');
            }
            if (manifest === 'pyproject.toml' && !/^\s*\[tool\.pytest(?:\.ini_options)?\]/m.test(content)) continue;
            return {root, manifest, command, commands, full, digest:createHash('sha256').update(bytes).digest('hex')};
        } catch { return; }
    }
}

export function sameChecks(plan: Plan, current: Plan | undefined): boolean {
    return current?.manifest === plan.manifest && current.digest === plan.digest &&
        current.commands.length === plan.commands.length &&
        current.commands.every((command, index) => command === plan.commands[index]);
}

const changed = 'Test manifest or workspace changed. Inspect the changes and run a fresh check.';
type Result = { attempt: Attempt; diagnostic: string };

function run(plan: Plan, timeout: number, signal: AbortSignal, env?: NodeJS.ProcessEnv): Promise<Result> {
    const start = performance.now();
    return new Promise(resolve => {
        const windows = process.platform === 'win32';
        const [bin, ...args] = plan.command.split(' ');
        // npm.cmd requires cmd.exe on Windows. Other runners use argv directly.
        const npmCmd = windows && bin === 'npm';
        const proc = spawn(npmCmd ? 'cmd.exe' : bin, npmCmd ? ['/d','/s','/c',plan.command] : args, {
            cwd: plan.root, env, stdio:['ignore','pipe','pipe'], detached:!windows, windowsHide:true
        });
        let tail = Buffer.alloc(0);
        const collect = (chunk: Buffer) => {
            tail = Buffer.concat([tail, chunk]).subarray(-8192);
        };
        proc.stdout.on('data', collect);
        proc.stderr.on('data', collect);
        let reason: string | undefined;
        function stop() {
            if (reason) return;
            reason = signal.aborted ? 'Check cancelled.' : 'Check timed out.';
            if (!proc.pid) return;
            if (windows) {
                const cleanup = spawn('taskkill', ['/pid', String(proc.pid), '/t', '/f'], {windowsHide:true, stdio:'ignore'});
                cleanup.once('error', () => proc.kill());
                cleanup.once('exit', code => { if (code) proc.kill(); });
            } else {
                try { process.kill(-proc.pid, 'SIGKILL'); } catch { proc.kill('SIGKILL'); }
            }
        }
        const timer = setTimeout(stop, timeout);
        signal.addEventListener('abort', stop, {once:true});
        if (signal.aborted) stop();
        proc.on('error', () => { reason ??= 'Test runner could not start.'; });
        proc.once('close', (code, killed) => {
            clearTimeout(timer);
            signal.removeEventListener('abort', stop);
            if (killed || code === null || code < 0) reason ??= 'Test runner did not finish.';
            if (code === 126 || code === 127 || code === 9009) reason ??= 'Test runner unavailable.';
            const diagnostic = mask(stripVTControlCharacters(tail.toString('utf8'))).slice(-4000);
            resolve({
                attempt: {command:plan.command, exitCode: code !== null && code >= 0 ? code : null,
                    elapsedMs: Math.round(performance.now() - start), ...(reason && {reason})},
                diagnostic
            });
        });
    });
}

export async function runProjectCheck(plan: Plan, confirm: (message: string) => Promise<boolean>,
    signal: AbortSignal, index = 0,
    options: { root?: string; env?: NodeJS.ProcessEnv; standalone?: boolean; guard?: () => boolean } = {}): Promise<Result> {
    if (!Number.isInteger(index) || !plan.commands[index]) throw new Error('No such project check.');
    plan = {...plan, command:plan.commands[index]};
    const unchanged = () => {
        const current = projectCheck(options.root ?? getWorkspaceRoot(), plan.full);
        return current?.root === plan.root && current.commands[index] === plan.command && sameChecks(plan, current);
    };
    const skip = (reason: string): Result => ({attempt: {command:plan.command, exitCode:null, elapsedMs:0, reason}, diagnostic:''});
    if (signal.aborted) return skip('Check cancelled.');
    if (!unchanged()) return skip(changed);
    if (commandPolicyError(plan.command)) return skip('Test command blocked by policy.');
    const configured = Number(process.env.SHELL_TIMEOUT_MS || 60000);
    const timeout = Number.isFinite(configured) ? Math.min(300000, Math.max(1000,configured)) : 60000;
    const prompt = 'Run the project check ' + plan.command + ' in ' + plan.root + '?\n' +
        'This executes workspace code. Timeout ' + timeout + ' ms.' +
        (options.standalone ? '' : ' A failed check may send a limited output excerpt to the coding model for repair.');
    if (!await confirm(prompt)) return skip('Test execution declined.');
    if (signal.aborted) return skip('Check cancelled.');
    if (!unchanged()) return skip(changed);
    if (options.guard && !options.guard()) return skip('Check inputs changed. Start a new verification.');
    let result;
    try { result = await run(plan, timeout, signal, options.env); }
    catch { return skip('Test runner could not start.'); }
    if (!unchanged()) return {...result, attempt:{...result.attempt, reason:changed}};
    return result;
}
