import type { Command } from 'commander';

export function registerEngineering(program: Command, approvalTerminal: boolean, onHandled: () => void) {
  program.command('verify')
    .description('Run the project checks locally without a model. Use --yes for a trusted project in CI.')
    .option('--plan', 'Show selected checks without executing them')
    .option('--full', 'Include available npm typecheck, lint and build scripts')
    .option('--details', 'Print a masked tail of failing check output to stderr. Inspect privately.')
    .action(async (commandOptions) => {
      onHandled();
      const { runVerifyCli } = await import('./cli.js');
      await runVerifyCli({...program.opts(), details:commandOptions.details}, approvalTerminal, commandOptions);
    });

  program.command('propose')
    .description('Preview a focused patch. Compare project checks in two copies before applying by reviewed ID.')
    .argument('[task]', 'Coding task for the selected files')
    .option('--file <path>', 'Select one source or test file. Repeat to add more.', (path, files: string[]) => [...files, path], [])
    .option('--from <file>', 'Read a workspace JSON proposal without a model')
    .option('--full', 'Include available npm typecheck, lint and build scripts')
    .option('--details', 'Print a masked tail of failing check output to stderr. Inspect privately.')
    .option('--check', 'Execute project checks on current and proposed copies')
    .option('--apply <id>', 'Recheck and apply this exact reviewed ID with --from')
    .action(async (task, options) => {
      onHandled();
      const { runProposalCli } = await import('./cli.js');
      await runProposalCli({...program.opts(), details:options.details}, approvalTerminal, {...options, task});
    });
}
