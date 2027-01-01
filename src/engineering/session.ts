import { applyChecked } from './apply.js';
import type { Interaction } from './checks.js';
import type { Proposal } from './patch.js';
import { formatProposal, proposalReport, propose } from './proposal.js';
import { comparePatch, type Trial } from './trial.js';

const usage = 'Attach source files with /attach and enter /propose [--full] <task>.\n' +
    'Use /propose [--full] --from fix.json for a local proposal or /propose --discard to clear it.';

// The terminal keeps one preview in memory. A new preview, /clear or exit
// discards it. Neither model output nor the workspace store can grant approval.
export class ProposalSession {
    private pending?: {proposal: Proposal; trial?: Trial};

    async handle(query: string, paths: string[], io: Interaction) {
        if (/^\/propose(?:\s|$)/i.test(query)) {
            const args = query.slice('/propose'.length).trim();
            if (args === '--discard') {
                this.pending = undefined;
                return 'Proposal discarded.';
            }
            const full = /^--full(?:\s|$)/.test(args);
            const body = full ? args.slice('--full'.length).trim() : args;
            const local = body.match(/^--from\s+(.+)$/);
            if (!body || (!local && (body.startsWith('--') || !paths.length))) return usage;
            const options = local ?
                {from:local[1].replace(/^(["'])(.*)\1$/, '$2'), full} :
                {task:body, file:paths, full};
            const proposal = await propose(options, io);
            io.signal.throwIfAborted();
            this.pending = {proposal};
            const next = proposal.plan ? '\nRun /verify ' + proposal.id.slice(0, 8) + ' to compare the two versions.' : '';
            return {text:formatProposal(proposalReport(proposal)) + next, failed:false, usedFiles:!local};
        }
        const match = query.match(/^\/(verify|apply)\s+([a-f0-9]{8}|[a-f0-9]{24})$/i);
        const pending = this.pending;
        if (!match || !pending || !pending.proposal.id.startsWith(match[2].toLowerCase()))
            throw new Error('Use the ID shown with the current /propose preview.');
        const {proposal} = pending;
        if (match[1].toLowerCase() === 'verify') {
            pending.trial = undefined;
            const trial = await comparePatch(proposal, io);
            io.signal.throwIfAborted();
            pending.trial = trial;
            const passed = trial.status === 'passed';
            const next = passed ? '\nRun /apply ' + proposal.id.slice(0, 8) + ' to approve the reviewed files.' : '';
            return {text:formatProposal(proposalReport(proposal, trial)) + next, failed:!passed};
        }
        if (!pending.trial) throw new Error('Compare this proposal first with /verify ' + proposal.id.slice(0, 8) + '.');
        await applyChecked(proposal, pending.trial, proposal.id, io);
        this.pending = undefined;
        return 'Applied proposal ' + proposal.id + '\n' + proposal.changes.map(change => '  ' + change.source.path).join('\n');
    }
}
