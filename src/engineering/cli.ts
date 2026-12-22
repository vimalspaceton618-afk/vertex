import type { ProposalOptions } from './proposal.js';
import { createInterface } from 'node:readline/promises';
import { ConfigManager } from '../core/config.js';
import { safeText } from '../defense/storage.js';
import { formatChecks, verifyProject, type Interaction } from './checks.js';

type Flags = { details?: boolean; json?: boolean; yes?: boolean; daemon?: boolean; run?: string };
type Output = { status: string };

async function interactiveCommand<T extends Output>(flags: Flags, terminal: boolean,
    execute: (io: Interaction) => Promise<T>, render: (result: T) => string, model = false) {
    const controller = new AbortController();
    const { signal } = controller;
    const interrupt = () => controller.abort();
    process.once('SIGINT', interrupt);
    process.once('SIGTERM', interrupt);
    const confirm = async (message: string) => {
        if (signal.aborted) return false;
        if (flags.yes) return true;
        if (!terminal) return false;
        const rl = createInterface({input: process.stdin, output: process.stderr, terminal: true});
        rl.once('SIGINT', interrupt);
        rl.once('close', interrupt);
        try {
            const answer = await rl.question(safeText(message) + '\nType yes to allow once [no] ', { signal });
            return answer.trim().toLowerCase() === 'yes';
        } finally {
            rl.removeListener('close', interrupt);
            rl.close();
        }
    };
    const write = (result: Output, text: string) => {
        process.stdout.write((flags.json ? JSON.stringify(result, null, 2) : safeText(text)) + '\n');
    };
    try {
        if (flags.daemon || flags.run !== undefined) throw new Error('Omit --daemon and --run for project commands.');
        ConfigManager.init({ readOnly: true, checksOnly: !model });
        // A project file cannot redirect these explicit CLI operations to a different checkout.
        process.env.VERTEX_WORKSPACE_ROOT = process.cwd();
        const progress = terminal && !flags.yes ? (text: string) => { process.stderr.write(safeText(text) + '\n'); } : undefined;
        const diagnostic = flags.details ? (text: string) => { process.stderr.write(safeText(text) + '\n'); } : undefined;
        const result = await execute({signal, confirm, progress, diagnostic});
        write(result, render(result));
        if (signal.aborted || result.status === 'cancelled') process.exitCode = 130;
        else if (!['planned', 'proposed', 'passed', 'applied'].includes(result.status)) process.exitCode = 2;
    } catch (error) {
        const reason = signal.aborted ? 'Interrupted.' : error instanceof Error ? safeText(error.message) : 'Project operation failed.';
        const result = {status: signal.aborted ? 'cancelled' : 'error', reason};
        write(result, '[Vertex] ' + reason);
        process.exitCode = signal.aborted ? 130 : 1;
    } finally {
        process.removeListener('SIGINT', interrupt);
        process.removeListener('SIGTERM', interrupt);
    }
}

export function runVerifyCli(flags: Flags, terminal: boolean, options: { plan?: boolean; full?: boolean }) {
    return interactiveCommand(flags, terminal, io => verifyProject(io, options), formatChecks);
}

export async function runProposalCli(flags: Flags, terminal: boolean, options: ProposalOptions) {
    const { runProposal, formatProposal } = await import('./proposal.js');
    return interactiveCommand(flags, terminal, io => runProposal(options, io), formatProposal, !options.from);
}
