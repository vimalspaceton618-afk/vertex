import { createHash } from 'node:crypto';
import {
    chmodSync, constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync,
    readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { projectCheck, sameChecks } from '../core/agent/project-check.js';
import { checkPlan, runChecks, type CheckReport, type Interaction } from './checks.js';
import { assertFresh, readRegular, type Proposal } from './patch.js';

// Two independent copies of the working files, including unstaged edits.
// This protects the working tree from normal relative writes. It is not an OS sandbox.
const generated = /^(?:\.git|\.hg|\.svn|\.vertex.*|\.cortex.*|\.cache|\.next|\.venv|\.tox|\.pytest_cache|\.mypy_cache|__pycache__|coverage|dist|target|build|out)$/i;
const privateName = /^(?:\.env(?:\..*)?|\.ssh|\.aws|\.gnupg|\.netrc|\.npmrc|\.pypirc|\.docker|\.yarnrc.*|credentials?(?:\..*)?|secrets?(?:\..*)?|id_(?:rsa|ed25519)|.*\.(?:key|pem|p12|pfx|jks))$/i;
const maxBytes = 512 * 1024 * 1024;
const maxEntries = 50000;

function inside(root: string, file: string) {
    const rel = relative(root, file);
    return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

type Copies = { before: string; after: string; edits: Map<string,string> };

async function snapshot(root: string, signal: AbortSignal, copies?: Copies) {
    if (realpathSync(root) !== root) throw new Error('The project root changed.');
    const original = createHash('sha256');
    const proposed = createHash('sha256');
    let entries = 0, bytes = 0, matched = 0;
    const pending = [''];
    while (pending.length) {
        const dir = pending.pop()!;
        const folder = join(root, dir);
        if (realpathSync(folder) !== folder) throw new Error('A project directory changed.');
        for (const name of readdirSync(folder).sort()) {
            if (++entries % 128 === 0) await setImmediate();
            signal.throwIfAborted();
            if (entries > maxEntries) throw new Error('Project preview exceeds 50,000 entries.');
            const path = dir ? dir + '/' + name : name;
            const dependency = path.split('/').includes('node_modules');
            // Installed packages can require modules such as dockerode/lib/secret.js.
            const packageModule = dependency && /^(?:secrets?|credentials?)\.[cm]?js$/i.test(name);
            if ((privateName.test(name) && !packageModule) || name === '.git' || name === '.cache' ||
                (!dependency && (generated.test(name) || /\.(?:log|tsbuildinfo|pyc)$/i.test(name)))) continue;
            if (!copies && dependency) continue;
            const file = join(root, path);
            const info = lstatSync(file);
            const before = copies && join(copies.before, path);
            const after = copies && join(copies.after, path);
            if (info.isSymbolicLink()) {
                // npm's Unix launcher links stay entirely inside the copied dependencies.
                const link = readlinkSync(file);
                const resolved = realpathSync(file);
                if (!dependency || !dir.endsWith('/.bin') || isAbsolute(link) ||
                    !inside(join(root, dir, '..'), resolved) || !lstatSync(resolved).isFile())
                    throw new Error('Unsupported project link. Preview needs regular files or npm bin links.');
                if (before && after) {
                    const target = relative(dirname(file), resolved);
                    symlinkSync(target, before, 'file');
                    symlinkSync(target, after, 'file');
                }
                continue;
            }
            if (info.isDirectory()) {
                pending.push(path);
                if (before && after) {
                    mkdirSync(before, {mode:0o700});
                    mkdirSync(after, {mode:0o700});
                }
                continue;
            }
            bytes += info.size;
            if (bytes > maxBytes) throw new Error('Project preview exceeds 512 MiB.');
            const input = readRegular(file, 32 * 1024 * 1024);
            const replacement = copies?.edits.get(path);
            if (replacement !== undefined) matched++;
            const edited = replacement === undefined ? input.bytes : Buffer.from(replacement);
            if (!dependency) {
                original.update(JSON.stringify([path,input.mode,input.bytes.length])).update(input.bytes);
                proposed.update(JSON.stringify([path,input.mode,edited.length])).update(edited);
            }
            if (before && after) {
                writeFileSync(before, input.bytes, {flag:'wx', mode:0o600});
                if (replacement === undefined) copyFileSync(before, after, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
                else writeFileSync(after, edited, {flag:'wx', mode:0o600});
                if (process.platform !== 'win32') {
                    chmodSync(before, input.mode);
                    chmodSync(after, input.mode);
                }
            }
        }
    }
    if (copies && matched !== copies.edits.size)
        throw new Error('The temporary copy did not include every proposed edit.');
    return {before:original.digest('hex'), after:proposed.digest('hex')};
}

function testEnvironment(home: string, root: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
        HOME:home, USERPROFILE:home, APPDATA:home, LOCALAPPDATA:home, TMPDIR:home, TMP:home, TEMP:home,
        CI:'true', npm_config_update_notifier:'false', npm_config_cache:join(home, 'npm-cache'),
        GIT_CEILING_DIRECTORIES:dirname(home), PYTHONDONTWRITEBYTECODE:'1',
        PATH:(process.env.PATH ?? '').split(delimiter).filter(p => isAbsolute(p) && !inside(root,p)).join(delimiter)
    };
    for (const key of ['SystemRoot','WINDIR','SystemDrive','ComSpec','PATHEXT','LANG','LC_ALL','TZ']) {
        if (process.env[key]) env[key] = process.env[key];
    }
    return env;
}

export type Trial = {
    status: 'passed' | 'failed' | 'unverified' | 'cancelled';
    reason: string;
    before?: CheckReport;
    after?: CheckReport;
    revision?: string;
    checkedId?: string;
};

export async function assertRevision(proposal: Proposal, expected: string, signal: AbortSignal) {
    const current = await snapshot(proposal.root, signal);
    if (current.before !== expected) throw new Error('The project changed. Review and check a fresh proposal.');
    assertFresh(proposal);
    signal.throwIfAborted();
}

export async function comparePatch(proposal: Proposal, io: Interaction): Promise<Trial> {
    const {plan, root, changes} = proposal;
    const {signal} = io;
    const initial = checkPlan(plan);
    if (!plan || initial.status !== 'planned') return {status:'unverified', reason:initial.reason};
    assertFresh(proposal);
    const question = 'Run ' + plan.commands.join(', ') + ' on two temporary copies of ' + root +
        ' (current and proposed)?\nTests execute project and proposed code with your account permissions. ' +
        'Copies do not isolate network or system access. Only approve trusted code.';
    if (signal.aborted || !await io.confirm(question) || signal.aborted)
        return {status:signal.aborted ? 'cancelled' : 'unverified', reason:'Comparison was not approved.'};
    assertFresh(proposal);
    const parent = realpathSync(tmpdir());
    if (inside(root, parent)) throw new Error('Choose a system temporary directory outside this workspace.');
    const temp = mkdtempSync(join(parent, 'vertex-trial-'));
    const owner = lstatSync(temp, {bigint:true});
    const make = (name: string) => {
        const dir = join(temp, name);
        mkdirSync(dir, {mode:0o700});
        return dir;
    };
    try {
        io.progress?.('Preparing two independent working copies…');
        const copies = {before:make('before'), after:make('after'),
            edits:new Map(changes.map(change => [change.source.path, change.updated]))};
        const revisions = await snapshot(root, signal, copies);
        assertFresh(proposal);
        const run = async (side: 'before' | 'after'): Promise<CheckReport> => {
            const dir = copies[side];
            const copied = projectCheck(dir, plan.full);
            if (!copied || !sameChecks(plan, copied) || (await snapshot(dir, signal)).before !== revisions[side])
                throw new Error('The copied project no longer matches the reviewed inputs.');
            const result = await runChecks(copied, {...io, confirm:async () => true}, {
                env:testEnvironment(make(side + '-home'), root), label:side === 'before' ? 'Before' : 'After'
            });
            if (!signal.aborted && (await snapshot(dir, signal)).before !== revisions[side])
                return {...result, status:'unverified', reason:'A check changed project inputs in the temporary copy.'};
            return result;
        };
        const before = await run('before');
        if (before.status !== 'passed' && before.status !== 'failed')
            return {before, status:signal.aborted ? 'cancelled' : 'unverified', reason:before.reason};
        const after = await run('after');
        if (after.status !== 'passed') return {before, after,
            status:after.status === 'planned' ? 'unverified' : after.status, reason:after.reason};
        await assertRevision(proposal, revisions.before, signal);
        return {before, after, status:'passed', revision:revisions.before, checkedId:proposal.id,
            reason:before.status === 'failed' ? 'A failing check now passes. All proposed checks passed.' :
                'Checks passed before and after. They do not demonstrate a fix.'};
    } finally {
        const current = lstatSync(temp, {bigint:true, throwIfNoEntry:false});
        if (current?.dev !== owner.dev || current.ino !== owner.ino || !current.isDirectory())
            throw new Error('The temporary project directory changed. Inspect it manually.');
        rmSync(temp, {recursive:true, force:true, maxRetries:8});
    }
}
