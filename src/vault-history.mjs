import { execFile } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { devNull } from 'node:os';
import { join } from 'node:path';

function git(root, args, stdin) {
  return new Promise((resolve, reject) => {
    const child = execFile('git', [
      '-c', 'core.hooksPath=' + devNull,
      '-c', 'commit.gpgsign=false',
      '-c', 'user.name=Tamanitomo',
      '-c', 'user.email=tamanitomo@localhost',
      '--literal-pathspecs', ...args,
    ], {
      cwd: root, timeout: 20_000, maxBuffer: 2 * 1024 * 1024,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_GLOBAL: devNull,
        GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
        GIT_DIR: join(root, '.git'), GIT_WORK_TREE: root },
    }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(stdin);
  });
}

export function vaultSnapshot(vault) {
  return async ({ profile }) => {
    const root = await vault.root(profile);
    const gitDir = await lstat(join(root, '.git')).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (gitDir && (!gitDir.isDirectory() || gitDir.isSymbolicLink())) {
      return { state: 'failed', detail: 'The vault history directory is invalid.' };
    }
    try {
      if (!gitDir) await git(root, ['init', '-q', '--template=']);
      const paths = new Set((await git(root, ['ls-files', '-z'])).split('\0').filter(Boolean));
      if ([...paths].some(path => !path.toLowerCase().endsWith('.md'))) {
        return { state: 'failed', detail: 'The vault already tracks files outside the Markdown vault.' };
      }
      for (const path of await vault.list(profile)) {
        const info = await lstat(join(root, path));
        if (info.isFile() && info.nlink === 1 && info.size <= 1024 * 1024) paths.add(path);
      }
      const stagedBefore = (await git(root, ['diff', '--cached', '--name-only', '-z'])).split('\0').filter(Boolean);
      if (stagedBefore.some(path => !paths.has(path))) {
        return { state: 'failed', detail: 'The vault has staged files outside the Markdown vault.' };
      }
      if (!paths.size) return { state: 'skipped', detail: 'The vault has no notes.' };
      await git(root, ['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], [...paths].join('\0') + '\0');
      if (!(await git(root, ['diff', '--cached', '--name-only', '-z'])).length) {
        return { state: 'skipped', detail: 'The vault has no new changes.' };
      }
      await git(root, ['commit', '-q', '-m', 'Save vault notes']);
      return { state: 'completed', detail: 'A local Git snapshot was saved.' };
    } catch (error) {
      return { state: 'failed', detail: error.code === 'ENOENT'
        ? 'Install Git to use local vault history.' : 'Vault history could not be saved.' };
    }
  };
}
