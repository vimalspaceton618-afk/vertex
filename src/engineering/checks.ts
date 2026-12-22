import { projectCheck, runProjectCheck, type Attempt, type Command, type Plan } from '../core/agent/project-check.js';
import { commandPolicyError } from '../tools/Shell.js';
import { getWorkspaceRoot } from '../tools/PathSecurity.js';

export type Interaction = {
    signal: AbortSignal;
    confirm: (question: string) => Promise<boolean>;
    progress?: (message: string) => void;
    diagnostic?: (message: string) => void;
};

export type CheckReport = {
    status: 'planned' | 'passed' | 'failed' | 'unverified' | 'cancelled';
    manifest?: string;
    commands: readonly Command[];
    attempts: Attempt[];
    reason: string;
};

export function checkPlan(plan?: Plan): CheckReport {
    const commands = plan?.commands ?? [];
    const blocked = commands.find(command => commandPolicyError(command));
    const reason = !plan ? 'No supported root test command. Check package.json, Cargo.toml, go.mod or pytest configuration.' :
        blocked ? blocked + ' is blocked by command policy.' : 'Plan only. No commands were executed.';
    return { status: !plan || blocked ? 'unverified' : 'planned', manifest: plan?.manifest, commands, attempts: [], reason };
}

export async function runChecks(plan: Plan, io: Interaction, options: {
    env?: NodeJS.ProcessEnv; guard?: () => boolean; label?: string;
} = {}): Promise<CheckReport> {
    const report = checkPlan(plan);
    if (report.status !== 'planned') return report;
    const finish = (status: CheckReport['status'], reason: string): CheckReport => ({...report, status, reason});
    for (const [index, command] of plan.commands.entries()) {
        if (io.signal.aborted) return finish('cancelled', 'Verification cancelled.');
        io.progress?.([options.label, (index + 1) + '/' + plan.commands.length, command].filter(Boolean).join(' · '));
        const { attempt, diagnostic } = await runProjectCheck(plan, io.confirm, io.signal, index, {
            root: plan.root, standalone: true, env: options.env, guard: options.guard
        });
        report.attempts.push(attempt);
        if (io.signal.aborted) return finish('cancelled', 'Verification cancelled.');
        if (attempt.reason || attempt.exitCode === null)
            return finish('unverified', attempt.reason || 'The command did not finish.');
        if (options.guard && !options.guard()) return finish('unverified', 'Check inputs changed during execution.');
        if (attempt.exitCode !== 0) {
            if (diagnostic) io.diagnostic?.([options.label, command, diagnostic].filter(Boolean).join('\n'));
            return finish('failed', command + ' exited ' + attempt.exitCode + '.');
        }
    }
    return finish('passed', 'All planned commands exited successfully.');
}

export async function verifyProject(io: Interaction, options: { plan?: boolean; full?: boolean }) {
    const plan = projectCheck(getWorkspaceRoot(), options.full);
    if (!plan || options.plan) return checkPlan(plan);
    return runChecks(plan, io);
}

export function formatChecks(report: CheckReport, label = 'Project checks'): string {
    const heading = [label, report.status, report.manifest].filter(Boolean).join(' · ');
    const steps = report.commands.map((command, i) => {
        const attempt = report.attempts[i];
        const result = !attempt ? report.status === 'planned' ? 'planned' : 'not run' :
            attempt.reason || attempt.exitCode === null ? 'unverified' : 'exit ' + attempt.exitCode;
        const elapsed = attempt?.exitCode != null ? ' · ' + attempt.elapsedMs + ' ms' : '';
        return '  ' + (i + 1) + '. ' + command + ' · ' + result + elapsed;
    });
    return [heading, ...steps, report.reason].join('\n');
}
