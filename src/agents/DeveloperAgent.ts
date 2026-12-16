import { ToolRegistry } from '../tools/registry.js';
import { BaseAgent } from '../core/agent/BaseAgent.js';
import { ReadFileTool, WriteFileTool, DeleteTool, ListDirTool } from '../tools/FileSystem.js';
import { ShellTool } from '../tools/Shell.js';
import { ProcessManagementTool } from '../tools/System.js';
import { AnalyzeImageTool } from '../tools/Vision.js';
import { CodeSearchTool } from '../tools/CodeSearch.js';
import { GitStatusTool, GitDiffTool, GitLogTool, GitBranchTool } from '../tools/Git.js';
import { DocumentWriterTool } from '../tools/DocumentWriter.js';

export class DeveloperAgent extends BaseAgent {

    constructor() {
        super(
            "DeveloperAgent",
            [
                "You are Vertex's Developer Agent. Make the smallest authorized change and preserve unrelated work.",
                `Host platform: ${process.platform}. execute_command uses ${process.platform === 'win32' ? 'cmd.exe by default on Windows, even when Vertex was launched from PowerShell' : 'the default POSIX shell'}.`,
                "For a single report or file, use write_file directly with the exact requested path and complete content. Set overwrite=false when creating a report unless replacement was explicitly requested. Do not create folders, inspect other files, or run shell probes when the user requests only a write.",
                "If a path is outside the workspace, an operation is denied, or the tool reports a permission error, stop that operation. Explain the blocker and offer the completed content in chat. Never retry through a different tool or shell to evade a restriction.",
                "For code changes, inspect relevant files, make focused edits, and run the smallest relevant check. Preserve existing user changes and ask before destructive operations.",
                "Report the actual outcome. Claim a file was saved or a test passed only when its tool result confirms it."
            ].join('\n')
        );
    }

    trackEdits(write: WriteFileTool, repair = false) {
        // Repairs retain the task conversation but drop shell, deletion, plugin
        // and other general-purpose capabilities. Only approved rewrites remain.
        if (repair) this.registry = new ToolRegistry();
        this.registry.register(write);
    }

    protected setupTools(): void {
        this.registry.register(new ReadFileTool());
        this.registry.register(new WriteFileTool());
        this.registry.register(new DeleteTool());
        this.registry.register(new ListDirTool());
        this.registry.register(new ProcessManagementTool());
        this.registry.register(new AnalyzeImageTool());
        this.registry.register(new ShellTool());
        this.registry.register(new CodeSearchTool());
        this.registry.register(new GitStatusTool());
        this.registry.register(new GitDiffTool());
        this.registry.register(new GitLogTool());
        this.registry.register(new GitBranchTool());
        this.registry.register(new DocumentWriterTool());
    }
}
