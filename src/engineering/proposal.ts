import { realpathSync } from 'node:fs';
import { getWorkspaceRoot } from '../tools/PathSecurity.js';
import { applyChecked } from './apply.js';
import { formatChecks, type Interaction } from './checks.js';
import { requestEdits } from './model.js';
import { assertFresh, preparePatch, readProposal, selectSources, type Proposal } from './patch.js';
import { comparePatch, type Trial } from './trial.js';

export type ProposalOptions = {
    task?: string; file?: string[]; from?: string; full?: boolean; check?: boolean; apply?: string;
};

export async function propose(options: ProposalOptions, io: Interaction): Promise<Proposal> {
    const root = realpathSync(getWorkspaceRoot());
    if (options.apply && !options.from)
        throw new Error('Use --apply with --from and the ID of the reviewed local proposal.');
    if (options.from && options.task) throw new Error('Choose a task or --from, not both.');
    if (!options.from && !options.task?.trim()) throw new Error('Provide a coding task and --file, or use --from edits.json.');
    const supplied = options.from ? readProposal(root, options.from) : undefined;
    const paths = options.file?.length ? options.file : supplied?.map(item => item.path) ?? [];
    const context = selectSources(root, paths);
    const edits = supplied ?? await requestEdits(options.task!, context, io);
    io.signal.throwIfAborted();
    const patch = preparePatch(root, context, edits, options.full);
    assertFresh(patch);
    if (options.apply !== undefined && options.apply !== patch.id)
        throw new Error('Proposal ID mismatch. Review a fresh diff before running checks or applying changes.');
    return patch;
}

export function proposalReport(proposal: Proposal, trial?: Trial, applied = false) {
    const {id, edits, changes, full, plan} = proposal;
    return {
        id, full, status:applied ? 'applied' : trial?.status ?? 'proposed',
        files:changes.map(change => change.source.path), edits,
        diff:changes.map(change => change.diff).join(''),
        commands:plan?.commands ?? [], before:trial?.before, after:trial?.after, applied,
        reason:trial?.reason ?? 'Preview only. No checks ran and no working files were replaced.'
    };
}

export function formatProposal(report: ReturnType<typeof proposalReport>) {
    const {id, files, diff, before, after, applied, commands, reason, status} = report;
    return [
        'Proposal ' + id + ' · ' + files.length + (files.length === 1 ? ' file' : ' files') + ' · ' + status,
        diff.trimEnd(),
        before && formatChecks(before, 'Before'),
        after && formatChecks(after, 'After'),
        !before && (commands.length ? 'Checks · ' + commands.join(' → ') : 'No supported test command found.'),
        reason,
        applied ? 'Replaced the reviewed working files. The Git index is unchanged.' :
            status === 'passed' && 'Checked in temporary copies. No working files were replaced.'
    ].filter(Boolean).join('\n');
}

export async function runProposal(options: ProposalOptions, io: Interaction) {
    const proposal = await propose(options, io);
    if (!options.check && !options.apply) return proposalReport(proposal);
    io.progress?.(formatProposal(proposalReport(proposal)));
    const trial = await comparePatch(proposal, io);
    if (options.apply && trial.status === 'passed') {
        await applyChecked(proposal, trial, options.apply, io);
        return proposalReport(proposal, trial, true);
    }
    return proposalReport(proposal, trial);
}
