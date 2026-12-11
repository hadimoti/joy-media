import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BUILTIN_MIT_SCENE_PRESET_IDS, exportSceneDocumentToGlb } from '@joy-media/project-schema';
import { buildBuiltinMitPresetGeometryScene } from '@joy-media/project-schema';
import {
  clearGeometrySidecarProbeCacheForTests,
  discoverGeometrySidecar,
  toMcpGeometrySidecarCapability,
} from './discovery.js';
import {
  MAX_SCULTA_OUTPUT_BYTES,
  MAX_SCULTA_SOURCE_BYTES,
  runScultaSupervised,
} from './local-runner.js';
import { detectStrictDiagnosticViolation, generatePropWithScultaOrFallback } from './sculta.js';

const CSC_EXE = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
const EXE_EXT = process.platform === 'win32' ? '.exe' : '';

function compilePosixScultaFixture(
  targetDir: string,
  fileName: string,
  mode: 'full' | 'slow-probe',
): string {
  const exePath = join(targetDir, fileName);
  const cPath = join(targetDir, `${fileName}.c`);
  const cSource =
    mode === 'slow-probe'
      ? `#include <stdio.h>
#include <unistd.h>

int main(void) {
  sleep(4);
  printf("sculta 0.0.0-slow\\n");
  fflush(stdout);
  return 0;
}
`
      : `#define _POSIX_C_SOURCE 200809L
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/types.h>
#include <unistd.h>

static char *read_entire_file(const char *path, size_t *out_len) {
  FILE *fp = fopen(path, "rb");
  if (!fp) return NULL;
  size_t cap = 4096;
  size_t len = 0;
  char *buf = (char *)malloc(cap);
  if (!buf) {
    fclose(fp);
    return NULL;
  }
  for (;;) {
    if (len + 4096 + 1 > cap) {
      size_t next_cap = cap * 2;
      char *next_buf = (char *)realloc(buf, next_cap);
      if (!next_buf) {
        free(buf);
        fclose(fp);
        return NULL;
      }
      buf = next_buf;
      cap = next_cap;
    }
    size_t n = fread(buf + len, 1, 4096, fp);
    len += n;
    if (n < 4096) break;
  }
  fclose(fp);
  buf[len] = '\\0';
  if (out_len) *out_len = len;
  return buf;
}

static int write_all(const char *path, const unsigned char *data, size_t len) {
  FILE *fp = fopen(path, "wb");
  if (!fp) return -1;
  size_t written = len == 0 ? 0 : fwrite(data, 1, len, fp);
  int close_rc = fclose(fp);
  return (written == len && close_rc == 0) ? 0 : -1;
}

static int b64_val(unsigned char c) {
  if (c >= 'A' && c <= 'Z') return c - 'A';
  if (c >= 'a' && c <= 'z') return c - 'a' + 26;
  if (c >= '0' && c <= '9') return c - '0' + 52;
  if (c == '+') return 62;
  if (c == '/') return 63;
  return -1;
}

static int decode_b64_line(const char *line, unsigned char **out_buf, size_t *out_len) {
  size_t max_chars = 0;
  while (line[max_chars] && line[max_chars] != '\\r' && line[max_chars] != '\\n') {
    max_chars++;
  }
  unsigned char *buf = (unsigned char *)malloc((max_chars * 3) / 4 + 4);
  if (!buf) return -1;
  unsigned int val = 0;
  int bits = 0;
  size_t n = 0;
  for (size_t i = 0; i < max_chars; i++) {
    unsigned char c = (unsigned char)line[i];
    if (c == '=') break;
    int v = b64_val(c);
    if (v >= 0) {
      val = (val << 6) | (unsigned int)v;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        buf[n++] = (unsigned char)((val >> bits) & 0xFF);
      }
    }
  }
  *out_buf = buf;
  *out_len = n;
  return 0;
}

int main(int argc, char **argv) {
  if (argc >= 2 && strcmp(argv[1], "--version") == 0) {
    printf("sculta 0.9.1-fixture-mit-boundary\\n");
    return 0;
  }
  if (argc >= 6 && strcmp(argv[1], "eval") == 0) {
    const char *out_path = NULL;
    const char *src_path = NULL;
    for (int i = 2; i < argc; i++) {
      if (strcmp(argv[i], "--out") == 0 && i + 1 < argc) {
        out_path = argv[++i];
      } else if (argv[i][0] != '-') {
        src_path = argv[i];
      }
    }
    if (!src_path || !out_path) {
      fprintf(stderr, "missing --out or source file\\n");
      return 2;
    }
    size_t src_len = 0;
    char *src = read_entire_file(src_path, &src_len);
    if (!src) {
      fprintf(stderr, "missing source file\\n");
      return 2;
    }
    if (strstr(src, "CHECK_ENV") != NULL) {
      int has_secret = getenv("JOY_SECRET") != NULL ||
                       getenv("OPENAI_API_KEY") != NULL ||
                       getenv("HTTP_PROXY") != NULL;
      const char *no_net = getenv("NO_NETWORK");
      if (!no_net) no_net = "";
      char cwd[PATH_MAX];
      if (!getcwd(cwd, sizeof(cwd))) {
        cwd[0] = '\\0';
      }
      printf("ENV_AUDIT hasSecret=%s NO_NETWORK=%s cwd=%s\\n",
             has_secret ? "true" : "false",
             no_net,
             cwd);
      fflush(stdout);
      if (has_secret || strcmp(no_net, "1") != 0) {
        fprintf(stderr, "environment leak detected\\n");
        free(src);
        return 4;
      }
    }
    if (strstr(src, "HANG_WITH_CHILD") != NULL) {
      pid_t child = fork();
      if (child < 0) {
        free(src);
        return 5;
      }
      if (child == 0) {
        for (;;) sleep(30);
        _exit(0);
      }
      printf("{\\"childPid\\":%ld}\\n", (long)child);
      fflush(stdout);
      free(src);
      for (;;) sleep(30);
      return 0;
    }
    if (strstr(src, "CORRUPT_BYTES") != NULL) {
      const char *corrupt = "NOT_A_VALID_GLB_FILE";
      int rc = write_all(out_path, (const unsigned char *)corrupt, strlen(corrupt));
      free(src);
      return rc == 0 ? 0 : 5;
    }
    if (strstr(src, "OVERSIZED_BYTES") != NULL) {
      size_t big_len = 17u * 1024u * 1024u;
      unsigned char *big = (unsigned char *)calloc(1, big_len);
      if (!big) {
        free(src);
        return 5;
      }
      big[0] = 0x67;
      big[1] = 0x6C;
      big[2] = 0x54;
      big[3] = 0x46;
      big[4] = 2;
      int rc = write_all(out_path, big, big_len);
      free(big);
      free(src);
      return rc == 0 ? 0 : 5;
    }
    const char *cursor = src;
    while (*cursor) {
      while (*cursor == '\\r' || *cursor == '\\n') cursor++;
      if (!*cursor) break;
      if (strncmp(cursor, "GLB_BASE64:", 11) == 0) {
        const char *b64 = cursor + 11;
        while (*b64 == ' ' || *b64 == '\\t') b64++;
        unsigned char *payload = NULL;
        size_t payload_len = 0;
        if (decode_b64_line(b64, &payload, &payload_len) != 0) {
          free(src);
          return 5;
        }
        int rc = write_all(out_path, payload, payload_len);
        free(payload);
        if (rc != 0) {
          free(src);
          return 5;
        }
        break;
      }
      while (*cursor && *cursor != '\\r' && *cursor != '\\n') cursor++;
    }
    if (strstr(src, "STRICT_DIAG_FAIL") != NULL) {
      printf("{\\"strict\\":false,\\"failedSolids\\":1,\\"warnings\\":[\\"non-manifold shell\\"]}\\n");
      fflush(stdout);
    }
    if (strstr(src, "EXIT_NON_STRICT") != NULL) {
      fprintf(stderr, "strict mode failed solid: non-manifold edge\\n");
      free(src);
      return 3;
    }
    free(src);
    return 0;
  }
  fprintf(stderr, "unsupported args\\n");
  return 1;
}
`;

  writeFileSync(cPath, cSource, 'utf8');
  const candidates = [process.env['CC'], 'cc', 'gcc', 'clang'].filter(
    (entry): entry is string => typeof entry === 'string' && entry.trim().length > 0,
  );
  let lastError = 'No POSIX C compiler found (tried cc, gcc, clang).';
  for (const compiler of candidates) {
    try {
      execFileSync(compiler, ['-O2', '-o', exePath, cPath], { encoding: 'utf8' });
      chmodSync(exePath, 0o755);
      return exePath;
    } catch (err) {
      const e = err as {
        code?: string;
        stdout?: Buffer | string;
        stderr?: Buffer | string;
        message: string;
      };
      if (e.code === 'ENOENT') {
        lastError = `${compiler} not found`;
        continue;
      }
      throw new Error(
        `${compiler} failed: ${e.message}\nSTDOUT: ${String(e.stdout ?? '')}\nSTDERR: ${String(e.stderr ?? '')}`,
      );
    }
  }
  throw new Error(`Native POSIX test fixture compilation failed: ${lastError}`);
}

