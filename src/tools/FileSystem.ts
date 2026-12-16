import { Tool } from './Tool.js';
import * as fs from 'fs/promises';
import * as path from 'path';
import { resolveInsideWorkspace } from './PathSecurity.js';
import { SharedContext } from '../core/agent/SharedContext.js';

export class ReadFileTool extends Tool {
    name = "read_file";
    description = "Reads the contents of a local file.";
    schema = {
        type: "object",
        properties: {
            filePath: { type: "string", description: "Absolute or relative path to the file" }
        },
        required: ["filePath"],
        additionalProperties: false
    };

    async execute(args: { filePath: string }): Promise<string> {
        try {
            const resolvedPath = resolveInsideWorkspace(args.filePath);
            
            // Safety check: is it a directory?
            const stats = await fs.stat(resolvedPath);
            if (stats.isDirectory()) {
                return `[IS_DIRECTORY]: ${args.filePath} is a directory. Use the "list_directory" tool to see its contents.`;
            }

            const data = await fs.readFile(resolvedPath, 'utf-8');
            SharedContext.touchFile(resolvedPath);
            return data;
        } catch (error: any) {
            return `[FILE READ ERROR]: ${error.message}`;
        }
    }
}

export class WriteFileTool extends Tool {
    constructor(private readonly hooks?: {
        permitted?: (file: string) => boolean;
        written: (file: string, content: string) => void;
    }) { super(); }
    name = "write_file";
    description = "Write one workspace file without a shell. Use overwrite=false for a new report.";
    schema = {
        type: "object",
        properties: {
            filePath: { type: "string", description: "Absolute or relative path to the file" },
            content: { type: "string", description: "The content to write into the file" },
            overwrite: { type: "boolean", description: "Set false to create only and preserve any existing file. Defaults to true for edits." }
        },
        required: ["filePath", "content"],
        additionalProperties: false
    };

    async execute(args: { filePath: string; content: string; overwrite?: boolean }, requestConfirmation: (msg: string) => Promise<boolean>, signal?: AbortSignal): Promise<string> {
        try {
            const resolvedPath = resolveInsideWorkspace(args.filePath);
            if (this.hooks?.permitted && !this.hooks.permitted(resolvedPath))
                return '[FILE WRITE ERROR]: Outside the repair scope or changed since the previous edit.';
            const createOnly = args.overwrite === false;
            const operation = createOnly ? 'create a new file at' : 'create or overwrite the file at';
            if (signal?.aborted || !await requestConfirmation(`Allow VERTEX to ${operation} ${resolvedPath}?`) || signal?.aborted) {
                return "[OPERATION CANCELLED BY USER]";
            }
            if (resolveInsideWorkspace(args.filePath) !== resolvedPath ||
                (this.hooks?.permitted && !this.hooks.permitted(resolvedPath))) {
                return "[FILE WRITE ERROR]: Destination changed after approval.";
            }
            if (!createOnly) await fs.mkdir(path.dirname(resolvedPath), { recursive: true });
            await fs.writeFile(resolvedPath, args.content, {
                encoding: 'utf8', flag: createOnly ? 'wx' : 'w'
            });
            this.hooks?.written(resolvedPath, args.content);
            SharedContext.touchFile(resolvedPath);
            SharedContext.appendAudit({ event: "write_file", filePath: resolvedPath });
            return `Successfully written to ${resolvedPath}`;
        } catch (error: any) {
            return `[FILE WRITE ERROR]: ${error.message}`;
        }
    }
}

export class DeleteTool extends Tool {
    name = "delete_file_or_dir";
    description = "Deletes a file or directory permanently from the host system.";
    schema = {
        type: "object",
        properties: {
            targetPath: { type: "string", description: "Absolute or relative path to the file or directory" }
        },
        required: ["targetPath"],
        additionalProperties: false
    };

    async execute(args: { targetPath: string }, requestConfirmation: (msg: string) => Promise<boolean>): Promise<string> {
        try {
            const resolvedPath = resolveInsideWorkspace(args.targetPath);
            const approved = await requestConfirmation(`[DANGER] Allow VERTEX to permanently DELETE ${resolvedPath}?`);
            if (!approved) return "[OPERATION CANCELLED BY USER]";
            
            await fs.rm(resolvedPath, { recursive: true, force: true });
            SharedContext.appendAudit({ event: "delete_path", targetPath: resolvedPath });
            return `Successfully deleted ${args.targetPath}`;
        } catch (error: any) {
            return `[DELETE ERROR]: ${error.message}`;
        }
    }
}

export class ListDirTool extends Tool {
    name = "list_directory";
    description = "Lists files and folders inside a given directory. Helps you navigate the system.";
    schema = {
        type: "object",
        properties: {
            dirPath: { type: "string", description: "Absolute or relative path to the directory" }
        },
        required: ["dirPath"],
        additionalProperties: false
    };

    async execute(args: { dirPath: string }): Promise<string> {
        try {
            const resolvedPath = resolveInsideWorkspace(args.dirPath);
            const files = await fs.readdir(resolvedPath);
            return `Contents of ${args.dirPath}:\n${files.join('\n')}`;
        } catch (error: any) {
            return `[LIST DIR ERROR]: ${error.message}`;
        }
    }
}
