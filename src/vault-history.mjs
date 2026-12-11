import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function git(root, isolated, args, stdin) {
  return new Promise((resolve, reject) => {
    const child = execFile('git', [
      '-c', 'core.hooksPath=' + join(isolated, 'hooks'),
      '-c', 'commit.gpgsign=false',
      '-c', 'user.name=Tamanitomo',
      '-c', 'user.email=tamanitomo@localhost',
      '--literal-pathspecs', ...args,
    ], {
      cwd: root, timeout: 20_000, maxBuffer: 2 * 1024 * 1024,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec,
        HOME: isolated, USERPROFILE: isolated, TEMP: isolated, TMP: isolated,
        GIT_CONFIG_GLOBAL: join(isolated, 'empty-config'),
        GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
        GIT_DIR: join(root, '.git'), GIT_WORK_TREE: root },
    }, (error, stdout) => {
      if (error) reject(Object.assign(error, { gitStep: args[0] }));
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
    const isolated = await mkdtemp(join(tmpdir(), 'tamanitomo-vault-git-'));
    const run = (args, stdin) => git(root, isolated, args, stdin);
    try {
      await mkdir(join(isolated, 'hooks'));
      await writeFile(join(isolated, 'empty-config'), '');
      if (!gitDir) await run( ['init', '-q', '--template=']);
      const paths = new Set((await run(['ls-files', '-z'])).split('\0').filter(Boolean));
      if ([...paths].some(path => !path.toLowerCase().endsWith('.md'))) {
        return { state: 'failed', detail: 'The vault already tracks files outside the Markdown vault.' };
      }
      for (const path of await vault.list(profile)) {
        const info = await lstat(join(root, path));
        if (info.isFile() && info.nlink === 1 && info.size <= 1024 * 1024) paths.add(path);
      }
      const stagedBefore = (await run(['diff', '--cached', '--name-only', '-z'])).split('\0').filter(Boolean);
      if (stagedBefore.some(path => !paths.has(path))) {
        return { state: 'failed', detail: 'The vault has staged files outside the Markdown vault.' };
      }
      if (!paths.size) return { state: 'skipped', detail: 'The vault has no notes.' };
      await run(['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], [...paths].join('\0') + '\0');
      if (!(await run(['diff', '--cached', '--name-only', '-z'])).length) {
        return { state: 'skipped', detail: 'The vault has no new changes.' };
      }
      await run(['commit', '-q', '-m', 'Save vault notes']);
      return { state: 'completed', detail: 'A local Git snapshot was saved.' };
    } catch (error) {
      return { state: 'failed', detail: error.code === 'ENOENT'
        ? 'Install Git to use local vault history.' : `Vault history could not be saved (${error.gitStep ?? 'setup'}).` };
    } finally {
      await rm(isolated, { recursive: true, force: true });
    }
  };
}
