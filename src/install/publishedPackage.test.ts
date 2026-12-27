import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';

import packageJson from '../../package.json' with { type: 'json' };

const run = promisify(execFile);
const projectRoot = fileURLToPath(new URL('../../', import.meta.url));

const installedPackage = z.object({
  version: z.string().optional(),
  dependencies: z.record(z.string(), z.unknown()).optional(),
});

function assertBundledVersions(tree: unknown) {
  const server = installedPackage.parse(tree).dependencies?.[packageJson.name];
  const cli = installedPackage.parse(server).dependencies?.['@bitwarden/cli'];
  const expected = new Map(Object.entries(packageJson.overrides));
  const seen = new Set<string>();

  function checkDependencies(owner: unknown) {
    const { dependencies } = installedPackage.parse(owner);
    for (const [name, dependency] of Object.entries(dependencies ?? {})) {
      if (expected.has(name)) {
        const { version } = installedPackage.parse(dependency);
        assert.equal(version, expected.get(name), name);
        seen.add(name);
      }
      checkDependencies(dependency);
    }
  }

  checkDependencies(cli);
  assert.deepEqual(seen, new Set(expected.keys()));
}

test('published package installs the vetted CLI dependency tree in a clean consumer', {
  timeout: 120_000,
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'warden-package-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { stdout } = await run(
    process.execPath,
    ['scripts/package-release.mjs', '--pack-destination', directory],
    { cwd: projectRoot },
  );
  const archive = z
    .string()
    .regex(/\.tgz$/)
    .parse(stdout.trim());
  await writeFile(
    join(directory, 'package.json'),
    JSON.stringify({ name: 'package-install-contract', private: true }),
  );

  await run(
    'npm',
    [
      'install',
      '--prefer-offline',
      '--omit=dev',
      '--no-audit',
      '--no-fund',
      archive,
    ],
    { cwd: directory, timeout: 90_000 },
  );

  const consumerRequire = createRequire(join(directory, 'package.json'));
  const installedManifest = consumerRequire.resolve(
    `${packageJson.name}/package.json`,
  );
  const installed = z
    .object({ version: z.string(), private: z.literal(false) })
    .parse(JSON.parse(await readFile(installedManifest, 'utf8')));
  assert.equal(installed.version, packageJson.version);
  const installedRequire = createRequire(installedManifest);
  const listing = await run('npm', ['ls', '--all', '--omit=dev', '--json'], {
    cwd: directory,
    maxBuffer: 8 * 1024 * 1024,
  });
  assertBundledVersions(JSON.parse(listing.stdout));
  const cliManifest = installedRequire.resolve('@bitwarden/cli/package.json');
  const cli = z
    .object({ version: z.string(), bin: z.object({ bw: z.string() }) })
    .parse(JSON.parse(await readFile(cliManifest, 'utf8')));
  assert.equal(cli.version, packageJson.dependencies['@bitwarden/cli']);
  const result = await run(process.execPath, [
    join(dirname(cliManifest), cli.bin.bw),
    '--version',
  ]);
  assert.equal(result.stdout.trim(), cli.version);
});
