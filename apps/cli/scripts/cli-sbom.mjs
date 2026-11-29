import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const fallbackNotices = {
  '@ai-sdk/provider-utils': {
    version: '5.0.36',
    license: 'Apache-2.0',
    file: 'provider-utils-5.0.36-APACHE-2.0.txt',
    sha256: 'b4f9adb7c568904834d0dd6cc98d16c390d21ca32fc17ae7a267715269bd5529',
    additional: {
      name: 'zod3-to-json-schema',
      version: 'unknown',
      license: 'ISC',
      file: 'provider-utils-5.0.36-zod3-ISC.txt',
      sha256: '6dd0d97acd4d13f4608a0f530f0487e0ff20812888bd1803aecfaaa17ff0f849',
    },
  },
  '@pixi/colord': {
    version: '2.9.6',
    license: 'MIT',
    file: 'pixi-colord-2.9.6-MIT.txt',
    sha256: '7613d4594ee8b6163926af3435dae61c9e3d5a27cd137bd76a543ba40002d8fc',
  },
};

async function packageFor(file, root) {
  let dir = dirname(file);
  while (dir === root || dir.startsWith(root + sep)) {
    try {
      const manifestPath = await realpath(join(dir, 'package.json'));
      if (!(manifestPath === root || manifestPath.startsWith(root + sep)))
        throw new Error('Package manifest outside allowed root');
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
      if (manifest.name !== undefined) return { dir, manifest };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
}

// The esbuild output graph, not parsed-only inputs, defines what entered this particular bundle.
export async function collectCliEvidence({
  metafile,
  outputKey,
  bundle,
  root,
  destination,
  warningCount = 0,
  dependencyRoots = [],
}) {
  if (
    !Array.isArray(dependencyRoots) ||
    dependencyRoots.some((item) => typeof item !== 'string' || !item)
  )
    throw new Error('Dependency roots must be an array of paths');
  const roots = await Promise.all(
    [root, ...dependencyRoots].map((item) => realpath(resolve(item))),
  );
  const within = (file, base) => file === base || file.startsWith(base + sep);
  const output = metafile.outputs[outputKey];
  if (!output || !output.inputs) throw new Error('CLI bundle output graph missing');
  await mkdir(destination);
  await mkdir(join(destination, 'licenses'));
  const dependencies = [];
  const contributions = [];
  const unresolvedInputs = [];
  const found = new Map();
  for (const [input, detail] of Object.entries(output.inputs).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (!(detail.bytesInOutput > 0)) continue;
    const path = await realpath(resolve(root, input));
    const allowedRoot = roots
      .filter((base) => within(path, base))
      .sort((a, b) => b.length - a.length)[0];
    if (!allowedRoot) {
      unresolvedInputs.push('unclassified contributing input');
      contributions.push({
        component: 'unknown',
        bytesInOutput: detail.bytesInOutput,
        disposition: 'unclassified',
      });
      continue;
    }
    const bytes = await readFile(path);
    const pkg = await packageFor(path, allowedRoot);
    const name = pkg?.manifest?.name;
    if (typeof name !== 'string' || !/^(?:@[A-Za-z0-9._-]+\/)?[A-Za-z0-9._-]+$/.test(name)) {
      unresolvedInputs.push('unclassified contributing input');
      contributions.push({
        component: 'unknown',
        inputSha256: hash(bytes),
        bytesInOutput: detail.bytesInOutput,
        disposition: 'unclassified',
      });
      continue;
    }
    const thirdParty = path.split(sep).includes('node_modules');
    contributions.push({
      component: name,
      inputSha256: hash(bytes),
      bytesInOutput: detail.bytesInOutput,
      disposition: thirdParty ? 'third-party' : 'workspace',
    });
    if (!thirdParty || found.has(pkg.dir)) continue;
    found.set(pkg.dir, true);
    const licenseName = (await readdir(pkg.dir)).find((item) =>
      /^(license|licence|copying)(\..*)?$/i.test(item),
    );
    const fallback = fallbackNotices[name];
    let licenseBytes;
    if (licenseName) {
      const licensePath = await realpath(join(pkg.dir, licenseName));
      if (!within(licensePath, allowedRoot)) {
        unresolvedInputs.push(`license outside allowed root for ${name.replace('/', ' ')}`);
        continue;
      }
      licenseBytes = await readFile(licensePath);
    } else {
      const readFallback = async (entry) => {
        try {
          const candidate = await realpath(join(roots[0], 'apps', 'cli', 'licenses', entry.file));
          if (!within(candidate, roots[0])) return undefined;
          const bytes = await readFile(candidate);
          return hash(bytes) === entry.sha256 ? bytes : undefined;
        } catch (error) {
          if (error.code === 'ENOENT') return undefined;
          throw error;
        }
      };
      if (
        fallback &&
        pkg.manifest.version === fallback.version &&
        pkg.manifest.license === fallback.license
      )
        licenseBytes = await readFallback(fallback);
      if (!licenseBytes) {
        unresolvedInputs.push(`missing license for ${name.replace('/', ' ')}`);
        continue;
      }
      if (fallback.additional) {
        const extra = await readFallback(fallback.additional);
        if (extra) {
          const licenseSha256 = hash(extra);
          const licenseFile = `licenses/${licenseSha256}.txt`;
          try {
            await writeFile(join(destination, licenseFile), extra, { flag: 'wx' });
          } catch (error) {
            if (error.code !== 'EEXIST') throw error;
          }
          dependencies.push({
            name: fallback.additional.name,
            version: fallback.additional.version,
            license: fallback.additional.license,
            licenseFile,
            licenseSha256,
          });
          unresolvedInputs.push('vendored zod3-to-json-schema version and closure require review');
        } else {
          unresolvedInputs.push('missing vendored zod3-to-json-schema license');
        }
      }
    }
    const licenseSha256 = hash(licenseBytes);
    const licenseFile = `licenses/${licenseSha256}.txt`;
    try {
      await writeFile(join(destination, licenseFile), licenseBytes, { flag: 'wx' });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const version =
      typeof pkg.manifest.version === 'string' && /^[A-Za-z0-9.+_-]+$/.test(pkg.manifest.version)
        ? pkg.manifest.version
        : 'unknown';
    const license =
      typeof pkg.manifest.license === 'string' && /^[A-Za-z0-9.+() -]+$/.test(pkg.manifest.license)
        ? pkg.manifest.license
        : 'unknown';
    if (version === 'unknown' || license === 'unknown')
      unresolvedInputs.push(`unreviewed metadata for ${name.replace('/', ' ')}`);
    dependencies.push({ name, version, license, licenseFile, licenseSha256 });
  }
  const externalCount = (output.imports ?? []).filter(
    (item) =>
      item.external &&
      !item.path.startsWith('node:') &&
      !['fs', 'path', 'crypto', 'os', 'url', 'stream', 'util', 'events', 'module'].includes(
        item.path,
      ),
  ).length;
  if (externalCount) unresolvedInputs.push(`${externalCount} external imports require review`);
  if (warningCount) unresolvedInputs.push(`${warningCount} build warnings require review`);
  unresolvedInputs.push('dynamic input and license closure review required');
  unresolvedInputs.push('input hashes observed after compilation require independent review');
  const parsedOnlyCount =
    Object.keys(metafile.inputs).length -
    Object.values(output.inputs).filter((item) => item.bytesInOutput > 0).length;
  const evidence = {
    bundleSha256: hash(bundle),
    dependencies,
    unresolvedInputs,
    contributions,
    parsedOnlyCount,
  };
  await writeFile(join(destination, 'cli-sbom.json'), `${JSON.stringify(evidence, null, 2)}\n`, {
    flag: 'wx',
  });
  return evidence;
}
