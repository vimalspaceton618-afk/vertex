import { chmodSync, mkdtempSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { assertFresh, readRegular, readSource, type Change, type Proposal } from './patch.js';
import type { Interaction } from './checks.js';
import { assertRevision, type Trial } from './trial.js';

type Staged = {
    change: Change; file: string; dir: string; backup: string; staged: string;
    replacementId: string; keepBackup: boolean;
};

function remove(path: string) {
    try { unlinkSync(path); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
}

function stage(root: string, change: Change): Staged {
    const file = join(root, change.source.path);
    const dir = mkdtempSync(join(dirname(file), '.vertex-apply-'));
    const backup = join(dir, 'original');
    const staged = join(dir, 'replacement');
    try {
        // Keep a recoverable original alongside every destination until the whole
        // set has been committed. Neither staging nor rollback uses the Git index.
        writeFileSync(backup, change.source.text, {flag:'wx', mode:0o600, flush:true});
        writeFileSync(staged, change.updated, {flag:'wx', mode:0o600, flush:true});
        if (process.platform !== 'win32') chmodSync(staged, change.source.mode);
        const replacementId = readRegular(staged, 128 * 1024).identity;
        return {change, file, dir, backup, staged, replacementId, keepBackup:false};
    } catch (error) {
        remove(staged);
        remove(backup);
        rmdirSync(dir);
        throw error;
    }
}

function assertReplacement(root: string, item: Staged) {
    const {source, updated} = item.change;
    const current = readSource(root, source.path);
    if (current.identity !== item.replacementId || current.text !== updated || current.mode !== source.mode)
        throw new Error('An applied file changed independently.');
}

// Renames are atomic per file, not across files. On errors, only restore
// replacements that still have our identity, contents and permission bits.
export function commitChanges(proposal: Proposal, rename: typeof renameSync = renameSync) {
    const {root, changes} = proposal;
    const staged: Staged[] = [];
    const committed: Staged[] = [];
    assertFresh(proposal);
    try {
        for (const change of changes) staged.push(stage(root, change));
        assertFresh(proposal);
        for (const item of staged) {
            const {source} = item.change;
            const current = readSource(root, source.path);
            if (current.identity !== source.identity || current.text !== source.text || current.mode !== source.mode)
                throw new Error('A file changed during apply.');
            rename(item.staged, item.file);
            committed.push(item);
        }
        for (const item of staged) assertReplacement(root, item);
    } catch (error) {
        const retained: string[] = [];
        for (const item of committed.reverse()) {
            try {
                assertReplacement(root, item);
                const saved = readRegular(item.backup, 128 * 1024);
                if (saved.bytes.toString('utf8') !== item.change.source.text) throw new Error('Backup changed.');
                if (process.platform !== 'win32') chmodSync(item.backup, item.change.source.mode);
                renameSync(item.backup, item.file);
            } catch {
                item.keepBackup = true;
                retained.push(item.backup);
            }
        }
        if (retained.length) throw new Error('Apply interrupted. Review the preserved originals at ' + retained.join(', '));
        throw error;
    } finally {
        for (const item of staged) {
            remove(item.staged);
            if (!item.keepBackup) {
                remove(item.backup);
                rmdirSync(item.dir);
            }
        }
    }
}

export async function applyChecked(proposal: Proposal, trial: Trial, id: string, io: Interaction) {
    if (proposal.id !== id || trial.checkedId !== id || trial.status !== 'passed' || !trial.revision)
        throw new Error('Apply requires the matching proposal ID and a passed comparison.');
    const names = proposal.changes.map(item => item.source.path).join('\n');
    const question = 'Apply checked proposal ' + id + ' to ' + proposal.root + '?\n' + names + '\nThis replaces the listed working files.';
    if (io.signal.aborted || !await io.confirm(question)) throw new Error('Apply declined. No working files replaced.');
    await assertRevision(proposal, trial.revision, io.signal);
    commitChanges(proposal);
}
