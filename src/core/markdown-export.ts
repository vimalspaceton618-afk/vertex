import { realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';

export async function saveNewMarkdown(destination: string, content: string): Promise<string> {
    const fileName = path.basename(destination);
    if (!fileName.toLowerCase().endsWith('.md')) {
        throw new Error('The destination must be a .md file.');
    }
    if (process.platform === 'win32') {
        if (/^[a-z]:[^\\/]/i.test(destination) || /^[\\/]{2}/.test(destination)) {
            throw new Error('Use a local path such as D:\\Vertex-Audit-Report.md.');
        }
        const relative = destination.replace(/^[a-z]:/i, '');
        if (/[:<>|"*?]/.test(relative) || /^(?:CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³]) *\./i.test(fileName)) {
            throw new Error('The path must identify a regular local file.');
        }
    }
    if (!content.trim()) throw new Error('There is no Markdown content to save.');

    const absolute = path.resolve(destination);
    const directory = await realpath(path.dirname(absolute));
    const resolvedPath = path.join(directory, fileName);
    try {
        await writeFile(resolvedPath, content, { encoding: 'utf8', flag: 'wx' });
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
            throw new Error(`A file already exists at ${resolvedPath}. Choose a different name.`, { cause: error });
        }
        throw error;
    }
    return resolvedPath;
}
