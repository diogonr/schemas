import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { cli, defineGenerator } from '../lib/generator.ts';
import { githubReleases } from '../lib/versions.ts';

const repository = 'atuinsh/atuin';

const generator = defineGenerator({
  app: 'atuin',
  repository,
  versions: githubReleases(repository),
  sources: {},
  license: 'LICENSE',
  async convert(_, { ref, work, bytes, download }) {
    const target = process.platform === 'darwin' ? 'apple-darwin' : 'unknown-linux-gnu';
    const name = `atuin-${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}-${target}`;
    const url = `https://github.com/${repository}/releases/download/${ref}/${name}.tar.gz`;
    const archive = await bytes(url);
    const digest = (await download(`${url}.sha256`)).trim().split(/\s+/)[0];
    if (createHash('sha256').update(archive).digest('hex') !== digest) throw new Error('Atuin checksum mismatch');

    const binary = path.join(work, 'atuin');
    writeFileSync(
      binary,
      execFileSync('tar', ['-xzOf', '-', `${name}/atuin`], { input: archive, maxBuffer: 128 << 20 }),
    );
    chmodSync(binary, 0o700);
    const output = execFileSync(binary, ['gen-reference'], {
      cwd: work,
      env: { HOME: work, ATUIN_HOME: work },
      encoding: 'utf8',
      timeout: 30000,
    });
    // The CLI resolves path defaults against the generating user's home.
    const { config } = JSON.parse(output, (key, value) =>
      key === 'default' && typeof value === 'string' && value.startsWith(`${work}/`) ? undefined : value,
    );
    return { schemas: { config } };
  },
  expect: { config: { keys: 60, has: ['history_filter', 'sync_address', 'data_dir', 'daemon'] } },
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
