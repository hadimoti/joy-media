import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createNodePluginFsSandbox,
  decidePluginExecution,
  diffPluginPermissions,
  hashPluginPackage,
  PluginCapabilityDeniedError,
  PluginLifecycle,
  PluginPrincipalSandboxHost,
  principalIdForPlugin,
  resolvePluginDependencyGraph,
  signPluginPackage,
  validatePluginManifest,
  validateSandboxNetworkUrl,
  verifyPluginPackage,
} from './index.js';
import type { PluginManifestV1 } from './index.js';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
});

const manifest: PluginManifestV1 = {
  manifestVersion: 1,
  id: 'example.caption-pack',
  name: 'Caption Pack',
  version: '1.0.0',
  publisher: 'Example',
  joyApi: '>=1.0.0 <2.0.0',
  contributes: { captionPacks: ['example.warm'] },
  permissions: [],
};

describe('plugin packaging and security', () => {
  it('validates granular permissions and enforces entrypoint tier prerequisites', () => {
    expect(validatePluginManifest(manifest).issues).toEqual([]);
    expect(
      validatePluginManifest({
        ...manifest,
        entrypoints: { ui: 'ui/index.js', worker: 'worker/index.js' },
        permissions: ['ui.panel'],
      }).issues.map((entry) => entry.code),
    ).toContain('plugin/tier-permission-missing');
    expect(
      validatePluginManifest({ ...manifest, permissions: ['project.read.everything'] }).issues,
    ).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'plugin/permission-invalid' })]),
    );
  });

  it('rejects Windows drive-qualified paths in manifests and signed package files', () => {
    for (const path of ['C:/outside.js', 'C:outside.js', 'd:/folder/entry.js']) {
      const result = validatePluginManifest({
        ...manifest,
        entrypoints: { ui: path },
        permissions: ['ui.panel'],
      });
      expect(result.manifest).toBeUndefined();
      expect(result.issues).toEqual(
        expect.arrayContaining([expect.objectContaining({ code: 'plugin/entrypoint-path' })]),
      );
      expect(() => hashPluginPackage({ [path]: Buffer.from('synthetic') })).toThrow(RangeError);
    }
    expect(
      validatePluginManifest({
        ...manifest,
        entrypoints: { ui: 'ui/index.js' },
        permissions: ['ui.panel'],
      }).issues,
    ).toEqual([]);
    expect(hashPluginPackage({ 'ui/index.js': Buffer.from('synthetic') })).toMatch(
      /^[a-f0-9]{64}$/,
    );
  });

  it('verifies an immutable package hash and Ed25519 signature', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const files = {
      'plugin.json': Buffer.from(JSON.stringify(manifest)),
      'data/pack.json': Buffer.from('{}'),
    };
    const packageSha256 = hashPluginPackage(files);
    const signature = signPluginPackage(
      files,
      'example-key',
      privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    );
    const pluginPackage = {
      manifest,
      files,
      signature,
    };
    expect(
      verifyPluginPackage(pluginPackage, {
        keys: { 'example-key': publicKey.export({ type: 'spki', format: 'pem' }).toString() },
      }),
    ).toMatchObject({ verified: true, packageSha256 });
    expect(
      verifyPluginPackage(
        {
          ...pluginPackage,
          files: { ...files, 'data/pack.json': Buffer.from('{"changed":true}') },
        },
        { keys: {} },
      ).issues,
    ).toEqual(
      expect.arrayContaining(['plugin/package-hash-mismatch', 'plugin/signature-key-untrusted']),
    );
    expect(
      verifyPluginPackage(
        { ...pluginPackage, manifest: { ...manifest, name: 'Tampered' } },
        { keys: {} },
      ).issues,
    ).toContain('plugin/manifest-file-mismatch');
  });

  it('separates colliding legacy packages and rejects legacy and substituted signatures', () => {
    const one = { a: Buffer.from('x\0b\0y'), 'plugin.json': Buffer.from(JSON.stringify(manifest)) };
    const two = { a: Buffer.from('x'), b: Buffer.from('y'), 'plugin.json': one['plugin.json'] };
    const legacyHash = (files: Readonly<Record<string, Uint8Array>>) => {
      const hash = createHash('sha256');
      for (const path of Object.keys(files).sort()) {
        hash.update(path).update('\0').update(files[path]!).update('\0');
      }
      return hash.digest('hex');
    };
    expect(legacyHash(one)).toBe(legacyHash(two));
    expect(hashPluginPackage(one)).not.toBe(hashPluginPackage(two));
    expect(hashPluginPackage(two)).toBe(
      hashPluginPackage({
        'plugin.json': two['plugin.json'],
        b: two.b,
        a: two.a,
      }),
    );

    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const trust = {
      keys: { synthetic: publicKey.export({ type: 'spki', format: 'pem' }).toString() },
    };
    const signature = signPluginPackage(one, 'synthetic', privatePem);
    expect(verifyPluginPackage({ manifest, files: one, signature }, trust).verified).toBe(true);
    const substituted = verifyPluginPackage({ manifest, files: two, signature }, trust);
    expect(substituted.verified).toBe(false);
    expect(substituted.issues).toEqual(
      expect.arrayContaining(['plugin/package-hash-mismatch', 'plugin/signature-invalid']),
    );

    const packageSha256 = legacyHash(one);
    const legacySignature = {
      algorithm: 'ed25519' as const,
      keyId: 'synthetic',
      packageSha256,
      signatureBase64: sign(null, Buffer.from(packageSha256), privateKey).toString('base64'),
    };
    for (const files of [one, two]) {
      const result = verifyPluginPackage({ manifest, files, signature: legacySignature }, trust);
      expect(result.verified).toBe(false);
      expect(result.issues).toEqual(
        expect.arrayContaining(['plugin/package-hash-mismatch', 'plugin/signature-invalid']),
      );
    }
    expect(() => hashPluginPackage({ '\ud800': Buffer.from('x') })).toThrow(RangeError);
    expect(() => hashPluginPackage({ 'a\0b': Buffer.from('x') })).toThrow(RangeError);
    expect(hashPluginPackage({ é: Buffer.from([0, 255]) })).not.toBe(
      hashPluginPackage({ e: Buffer.from([0, 255]) }),
    );
  });

  it('shows added permissions and requires approval before an update can proceed', () => {
    const candidate = {
      ...manifest,
      permissions: ['project.read.transcript', 'ui.panel'] as const,
    };
    expect(diffPluginPermissions(manifest, candidate)).toEqual({
      added: ['project.read.transcript', 'ui.panel'],
      removed: [],
      requiresApproval: true,
    });
  });

  it('safe mode opens without third-party code execution', () => {
    const panel: PluginManifestV1 = {
      ...manifest,
      entrypoints: { ui: 'ui/index.js' },
      contributes: { panels: ['example.panel'] },
      permissions: ['ui.panel'],
    };
    expect(
      decidePluginExecution(panel, 'ui', {
        safeMode: true,
        approvedPermissions: new Set(['ui.panel']),
      }),
    ).toMatchObject({
      allowed: false,
      reason: 'safe-mode',
    });
    expect(
      decidePluginExecution(panel, 'ui', { safeMode: false, approvedPermissions: new Set() }),
    ).toMatchObject({
      allowed: false,
      reason: 'permission-unapproved',
    });
    expect(
      decidePluginExecution(panel, 'ui', {
        safeMode: false,
        approvedPermissions: new Set(['ui.panel']),
      }),
    ).toMatchObject({
      allowed: true,
      tier: 'ui-sandbox',
    });
  });

  it('validates joyEngineRange and typed dependencies, rejecting incompatible/missing/cyclic graphs with safe-disable explanations (OF-113)', () => {
    const baseHelper: PluginManifestV1 = {
      manifestVersion: 1,
      id: 'example.core-helper',
      name: 'Core Helper',
      version: '1.2.0',
      publisher: 'Example',
      joyApi: '>=1.0.0 <2.0.0',
      joyEngineRange: '>=1.1.0 <2.0.0',
      contributes: { commands: ['helper.ping'] },
      permissions: ['cli.command'],
    };
    const workbench: PluginManifestV1 = {
      manifestVersion: 1,
      id: 'example.grade-workbench',
      name: 'Grade Workbench',
      version: '1.0.0',
      publisher: 'Example',
      joyApi: '>=1.0.0 <2.0.0',
      joyEngineRange: '>=1.1.4 <2.0.0',
      dependencies: [
        { id: 'example.core-helper', versionRange: '>=1.0.0 <2.0.0' },
        { id: 'example.optional-skin', versionRange: '>=1.0.0', optional: true },
      ],
      entrypoints: { ui: 'ui/workbench.js' },
      contributes: { workbenches: ['example.workbench.grade'] },
      permissions: ['ui.workbench'],
    };
    expect(validatePluginManifest(workbench).issues).toEqual([]);

    const wrongEngine = validatePluginManifest({
      ...workbench,
      joyEngineRange: '>=2.0.0',
    });
    expect(wrongEngine.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'plugin/engine-incompatible' })]),
    );
    expect(
      validatePluginManifest({
        ...workbench,
        dependencies: [{ id: workbench.id, versionRange: '>=1.0.0' }],
      }).issues,
    ).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'plugin/dependency-self' })]),
    );

    // Healthy dependency graph resolves topological order with core-helper first.
    const healthy = resolvePluginDependencyGraph([workbench, baseHelper]);
    expect(healthy.allHealthy).toBe(true);
    expect(healthy.activationOrder).toEqual(['example.core-helper', 'example.grade-workbench']);
    expect(healthy.statuses['example.grade-workbench']?.warnings).toEqual([
      expect.stringContaining('Optional dependency "example.optional-skin"'),
    ]);

    // Missing required dependency triggers safe-disable explanation.
    const missingDep = resolvePluginDependencyGraph([workbench]);
    expect(missingDep.allHealthy).toBe(false);
    expect(missingDep.statuses['example.grade-workbench']).toMatchObject({
      eligible: false,
      safeDisabled: true,
      safeDisableReason: expect.stringContaining('safely disabled'),
    });
    expect(missingDep.statuses['example.grade-workbench']?.issues[0]?.code).toBe(
      'plugin/dependency-missing',
    );

    // Incompatible dependency version triggers safe-disable explanation.
    const incompatibleDep = resolvePluginDependencyGraph([
      { ...baseHelper, version: '0.9.0' },
      workbench,
    ]);
    expect(incompatibleDep.statuses['example.grade-workbench']?.safeDisabled).toBe(true);
    expect(incompatibleDep.statuses['example.grade-workbench']?.issues[0]?.code).toBe(
      'plugin/dependency-incompatible',
    );

    // Cyclic dependencies A -> B -> A are detected and safely disabled.
    const cycleA: PluginManifestV1 = {
      ...baseHelper,
      id: 'example.cycle-a',
      dependencies: [{ id: 'example.cycle-b', versionRange: '>=1.0.0' }],
    };
    const cycleB: PluginManifestV1 = {
      ...baseHelper,
      id: 'example.cycle-b',
      dependencies: [{ id: 'example.cycle-a', versionRange: '>=1.0.0' }],
    };
    const cyclic = resolvePluginDependencyGraph([cycleA, cycleB]);
    expect(cyclic.allHealthy).toBe(false);
    expect(cyclic.activationOrder).toEqual([]);
    expect(cyclic.statuses['example.cycle-a']?.issues[0]?.code).toBe('plugin/dependency-cycle');
    expect(cyclic.statuses['example.cycle-b']?.issues[0]?.code).toBe('plugin/dependency-cycle');

    // Lifecycle refuses enabling when dependency is missing, and disables dependent on uninstall.
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const trustStore = {
      keys: { k1: publicKey.export({ type: 'spki', format: 'pem' }).toString() },
    };
    const signPkg = (m: PluginManifestV1) => {
      const files = {
        'plugin.json': Buffer.from(JSON.stringify(m)),
        ...(m.entrypoints?.ui ? { [m.entrypoints.ui]: Buffer.from('export {};') } : {}),
      };
      return { manifest: m, files, signature: signPluginPackage(files, 'k1', privatePem) };
    };
    const lifecycle = new PluginLifecycle(trustStore, {
      safeMode: false,
      approvedPermissions: new Set(['ui.workbench', 'cli.command']),
    });
    expect(lifecycle.install(signPkg(workbench)).state).toBe('updated');
    expect(lifecycle.enable(workbench.id, 'ui')).toMatchObject({
      state: 'rejected',
      issues: expect.arrayContaining([expect.stringContaining('plugin/dependency-missing')]),
    });
    expect(lifecycle.install(signPkg(baseHelper)).state).toBe('updated');
    expect(lifecycle.enable(workbench.id, 'ui').state).toBe('updated');
    lifecycle.uninstall(baseHelper.id, []);
    expect(lifecycle.get(workbench.id)?.state).toBe('disabled');
  });

  it('enforces principal isolation, default-deny grants, immediate revocation, and fault isolation (OF-114)', async () => {
    const pluginA: PluginManifestV1 = {
      manifestVersion: 1,
      id: 'example.plugin-alpha',
      name: 'Alpha',
      version: '1.0.0',
      publisher: 'Example',
      joyApi: '>=1.0.0 <2.0.0',
      entrypoints: { ui: 'ui/alpha.js' },
      contributes: {
        workbenches: ['alpha.wb'],
        customElements: ['joy-alpha-badge'],
        commands: ['alpha.echo'],
      },
      permissions: ['ui.workbench', 'ui.element', 'cli.command', 'fs.project-read'],
    };
    const pluginB: PluginManifestV1 = {
      manifestVersion: 1,
      id: 'example.plugin-beta',
      name: 'Beta',
      version: '1.0.0',
      publisher: 'Example',
      joyApi: '>=1.0.0 <2.0.0',
      contributes: { commands: ['beta.secret'] },
      permissions: ['cli.command'],
    };

    const sandbox = new PluginPrincipalSandboxHost({ safeMode: false });
    sandbox.registerPrincipal(pluginA, { enabled: true });
    sandbox.registerPrincipal(pluginB, { enabled: true, initialGrants: ['cli.command'] });

    // Default-deny before any grants are issued to pluginA.
    const handleA = sandbox.createCapabilityHandle(pluginA.id);
    expect(handleA.hasCapability('cli.command')).toBe(false);
    expect(() => handleA.requireCapability('cli.command')).toThrow(PluginCapabilityDeniedError);
    expect(() => sandbox.grantCapability(pluginA.id, 'developer.full-access')).toThrow(
      /not declared/,
    );

    // Grant declared capabilities and register workbench/element/command.
    sandbox.grantCapability(pluginA.id, 'ui.workbench');
    sandbox.grantCapability(pluginA.id, 'ui.element');
    sandbox.grantCapability(pluginA.id, 'cli.command');
    sandbox.registerWorkbench(pluginA.id, 'alpha.wb', () => ({ view: 'alpha-ready' }));
    sandbox.registerCustomElement(pluginA.id, 'joy-alpha-badge', (props) => ({
      tag: 'joy-alpha-badge',
      props,
    }));
    sandbox.registerCommand(pluginA.id, 'alpha.echo', (payload) => ({ ok: true, payload }));
    sandbox.registerCommand(pluginB.id, 'beta.secret', () => 'secret-b');

    // Cross-principal isolation: B cannot overwrite A's command or access A's isolated state.
    handleA.writeState('token', 'alpha-only');
    expect(handleA.readState('token')).toBe('alpha-only');
    expect(() =>
      sandbox.readPrincipalState(principalIdForPlugin(pluginB.id), handleA.principalId, 'token'),
    ).toThrow(/cannot access isolated state/);
    expect(() =>
      sandbox.writePrincipalState(
        principalIdForPlugin(pluginB.id),
        handleA.principalId,
        'token',
        'tampered',
      ),
    ).toThrow(/cannot access isolated state/);
    expect(() => sandbox.registerCommand(pluginB.id, 'alpha.echo', () => 'hijack')).toThrow(
      /already owned/,
    );
    await expect(
      sandbox.invokeCommand(
        'alpha.echo',
        {},
        { callerPrincipalId: principalIdForPlugin(pluginB.id) },
      ),
    ).rejects.toThrow(/cannot invoke command/);

    expect(sandbox.discoverActiveContributions()).toMatchObject({
      workbenches: [{ id: 'alpha.wb', pluginId: pluginA.id }],
      customElements: [{ id: 'joy-alpha-badge', pluginId: pluginA.id }],
      commands: [
        { id: 'alpha.echo', pluginId: pluginA.id },
        { id: 'beta.secret', pluginId: pluginB.id },
      ],
    });
    await expect(sandbox.invokeCommand('alpha.echo', { n: 1 })).resolves.toEqual({
      ok: true,
      payload: { n: 1 },
    });

    // Immediate revocation blocks retained handle, active discovery, and returns accessible fallback.
    sandbox.revokeCapability(pluginA.id, 'cli.command');
    sandbox.revokeCapability(pluginA.id, 'ui.workbench');
    expect(() => handleA.requireCapability('cli.command')).toThrow(/was revoked/);
    await expect(sandbox.invokeCommand('alpha.echo')).rejects.toThrow(/was revoked/);
    expect(sandbox.mountWorkbench('alpha.wb')).toMatchObject({
      ok: false,
      fallback: true,
      reasonCode: 'plugin/capability-revoked',
      accessibleRole: 'status',
    });
    expect(sandbox.discoverActiveContributions().commands.map((c) => c.id)).toEqual([
      'beta.secret',
    ]);

    // Crashing command isolates pluginA into safe-disabled without crashing JOY.
    sandbox.grantCapability(pluginA.id, 'cli.command');
    sandbox.registerCommand(pluginA.id, 'alpha.crash', () => {
      throw new Error('boom inside plugin');
    });
    await expect(sandbox.invokeCommand('alpha.crash')).rejects.toThrow(/boom inside plugin/);
    expect(sandbox.getPrincipal(pluginA.id)).toMatchObject({
      enabled: false,
      safeDisabled: true,
      lastFault: expect.objectContaining({ code: 'plugin/execution-fault' }),
    });
    expect(sandbox.renderCustomElement('joy-alpha-badge')).toMatchObject({
      ok: false,
      fallback: true,
      reasonCode: 'plugin/safe-disabled',
      accessibleRole: 'alert',
    });

    // Timed-out async command also transitions plugin into safe-disabled with timeout fault.
    sandbox.recoverFromSafeMode(pluginA.id);
    sandbox.setEnabled(pluginA.id, true);
    sandbox.registerCommand(pluginA.id, 'alpha.hang', () => new Promise(() => undefined));
    await expect(sandbox.invokeCommand('alpha.hang', undefined, { timeoutMs: 25 })).rejects.toThrow(
      /timed out/,
    );
    expect(sandbox.getPrincipal(pluginA.id)).toMatchObject({
      enabled: false,
      safeDisabled: true,
      lastFault: expect.objectContaining({ code: 'plugin/execution-timeout' }),
    });
  });

  it('denies unauthorized FS escapes/symlinks and unauthorized network metadata/egress URLs', () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-plugin-fs-sandbox-'));
    tempDirs.push(root);
    const projectRoot = join(root, 'project');
    const libraryRoot = join(root, 'library');
    const scratchRoot = join(root, 'scratch');
    const outsideDir = join(root, 'outside');
    mkdirSync(projectRoot, { recursive: true });
    mkdirSync(libraryRoot, { recursive: true });
    mkdirSync(scratchRoot, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(projectRoot, 'clip.json'), '{"id":"clip-1"}', 'utf8');
    writeFileSync(join(libraryRoot, 'lut.cube'), 'LUT_3D_SIZE 2\n', 'utf8');
    writeFileSync(join(outsideDir, 'secret.txt'), 'TOP_SECRET_HOST_DATA', 'utf8');
    // Directory junction works unprivileged on Windows and resolves outside projectRoot.
    symlinkSync(outsideDir, join(projectRoot, 'escape-link'), 'junction');

    const manifest: PluginManifestV1 = {
      manifestVersion: 1,
      id: 'example.io-plugin',
      name: 'IO Plugin',
      version: '1.0.0',
      publisher: 'Example',
      joyApi: '>=1.0.0 <2.0.0',
      allowedOrigins: ['https://fixtures.example.test', 'http://127.0.0.1:41999'],
      contributes: { commands: ['io.run'] },
      permissions: [
        'fs.project-read',
        'fs.library-read',
        'worker.files:scratch',
        'network.allowlist',
      ],
    };
    const sandbox = new PluginPrincipalSandboxHost({ safeMode: false });
    sandbox.registerPrincipal(manifest, { enabled: true });
    const fsSandbox = createNodePluginFsSandbox(sandbox, manifest.id, {
      projectRoot,
      libraryRoot,
      scratchRoot,
    });

    // Default-deny before granting FS capabilities.
    expect(() => fsSandbox.readProjectFile('clip.json')).toThrow(PluginCapabilityDeniedError);

    sandbox.grantCapability(manifest.id, 'fs.project-read');
    sandbox.grantCapability(manifest.id, 'fs.library-read');
    sandbox.grantCapability(manifest.id, 'worker.files:scratch');
    sandbox.grantCapability(manifest.id, 'network.allowlist');

    expect(Buffer.from(fsSandbox.readProjectFile('clip.json')).toString('utf8')).toBe(
      '{"id":"clip-1"}',
    );
    expect(Buffer.from(fsSandbox.readLibraryFile('lut.cube')).toString('utf8')).toBe(
      'LUT_3D_SIZE 2\n',
    );
    fsSandbox.writeScratchFile('out/result.txt', new TextEncoder().encode('ok'));
    expect(readFileSync(join(scratchRoot, 'out', 'result.txt'), 'utf8')).toBe('ok');

    // Escape attempts: traversal, absolute path, Windows drive, symlink/junction, bidi, null byte.
    for (const badPath of [
      '../outside/secret.txt',
      'sub/../../outside/secret.txt',
      '/etc/passwd',
      'C:/Windows/System32/drivers/etc/hosts',
      'escape-link/secret.txt',
      'clip\0.json',
      'clip\u202e.json',
      'CON.txt',
    ]) {
      expect(() => fsSandbox.readProjectFile(badPath)).toThrow(PluginCapabilityDeniedError);
    }

    // Immediate FS revocation blocks retained fsSandbox handle.
    sandbox.revokeCapability(manifest.id, 'fs.project-read');
    expect(() => fsSandbox.readProjectFile('clip.json')).toThrow(/was revoked/);

    // Dangling junction / symlink write escape must be refused with zero files written outside scratchRoot.
    const danglingOutsideDir = join(root, 'nonexistent-outside-dir');
    symlinkSync(danglingOutsideDir, join(scratchRoot, 'dangling-dir'), 'junction');
    expect(() =>
      fsSandbox.writeScratchFile('dangling-dir/pwn.txt', new TextEncoder().encode('escape')),
    ).toThrow(PluginCapabilityDeniedError);
    expect(existsSync(danglingOutsideDir)).toBe(false);

    // Also verify dangling file symlink at leaf if the host grants symlink creation privilege.
    const danglingFileTarget = join(outsideDir, 'dangling-leaf.txt');
    const danglingLeafPath = join(scratchRoot, 'dangling-leaf.txt');
    let createdFileSymlink = false;
    try {
      symlinkSync(danglingFileTarget, danglingLeafPath, 'file');
      createdFileSymlink = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EPERM') throw error;
    }
    if (createdFileSymlink) {
      expect(() =>
        fsSandbox.writeScratchFile('dangling-leaf.txt', new TextEncoder().encode('escape')),
      ).toThrow(PluginCapabilityDeniedError);
      expect(existsSync(danglingFileTarget)).toBe(false);
    }

    // Network allowlist checks + preserving 'plugin/capability-revoked' when revoked.
    const principalId = principalIdForPlugin(manifest.id);
    expect(sandbox.checkNetworkUrl(principalId, 'https://fixtures.example.test/pack.json')).toEqual(
      {
        allowed: true,
        origin: 'https://fixtures.example.test',
      },
    );
    expect(sandbox.checkNetworkUrl(principalId, 'http://127.0.0.1:41999/health')).toEqual({
      allowed: true,
      origin: 'http://127.0.0.1:41999',
    });
    for (const badUrl of [
      'http://169.254.169.254/latest/meta-data/',
      'http://2852039166/latest/meta-data/',
      'http://[::ffff:169.254.169.254]/latest',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://10.0.0.5/internal',
      'http://192.168.1.10/',
      'https://evil.untrusted.example/exfil',
      'file:///C:/secret.txt',
      'https://user:pass@fixtures.example.test/pack.json',
    ]) {
      expect(sandbox.checkNetworkUrl(principalId, badUrl).allowed, badUrl).toBe(false);
    }
    expect(
      validateSandboxNetworkUrl('http://169.254.169.254/', new Set(['http://169.254.169.254']))
        .allowed,
    ).toBe(false);

    sandbox.revokeCapability(manifest.id, 'network.allowlist');
    expect(
      sandbox.checkNetworkUrl(principalId, 'https://fixtures.example.test/pack.json'),
    ).toMatchObject({
      allowed: false,
      reasonCode: 'plugin/capability-revoked',
    });
  });
});
