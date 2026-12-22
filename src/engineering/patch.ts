import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { createTwoFilesPatch, FILE_HEADERS_ONLY } from 'diff';
import { projectCheck, type Plan } from '../core/agent/project-check.js';

export type Edit = { path: string; find: string; replace: string };
export type Source = {
    path: string; text: string; mode: number; identity: string; editable: boolean;
};
export type Change = { source: Source; updated: string; diff: string };
export type Proposal = {
    root: string; id: string; plan?: Plan; full: boolean;
    changes: Change[]; edits: Edit[]; context: Source[];
};

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const maxFileBytes = 128 * 1024;
const unsafe = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]|\r(?!\n)|[\ud800-\udfff]/u;
const sourceType = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|swift|[ch](?:pp)?|cs|php|rb|css|scss|html|vue|svelte)$/i;
const protectedPath = /(?:^|[\/._-])(?:tests?|specs?|fixtures?|checks?|verify|config|setup|acceptance|build|__tests__|mocks?|snapshots?|e2e|conftest|benchmark)(?:[\/._-]|$)/i;

export const digest = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');

export function sourcePath(value: unknown): string {
    if (typeof value !== 'string' || !value.trim() || value.length > 320 || value !== value.trim() ||
        isAbsolute(value) || unsafe.test(value) || /[:\r\n\t]/.test(value)) {
        throw new Error('Choose a workspace-relative source path.');
    }
    const path = value.replace(/\\/g, '/').replace(/^\.\//, '');
    if (path.split('/').some(part => !part || part.startsWith('.') || /[. ]$/.test(part) ||
        /^(?:node_modules|vendor|dist|target|build|coverage|out|(?:secrets?|credentials?)(?:\..*)?|__pycache__)$/i.test(part))) {
        throw new Error('Hidden, generated, dependency and parent paths are excluded.');
    }
    return path;
}

// Check the entire path, then bound the read and compare the opened descriptor.
// A symlink, hard link or replacement must never silently change a reviewed file.
export function readRegular(file: string, limit: number) {
    const before = lstatSync(file, {bigint: true});
    if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(limit))
        throw new Error('Expected an unlinked regular file within the size limit.');
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
        const opened = fstatSync(fd, {bigint:true});
        if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.nlink !== 1n)
            throw new Error('File changed while opening.');
        const bytes = Buffer.alloc(Number(before.size));
        let offset = 0;
        while (offset < bytes.length) {
            const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
            if (!count) throw new Error('File changed while reading.');
            offset += count;
        }
        for (const stat of [fstatSync(fd, {bigint:true}), lstatSync(file, {bigint:true})]) {
            if (!stat.isFile() || stat.nlink !== 1n || stat.ino !== before.ino || stat.dev !== before.dev ||
                stat.size !== before.size || stat.mtimeNs !== before.mtimeNs || stat.mode !== before.mode)
                throw new Error('File changed while reading.');
        }
        return {bytes, mode:Number(before.mode & 0o777n), identity:before.dev + ':' + before.ino};
    } finally { closeSync(fd); }
}

function input(root: string, path: string, limit: number) {
    const file = join(root, path);
    if (realpathSync(file) !== file || relative(root, file).split(sep).join('/') !== path)
        throw new Error('Use an unlinked file inside the workspace.');
    let current = root;
    for (const part of path.split('/')) {
        current = join(current, part);
        if (lstatSync(current).isSymbolicLink()) throw new Error('Linked paths are excluded.');
    }
    const {bytes, ...metadata} = readRegular(file, limit);
    if (realpathSync(file) !== file) throw new Error('Source path changed while reading.');
    const text = decoder.decode(bytes);
    if (unsafe.test(text)) throw new Error('Binary data and unsafe text controls are excluded.');
    return {path, text, ...metadata};
}

export function readSource(root: string, name: string): Source {
    const path = sourcePath(name);
    if (!sourceType.test(path)) throw new Error('Choose an existing source file of a supported type.');
    return {...input(root, path, maxFileBytes), editable: !protectedPath.test(path)};
}

