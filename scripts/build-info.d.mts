export interface BuildRecord {
  inputs: string;
  outputs: string;
  commit: string | null;
}
export const packageRoot: string;
export function readBuild(root?: string): BuildRecord | null;
export function buildLabel(build: BuildRecord | null): string;
export function inspectBuild(root?: string): {
  state: 'ready' | 'missing' | 'unverified' | 'stale' | 'changed';
  message: string;
  source: boolean;
  label: string;
};
export function gitConflicts(cwd: string): { conflicts: string[]; hint: string };