function compileNativeScultaFixture(
  targetDir: string,
  fileName: string,
  mode: 'full' | 'slow-probe',
): string {
  if (process.platform !== 'win32') {
    return compilePosixScultaFixture(targetDir, fileName, mode);
  }
  const exePath = join(targetDir, fileName);
  const csPath = join(targetDir, `${fileName}.cs`);
  if (!existsSync(CSC_EXE)) {
    throw new Error(`Missing C# compiler at ${CSC_EXE}`);
  }

  const csSource =
    mode === 'slow-probe'
      ? `using System;
using System.Threading;
public static class SlowProbeSculta {
  public static int Main(string[] args) {
    Thread.Sleep(4000);
    Console.WriteLine("sculta 0.0.0-slow");
    return 0;
  }
}`
      : `using System;
using System.Collections;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Threading;

public static class FixtureSculta {
  public static int Main(string[] args) {
    if (args.Length >= 2 && args[0] == "--sleep-child") {
      int ms = int.Parse(args[1]);
      Thread.Sleep(ms);
      return 0;
    }
    string logFile = Environment.GetEnvironmentVariable("SCULTA_TEST_IGNORED_LOG");
    string probeMarker = Directory.GetCurrentDirectory();
    if (args.Length >= 1 && args[0] == "--version") {
      Console.WriteLine("sculta 0.9.1-fixture-mit-boundary");
      return 0;
    }
    if (args.Length >= 5 && args[0] == "eval") {
      string outPath = null;
      string srcPath = null;
      for (int i = 1; i < args.Length; i++) {
        if (args[i] == "--out" && i + 1 < args.Length) {
          outPath = args[i + 1];
          i++;
        } else if (!args[i].StartsWith("-")) {
          srcPath = args[i];
        }
      }
      if (srcPath == null || outPath == null || !File.Exists(srcPath)) {
        Console.Error.WriteLine("missing --out or source file");
        return 2;
      }
      string src = File.ReadAllText(srcPath);
      if (src.Contains("CHECK_ENV")) {
        bool hasSecret = Environment.GetEnvironmentVariable("JOY_SECRET") != null ||
                         Environment.GetEnvironmentVariable("OPENAI_API_KEY") != null ||
                         Environment.GetEnvironmentVariable("HTTP_PROXY") != null;
        string noNet = Environment.GetEnvironmentVariable("NO_NETWORK") ?? "";
        Console.WriteLine("ENV_AUDIT hasSecret=" + (hasSecret ? "true" : "false") + " NO_NETWORK=" + noNet + " cwd=" + probeMarker);
        if (hasSecret || noNet != "1") {
          Console.Error.WriteLine("environment leak detected");
          return 4;
        }
      }
      if (src.Contains("HANG_WITH_CHILD")) {
        string selfExe = Assembly.GetExecutingAssembly().Location;
        ProcessStartInfo psi = new ProcessStartInfo(selfExe, "--sleep-child 30000");
        psi.UseShellExecute = false;
        psi.CreateNoWindow = true;
        Process child = Process.Start(psi);
        Console.WriteLine("{\\"childPid\\":" + child.Id + "}");
        Console.Out.Flush();
        Thread.Sleep(30000);
        return 0;
      }
      if (src.Contains("CORRUPT_BYTES")) {
        File.WriteAllBytes(outPath, System.Text.Encoding.ASCII.GetBytes("NOT_A_VALID_GLB_FILE"));
        return 0;
      }
      if (src.Contains("OVERSIZED_BYTES")) {
        byte[] big = new byte[17 * 1024 * 1024];
        big[0] = 0x67; big[1] = 0x6C; big[2] = 0x54; big[3] = 0x46;
        big[4] = 2; big[5] = 0; big[6] = 0; big[7] = 0;
        File.WriteAllBytes(outPath, big);
        return 0;
      }
      string glbB64 = null;
      foreach (string line in src.Split(new[] { '\\r', '\\n' }, StringSplitOptions.RemoveEmptyEntries)) {
        if (line.StartsWith("GLB_BASE64:")) {
          glbB64 = line.Substring("GLB_BASE64:".Length).Trim();
          break;
        }
      }
      if (glbB64 != null) {
        byte[] payload = Convert.FromBase64String(glbB64);
        File.WriteAllBytes(outPath, payload);
      }
      if (src.Contains("STRICT_DIAG_FAIL")) {
        Console.WriteLine("{\\"strict\\":false,\\"failedSolids\\":1,\\"warnings\\":[\\"non-manifold shell\\"]}");
      }
      if (src.Contains("EXIT_NON_STRICT")) {
        Console.Error.WriteLine("strict mode failed solid: non-manifold edge");
        return 3;
      }
      return 0;
    }
    Console.Error.WriteLine("unsupported args");
    return 1;
  }
}
`;

  writeFileSync(csPath, csSource, 'utf8');
  try {
    execFileSync(CSC_EXE, ['/nologo', '/target:exe', `/out:${exePath}`, csPath], {
      encoding: 'utf8',
      windowsHide: true,
    });
  } catch (err) {
    const e = err as { stdout?: Buffer | string; stderr?: Buffer | string; message: string };
    throw new Error(
      `csc.exe failed: ${e.message}\nSTDOUT: ${String(e.stdout ?? '')}\nSTDERR: ${String(e.stderr ?? '')}`,
    );
  }
  return exePath;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('sculta geometry sidecar discovery, confinement, supervision, and MIT presets', () => {
  let suiteRoot: string;
  let trustedDir: string;
  let allowlistDir: string;
  let projectDir: string;
  let validExe: string;
  let allowlistExe: string;
  let slowProbeExe: string;
  let validGlbBase64: string;

  beforeAll(() => {
    suiteRoot = realpathSync(mkdtempSync(join(tmpdir(), 'joy-s5-sculta-suite-')));
    trustedDir = join(suiteRoot, 'trusted-bin');
    allowlistDir = join(suiteRoot, 'allowlist-bin');
    projectDir = join(suiteRoot, 'active-project');
    mkdirSync(trustedDir, { recursive: true });
    mkdirSync(allowlistDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });

    validExe = compileNativeScultaFixture(trustedDir, `fixture-sculta${EXE_EXT}`, 'full');
    allowlistExe = compileNativeScultaFixture(allowlistDir, `sculta${EXE_EXT}`, 'full');
    slowProbeExe = compileNativeScultaFixture(
      trustedDir,
      `slow-probe-sculta${EXE_EXT}`,
      'slow-probe',
    );

    const beaconScene = buildBuiltinMitPresetGeometryScene('wayfinder-beacon', {
      sceneId: 'sculta-generated-prop',
    });
    validGlbBase64 = Buffer.from(exportSceneDocumentToGlb(beaconScene)).toString('base64');
  });

  afterAll(() => {
    rmSync(suiteRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  });

  beforeEach(() => {
    clearGeometrySidecarProbeCacheForTests();
  });

  it('reports unavailable with zero probes on default offline unconfigured host', async () => {
    const res = await discoverGeometrySidecar({ env: {} });
    expect(res.configured).toBe(false);
    expect(res.available).toBe(false);
    expect(res.tier).toBe('unavailable');
    expect(res.networkIsolation).toBe('none');
    expect(res.probesAttempted).toBe(0);
    expect(res.probeCached).toBe(false);
    expect(res.reasonCode).toBe('SIDECAR_UNAVAILABLE');

    const mcpCap = toMcpGeometrySidecarCapability(res);
    expect(mcpCap.tier).toBe('unavailable');
    expect(mcpCap.probesAttempted).toBe(0);
    expect(mcpCap.licenseBoundary).toBe('external-mit-firewall');
  });

  it('rejects relative paths, bare commands, wrappers, non-MZ exes, project roots, temp dirs, and symlinks without probing', async () => {
    const cmdWrapper = join(trustedDir, 'fake-sculta.cmd');
    const batWrapper = join(trustedDir, 'fake-sculta.bat');
    const ps1Wrapper = join(trustedDir, 'fake-sculta.ps1');
    const shebangExe = join(trustedDir, `shebang-fake${EXE_EXT}`);
    const projectExe = join(projectDir, `sculta-in-project${EXE_EXT}`);
    const symlinkExe = join(trustedDir, `link-sculta${EXE_EXT}`);
    const symlinkParentDir = join(suiteRoot, 'link-bin-dir');

    writeFileSync(cmdWrapper, '@echo sculta 1.0.0\r\n', 'utf8');
    writeFileSync(batWrapper, '@echo sculta 1.0.0\r\n', 'utf8');
    writeFileSync(ps1Wrapper, 'Write-Output "sculta 1.0.0"\n', 'utf8');
    writeFileSync(shebangExe, '#!/usr/bin/env sh\necho hi\n', { encoding: 'utf8', mode: 0o755 });
    writeFileSync(projectExe, readFileSync(validExe));
    if (process.platform !== 'win32') {
      chmodSync(shebangExe, 0o755);
      chmodSync(projectExe, 0o755);
    }

    let createdFileSymlink = false;
    try {
      symlinkSync(validExe, symlinkExe, 'file');
      createdFileSymlink = lstatSync(symlinkExe).isSymbolicLink();
    } catch {
      createdFileSymlink = false;
    }

    symlinkSync(trustedDir, symlinkParentDir, process.platform === 'win32' ? 'junction' : 'dir');

    const rejections: readonly string[] = [
      'sculta',
      'sculta.exe',
      '.\\sculta.exe',
      './sculta',
      `${trustedDir}\\..\\trusted-bin\\fixture-sculta${EXE_EXT}`,
      `${trustedDir}/../trusted-bin/fixture-sculta${EXE_EXT}`,
      'https://example.com/sculta.exe',
      '\\\\server\\share\\sculta.exe',
      '//server/share/sculta',
      cmdWrapper,
      batWrapper,
      ps1Wrapper,
      shebangExe,
    ];

    for (const candidate of rejections) {
      const res = await discoverGeometrySidecar({
        explicitBin: candidate,
        env: {},
        allowTempDirForUnitTest: true,
      });
      expect(res.available, `Expected rejection for ${candidate}`).toBe(false);
      expect(res.reasonCode, `Expected SIDECAR_UNTRUSTED_PATH for ${candidate}`).toBe(
        'SIDECAR_UNTRUSTED_PATH',
      );
      expect(res.probesAttempted).toBe(0);
    }

    // Default (without allowTempDirForUnitTest) rejects paths inside os.tmpdir()
    const tempRejected = await discoverGeometrySidecar({
      explicitBin: validExe,
      env: {},
    });
    expect(tempRejected.available).toBe(false);
    expect(tempRejected.reasonCode).toBe('SIDECAR_UNTRUSTED_PATH');
    expect(tempRejected.probesAttempted).toBe(0);

    // Project-writable root is ALWAYS rejected even when allowTempDirForUnitTest is true
    const projectRejected = await discoverGeometrySidecar({
      explicitBin: projectExe,
      env: {},
      projectRoots: [projectDir],
      allowTempDirForUnitTest: true,
    });
    expect(projectRejected.available).toBe(false);
    expect(projectRejected.reasonCode).toBe('SIDECAR_UNTRUSTED_PATH');
    expect(projectRejected.probesAttempted).toBe(0);

    // Junction/symlink parent dir is always rejected
    const junctionRejected = await discoverGeometrySidecar({
      explicitBin: join(symlinkParentDir, basename(validExe)),
      env: {},
      allowTempDirForUnitTest: true,
    });
    expect(junctionRejected.available).toBe(false);
    expect(junctionRejected.reasonCode).toBe('SIDECAR_UNTRUSTED_PATH');
    expect(junctionRejected.probesAttempted).toBe(0);

    if (createdFileSymlink) {
      const fileLinkRejected = await discoverGeometrySidecar({
        explicitBin: symlinkExe,
        env: {},
        allowTempDirForUnitTest: true,
      });
      expect(fileLinkRejected.available).toBe(false);
      expect(fileLinkRejected.reasonCode).toBe('SIDECAR_UNTRUSTED_PATH');
      expect(fileLinkRejected.probesAttempted).toBe(0);
    }
  });

  it('probes at most once per canonical binary identity, caches positive/negative results, and supports allowlisted dirs', async () => {
    const first = await discoverGeometrySidecar({
      explicitBin: validExe,
      env: {},
      allowTempDirForUnitTest: true,
    });
    expect(first.available).toBe(true);
    expect(first.tier).toBe('supervised');
    expect(first.networkIsolation).toBe('discouraged-flags-env');
    expect(first.probesAttempted).toBe(1);
    expect(first.probeCached).toBe(false);
    expect(first.version).toBe('sculta 0.9.1-fixture-mit-boundary');

    const second = await discoverGeometrySidecar({
      explicitBin: validExe,
      env: {},
      allowTempDirForUnitTest: true,
    });
    expect(second.available).toBe(true);
    expect(second.probesAttempted).toBe(0);
    expect(second.probeCached).toBe(true);
    expect(second.version).toBe(first.version);

    const viaAllowlist = await discoverGeometrySidecar({
      env: { JOY_SCULTA_ALLOWLIST_DIRS: allowlistDir },
      allowTempDirForUnitTest: true,
    });
    expect(viaAllowlist.available).toBe(true);
    expect(viaAllowlist.canonicalPath).toBe(allowlistExe);
    expect(viaAllowlist.probesAttempted).toBe(1);

    // Slow probe hits <= 750ms deadline and caches negative result
    const t0 = Date.now();
    const slow1 = await discoverGeometrySidecar({
      explicitBin: slowProbeExe,
      probeTimeoutMs: 250,
      env: {},
      allowTempDirForUnitTest: true,
    });
    const slowElapsed = Date.now() - t0;
    expect(slow1.available).toBe(false);
    expect(slow1.tier).toBe('unavailable');
    expect(slow1.reasonCode).toBe('SIDECAR_TIMEOUT');
    expect(slow1.probesAttempted).toBe(1);
    expect(slowElapsed).toBeLessThan(2_500);

    const slow2 = await discoverGeometrySidecar({
      explicitBin: slowProbeExe,
      probeTimeoutMs: 250,
      env: {},
      allowTempDirForUnitTest: true,
    });
    expect(slow2.available).toBe(false);
    expect(slow2.probesAttempted).toBe(0);
    expect(slow2.probeCached).toBe(true);
  });

  it('never fabricates managed tier from unverified policy JSON', async () => {
    const fakePolicy = join(trustedDir, 'fake-policy.json');
    writeFileSync(
      fakePolicy,
      JSON.stringify({
        version: 1,
        egressMode: 'os-enforced-outbound-block',
        binaryPath: validExe,
        binarySha256: '0'.repeat(64),
        windowsFirewallRuleName: 'NonExistentJoyScultaBlockRule',
      }),
      'utf8',
    );
    const res = await discoverGeometrySidecar({
      explicitBin: validExe,
      managedPolicyPath: fakePolicy,
      env: {},
      allowTempDirForUnitTest: true,
    });
    expect(res.available).toBe(true);
    expect(res.policyVerified).toBe(false);
    expect(res.tier).toBe('supervised');
    expect(res.networkIsolation).toBe('discouraged-flags-env');
  });

  it('executes with shell=false, stripped env, closed GLB handoff, and S1 preflight', async () => {
    const poisonedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      JOY_SECRET: 'must-not-leak',
      OPENAI_API_KEY: 'sk-must-not-leak',
      HTTP_PROXY: 'http://127.0.0.1:9999',
    };
    const outPath = join(suiteRoot, 'generated-prop.glb');
    const res = await generatePropWithScultaOrFallback({
      sourceText: `CHECK_ENV\nGLB_BASE64:${validGlbBase64}\n`,
      outPath,
      explicitBin: validExe,
      env: poisonedEnv,
      allowTempDirForUnitTest: true,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.mode).toBe('generated');
    expect(res.substitutedPreset).toBeNull();
    expect(res.capabilityTier).toBe('supervised');
    expect(res.networkIsolation).toBe('discouraged-flags-env');
    expect(res.nodeCount).toBeGreaterThanOrEqual(4);
    expect(res.materialCount).toBeGreaterThanOrEqual(3);
    expect(res.diagnostics.scratchCleaned).toBe(true);
    expect(res.diagnostics.stdout).toContain('ENV_AUDIT hasSecret=false NO_NETWORK=1');
    expect(existsSync(outPath)).toBe(true);
    expect(res.outputPath).toBe(resolve(outPath));
  });

  it('kills stalled parent and descendant process tree on timeout and cleans scratch completely', async () => {
    const res = await runScultaSupervised({
      canonicalBinPath: validExe,
      sourceText: 'HANG_WITH_CHILD',
      remainingBudgetMs: 650,
      cooperativeGraceMs: 250,
    });
    expect(res.ok).toBe(false);
    expect(res.timedOut).toBe(true);
    expect(res.errorCode).toBe('SIDECAR_TIMEOUT');
    expect(res.termination.triggered).toBe(true);
    expect(res.termination.reason).toBe('timeout');
    expect(res.termination.descendantSnapshot.length).toBeGreaterThanOrEqual(1);
    expect(res.termination.survivingDescendantsAfterKill).toEqual([]);
    expect(res.termination.reaped).toBe(true);
    expect(res.scratchCleaned).toBe(true);
    expect(existsSync(res.scratchDir)).toBe(false);

    for (const desc of res.termination.descendantSnapshot) {
      expect(isPidAlive(desc.pid)).toBe(false);
    }
    if (res.termination.rootPid !== null) {
      expect(isPidAlive(res.termination.rootPid)).toBe(false);
    }
  });

  it('rejects corrupt, oversized, >256KiB source, non-strict diagnostics, and S1 preflight failures', async () => {
    // 1. > 256 KiB source rejected before spawn
    const oversizedSourceRes = await generatePropWithScultaOrFallback({
      sourceText: 'x'.repeat(MAX_SCULTA_SOURCE_BYTES + 16),
      explicitBin: validExe,
      allowTempDirForUnitTest: true,
    });
    expect(oversizedSourceRes.ok).toBe(false);
    if (!oversizedSourceRes.ok) {
      expect(oversizedSourceRes.errorCode).toBe('SIDECAR_INVALID_OUTPUT');
    }

    // 2. Corrupt non-GLB bytes rejected cleanly with scratch cleanup
    const corruptRes = await generatePropWithScultaOrFallback({
      sourceText: 'CORRUPT_BYTES',
      explicitBin: validExe,
      allowTempDirForUnitTest: true,
    });
    expect(corruptRes.ok).toBe(false);
    if (!corruptRes.ok) {
      expect(corruptRes.errorCode).toBe('SIDECAR_INVALID_OUTPUT');
      expect(corruptRes.diagnostics.scratchCleaned).toBe(true);
    }

    // 3. Oversized >16MiB GLB rejected before read allocation
    const bigRes = await runScultaSupervised({
      canonicalBinPath: validExe,
      sourceText: 'OVERSIZED_BYTES',
      maxOutputBytes: MAX_SCULTA_OUTPUT_BYTES,
    });
    expect(bigRes.ok).toBe(false);
    expect(bigRes.errorCode).toBe('SIDECAR_INVALID_OUTPUT');
    expect(bigRes.scratchCleaned).toBe(true);

    // 4. Non-strict exit-0 diagnostic JSON rejected
    expect(detectStrictDiagnosticViolation('{"strict":false,"failedSolids":1}', '')).not.toBeNull();
    const strictDiagRes = await generatePropWithScultaOrFallback({
      sourceText: `STRICT_DIAG_FAIL\nGLB_BASE64:${validGlbBase64}\n`,
      explicitBin: validExe,
      allowTempDirForUnitTest: true,
    });
    expect(strictDiagRes.ok).toBe(false);
    if (!strictDiagRes.ok) {
      expect(strictDiagRes.errorCode).toBe('SIDECAR_NON_STRICT');
    }

    // 5. Strict non-zero exit code rejected
    const strictExitRes = await generatePropWithScultaOrFallback({
      sourceText: 'EXIT_NON_STRICT',
      explicitBin: validExe,
      allowTempDirForUnitTest: true,
    });
    expect(strictExitRes.ok).toBe(false);
    if (!strictExitRes.ok) {
      expect(strictExitRes.errorCode).toBe('SIDECAR_NON_STRICT');
    }

    // 6. Valid GLB v2 binary with untrusted external image URI rejected at S1 preflight
    const badGltfJson = JSON.stringify({
      asset: { version: '2.0' },
      images: [{ uri: 'https://evil.example/secret.png' }],
    });
    const jsonPadLen = Math.ceil(Buffer.byteLength(badGltfJson) / 4) * 4;
    const jsonBuf = Buffer.alloc(jsonPadLen, 0x20);
    jsonBuf.write(badGltfJson, 0, 'utf8');
    const badGlb = Buffer.alloc(12 + 8 + jsonPadLen);
    badGlb.writeUInt32LE(0x46546c67, 0);
    badGlb.writeUInt32LE(2, 4);
    badGlb.writeUInt32LE(badGlb.length, 8);
    badGlb.writeUInt32LE(jsonPadLen, 12);
    badGlb.writeUInt32LE(0x4e4f534a, 16);
    jsonBuf.copy(badGlb, 20);
    const badPreflightRes = await generatePropWithScultaOrFallback({
      sourceText: `GLB_BASE64:${badGlb.toString('base64')}\n`,
      explicitBin: validExe,
      allowTempDirForUnitTest: true,
    });
    expect(badPreflightRes.ok).toBe(false);
    if (!badPreflightRes.ok) {
      expect(badPreflightRes.errorCode).toBe('SIDECAR_PREFLIGHT_FAILED');
      expect(badPreflightRes.diagnostics.scratchCleaned).toBe(true);
    }
  });

  it('substitutes deterministic built-in MIT presets cleanly on offline/unconfigured host or failed sidecar', async () => {
    for (const presetId of BUILTIN_MIT_SCENE_PRESET_IDS) {
      const outPath = join(suiteRoot, `fallback-${presetId}.glb`);
      const res = await generatePropWithScultaOrFallback({
        sourceText: 'prism(1, 2, 1)',
        outPath,
        presetFallback: presetId,
        env: {},
      });
      expect(res.ok).toBe(true);
      if (!res.ok) continue;
      expect(res.mode).toBe('preset-fallback');
      expect(res.substitutedPreset).toBe(presetId);
      expect(res.fallbackReasonCode).toBe('SIDECAR_UNAVAILABLE');
      expect(res.probesAttempted).toBe(0);
      expect(res.capabilityTier).toBe('unavailable');
      expect(res.nodeCount).toBeGreaterThanOrEqual(1);
      expect(res.diagnostics.preflight?.ok).toBe(true);
      expect(existsSync(outPath)).toBe(true);
    }

    // Also falls back on timed-out / hanging sculta executable
    const timeoutFallback = await generatePropWithScultaOrFallback({
      sourceText: 'HANG_WITH_CHILD',
      presetFallback: 'miniature-stage-set',
      explicitBin: validExe,
      remainingBudgetMs: 650,
      allowTempDirForUnitTest: true,
    });
    expect(timeoutFallback.ok).toBe(true);
    if (!timeoutFallback.ok) return;
    expect(timeoutFallback.mode).toBe('preset-fallback');
    expect(timeoutFallback.substitutedPreset).toBe('miniature-stage-set');
    expect(timeoutFallback.fallbackReasonCode).toBe('SIDECAR_TIMEOUT');
    expect(timeoutFallback.diagnostics.termination?.reaped).toBe(true);
    expect(timeoutFallback.diagnostics.scratchCleaned).toBe(true);
    expect(readdirSync(suiteRoot).some((f) => f.includes('joy-sculta-job'))).toBe(false);
  });
});