export function readProposal(root: string, name: string): Edit[] {
    const path = sourcePath(name);
    if (!/\.json$/i.test(path)) throw new Error('Choose a workspace-relative JSON proposal.');
    return parseEdits(input(root, path, 1024 * 1024).text);
}

export function parseEdits(value: string): Edit[] {
    let data;
    try { data = JSON.parse(value.replace(/^\uFEFF/, '')); }
    catch { throw new Error('Expected a JSON proposal containing an edits array.'); }
    if (!Array.isArray(data?.edits) || data.edits.length < 1 || data.edits.length > 32)
        throw new Error('A proposal needs 1–32 exact replacements.');
    return data.edits.map((edit: Partial<Edit>) => {
        const {path, find, replace} = edit ?? {};
        if (typeof find !== 'string' || !find.trim() || typeof replace !== 'string' ||
            unsafe.test(find) || unsafe.test(replace) || find === replace)
            throw new Error('Each edit needs distinct, safe find and replace strings.');
        return {path: sourcePath(path), find, replace};
    });
}

export function selectSources(root: string, paths: string[]): Source[] {
    const unique = new Set(paths.map(sourcePath));
    if (!unique.size || unique.size > 12) throw new Error('Select 1–12 files using --file or /attach.');
    const sources = [...unique].sort().map(path => readSource(root, path));
    if (!sources.some(file => file.editable)) throw new Error('Tests and configuration are read-only. Select a source file to edit.');
    return sources;
}

function changeFor(source: Source, edits: Edit[]): Change {
    const {path, text} = source;
    const eol = text.includes('\r\n') && !text.replaceAll('\r\n', '').includes('\n') ? '\r\n' : '\n';
    const normalize = (value: string) => value.replace(/\r?\n/g, eol);
    const spans = edits.map(edit => {
        const find = normalize(edit.find);
        const start = text.indexOf(find);
        if (start < 0 || text.indexOf(find, start + 1) >= 0)
            throw new Error('Each replacement must match exactly once in ' + path + '.');
        return {start, end:start + find.length, value:normalize(edit.replace)};
    }).sort((a, b) => b.start - a.start);
    let updated = text;
    let boundary = text.length;
    for (const span of spans) {
        if (span.end > boundary) throw new Error('Overlapping edits in ' + path + '.');
        updated = updated.slice(0, span.start) + span.value + updated.slice(span.end);
        boundary = span.start;
    }
    if (!updated.trim() || updated === text || Buffer.byteLength(updated) > maxFileBytes)
        throw new Error('A replacement would empty, exceed the size limit or make no change to ' + path + '.');
    const diff = createTwoFilesPatch('a/' + path, 'b/' + path, text, updated, '', '', {
        context: 3, maxEditLength: 2000, timeout: 1000, headerOptions: FILE_HEADERS_ONLY
    });
    if (!diff) throw new Error('The diff is too large. Propose a smaller change.');
    return {source, updated, diff};
}

export function preparePatch(root: string, context: Source[], edits: Edit[], full = false): Proposal {
    const grouped = new Map<Source, Edit[]>();
    for (const edit of edits) {
        const file = context.find(source => source.path === edit.path);
        if (!file?.editable) throw new Error('The proposal targets an unselected or read-only file.');
        if (!grouped.has(file)) grouped.set(file, []);
        grouped.get(file)!.push(edit);
    }
    const changes = [...grouped].sort(([a], [b]) => a.path < b.path ? -1 : 1)
        .map(([source, items]) => changeFor(source, items));
    if (!changes.length || changes.reduce((n, item) => n + Buffer.byteLength(item.diff), 0) > 128 * 1024)
        throw new Error('Choose a smaller, nonempty patch for review.');
    const plan = projectCheck(root, full);
    const id = digest(JSON.stringify([root, full, plan?.digest, plan?.commands,
        changes.map(({source, updated}) => [source.path, source.mode, source.text, updated])
    ])).slice(0, 24);
    return {root, id, plan, full, changes, edits, context};
}

export function assertFresh(proposal: Proposal) {
    for (const source of proposal.context) {
        const current = readSource(proposal.root, source.path);
        if (current.identity !== source.identity || current.mode !== source.mode || current.text !== source.text)
            throw new Error('A selected file changed since review. Generate a fresh proposal.');
    }
}
