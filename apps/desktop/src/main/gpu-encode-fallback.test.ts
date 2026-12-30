import { describe, expect, it } from 'vitest';
import {
  DEFAULT_VAAPI_DEVICE,
  DESKTOP_HARDWARE_ENCODER_CHAIN,
  DESKTOP_VAAPI_UPLOAD_FILTER,
  GPU_ENCODE_FALLBACK_ARGUMENT,
  GPU_ENCODE_FALLBACK_FEATURE,
  GPU_FAST_FAIL_EXIT_CODE,
  applyGpuEncodeFallback,
  buildDesktopVaapiArgs,
  buildDesktopVaapiProbeArgs,
  getDesktopHardwareEncoderChain,
  installGpuEncodeFallback,
  isGpuFastFail,
  probeDesktopVaapiSupport,
  runDesktopEncodeWithFallback,
  shouldRelaunchForGpuEncodeFallback,
  type GpuChildProcessGone,
  type GpuEncodeFallbackHost,
} from './gpu-encode-fallback.js';

const fastFail: GpuChildProcessGone = {
  type: 'GPU',
  reason: 'crashed',
  exitCode: GPU_FAST_FAIL_EXIT_CODE,
};
const launchArgv = ['joy-media.exe', '--some-flag'];
const fallbackArgv = [...launchArgv, GPU_ENCODE_FALLBACK_ARGUMENT];

function recordingHost(argv: readonly string[]) {
  const switches: { name: string; value?: string | undefined }[] = [];
  const relaunches: { args: string[] }[] = [];
  const logs: string[] = [];
  const exits: number[] = [];
  let listener: ((details: GpuChildProcessGone) => void) | undefined;
  const host: GpuEncodeFallbackHost = {
    commandLine: { appendSwitch: (name, value) => switches.push({ name, value }) },
    shutdown: async () => undefined,
    isQuitting: () => false,
    quit: () => undefined,
    relaunch: (options) => relaunches.push(options),
    exit: (code) => exits.push(code),
    onChildProcessGone: (next) => {
      listener = next;
    },
    log: (message) => logs.push(message),
  };
  installGpuEncodeFallback(host, argv);
  return {
    switches,
    relaunches,
    logs,
    exits: () => exits,
    emit: (details: GpuChildProcessGone) => listener?.(details),
  };
}

describe('GPU encode fallback', () => {
  it('recognises only a GPU process fast-fail with the observed exit code', () => {
    expect(isGpuFastFail(fastFail)).toBe(true);
    expect(isGpuFastFail({ ...fastFail, type: 'Utility' })).toBe(false);
    expect(isGpuFastFail({ ...fastFail, exitCode: 0 })).toBe(false);
    // An access violation is a different failure. It must not trigger the feature fallback.
    expect(isGpuFastFail({ ...fastFail, exitCode: -1073741819 })).toBe(false);
  });

  it('relaunches once after a GPU fast-fail, and never from the fallback session', () => {
    expect(shouldRelaunchForGpuEncodeFallback(fastFail, launchArgv)).toBe(true);
    expect(shouldRelaunchForGpuEncodeFallback(fastFail, fallbackArgv)).toBe(false);
    expect(shouldRelaunchForGpuEncodeFallback({ ...fastFail, type: 'Utility' }, launchArgv)).toBe(
      false,
    );
  });

  it('turns off only the Media Foundation video encoder feature, and only in the fallback session', () => {
    const normal = recordingHost(launchArgv);
    expect(normal.switches).toEqual([]);
    const fallback = recordingHost(fallbackArgv);
    expect(fallback.switches).toEqual([
      { name: 'disable-features', value: GPU_ENCODE_FALLBACK_FEATURE },
    ]);
    // Neither sandboxing nor hardware encoding as a whole is switched off.
    expect(fallback.switches.map((entry) => entry.name)).not.toContain('disable-gpu-sandbox');
    expect(fallback.switches.map((entry) => entry.name)).not.toContain(
      'disable-accelerated-video-encode',
    );
    expect(applyGpuEncodeFallback({ appendSwitch: () => undefined }, launchArgv)).toBe(false);
  });

  it('relaunches with the fallback argument, then exits, after a first GPU fast-fail', async () => {
    const session = recordingHost(launchArgv);
    session.emit(fastFail);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(session.relaunches).toEqual([
      { args: [...launchArgv.slice(1), GPU_ENCODE_FALLBACK_ARGUMENT] },
    ]);
    expect(session.exits()).toEqual([0]);
    expect(session.logs).toHaveLength(1);
  });

  it('waits for shutdown and handles repeated fast-fails only once', async () => {
    let finishShutdown: (() => void) | undefined;
    const actions: string[] = [];
    let emit: ((details: GpuChildProcessGone) => void) | undefined;
    const host: GpuEncodeFallbackHost = {
      commandLine: { appendSwitch: () => undefined },
      isQuitting: () => false,
      quit: () => undefined,
      shutdown: () => {
        actions.push('shutdown');
        return new Promise<void>((resolve) => {
          finishShutdown = resolve;
        });
      },
      relaunch: () => actions.push('relaunch'),
      exit: () => actions.push('exit'),
      onChildProcessGone: (listener) => {
        emit = listener;
      },
      log: () => undefined,
    };
    installGpuEncodeFallback(host, launchArgv);
    emit?.(fastFail);
    emit?.(fastFail);
    expect(actions).toEqual(['shutdown']);
    finishShutdown?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(actions).toEqual(['shutdown', 'relaunch', 'exit']);
  });

  it('does not relaunch or exit if shutdown fails', async () => {
    const actions: string[] = [];
    let emit: ((details: GpuChildProcessGone) => void) | undefined;
    installGpuEncodeFallback(
      {
        commandLine: { appendSwitch: () => undefined },
        isQuitting: () => false,
        quit: () => actions.push('quit'),
        shutdown: async () => {
          throw new Error('shutdown failed');
        },
        relaunch: () => actions.push('relaunch'),
        exit: () => actions.push('exit'),
        onChildProcessGone: (listener) => {
          emit = listener;
        },
        log: () => undefined,
      },
      launchArgv,
    );
    emit?.(fastFail);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(actions).toEqual(['quit']);
  });

  it('does not reopen the app if the user is already quitting', async () => {
    let emit: ((details: GpuChildProcessGone) => void) | undefined;
    const actions: string[] = [];
    installGpuEncodeFallback(
      {
        commandLine: { appendSwitch: () => undefined },
        shutdown: async () => {
          actions.push('shutdown');
        },
        isQuitting: () => true,
        quit: () => actions.push('quit'),
        relaunch: () => actions.push('relaunch'),
        exit: () => actions.push('exit'),
        onChildProcessGone: (listener) => {
          emit = listener;
        },
        log: () => undefined,
      },
      launchArgv,
    );
    emit?.(fastFail);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(actions).toEqual([]);
  });

  it('does not relaunch again when the fallback session also fast-fails', () => {
    const session = recordingHost(fallbackArgv);
    session.emit(fastFail);
    expect(session.relaunches).toEqual([]);
    expect(session.exits()).toEqual([]);
    expect(session.logs.some((message) => message.includes('not relaunching again'))).toBe(true);
  });

  it('ignores other child-process exits in a normal launch', () => {
    const session = recordingHost(launchArgv);
    session.emit({ ...fastFail, type: 'Utility' });
    session.emit({ type: 'GPU', reason: 'clean-exit', exitCode: 0 });
    expect(session.relaunches).toEqual([]);
    expect(session.exits()).toEqual([]);
    expect(session.logs).toEqual([]);
  });
});

describe('platform-aware hardware encoder chain & VAAPI guard', () => {
  it('preserves DESKTOP_HARDWARE_ENCODER_CHAIN and selects platform-specific chains', () => {
    expect(DESKTOP_HARDWARE_ENCODER_CHAIN).toEqual([
      'h264_nvenc',
      'h264_qsv',
      'h264_amf',
      'libx264',
    ]);
    expect(getDesktopHardwareEncoderChain('win32')).toEqual([
      'h264_nvenc',
      'h264_qsv',
      'h264_amf',
      'libx264',
    ]);
    expect(getDesktopHardwareEncoderChain('linux')).toEqual([
      'h264_nvenc',
      'h264_vaapi',
      'libx264',
    ]);
    expect(getDesktopHardwareEncoderChain('linux', { vaapiAvailable: false })).toEqual([
      'h264_nvenc',
      'libx264',
    ]);
    expect(getDesktopHardwareEncoderChain('darwin')).toEqual(['h264_videotoolbox', 'libx264']);
  });

  it('wires -vaapi_device and format=nv12,hwupload safely for VAAPI args and probe', () => {
    expect(buildDesktopVaapiArgs()).toEqual({
      encoder: 'h264_vaapi',
      device: DEFAULT_VAAPI_DEVICE,
      inputArgs: ['-vaapi_device', '/dev/dri/renderD128'],
      videoFilter: DESKTOP_VAAPI_UPLOAD_FILTER,
      encoderArgs: ['-c:v', 'h264_vaapi'],
    });

    expect(
      buildDesktopVaapiArgs({
        device: '/dev/dri/renderD129',
        baseFilter: 'scale=1920:1080,',
      }),
    ).toEqual({
      encoder: 'h264_vaapi',
      device: '/dev/dri/renderD129',
      inputArgs: ['-vaapi_device', '/dev/dri/renderD129'],
      videoFilter: 'scale=1920:1080,format=nv12,hwupload',
      encoderArgs: ['-c:v', 'h264_vaapi'],
    });

    // Does not duplicate hwupload if caller already uploaded frames.
    expect(buildDesktopVaapiArgs({ baseFilter: 'format=nv12,hwupload' }).videoFilter).toBe(
      'format=nv12,hwupload',
    );
    expect(() => buildDesktopVaapiArgs({ device: '/dev/dri/renderD128\0bad' })).toThrow(RangeError);

    expect(buildDesktopVaapiProbeArgs('/dev/dri/renderD128', 'h264_vaapi')).toEqual([
      '-hide_banner',
      '-loglevel',
      'error',
      '-vaapi_device',
      '/dev/dri/renderD128',
      '-f',
      'lavfi',
      '-i',
      'color=c=black:s=64x64:d=0.1',
      '-vf',
      'format=nv12,hwupload',
      '-frames:v',
      '1',
      '-c:v',
      'h264_vaapi',
      '-f',
      'null',
      '-',
    ]);
  });

  it('probes VAAPI only on Linux when the render device exists', () => {
    let deviceChecks = 0;
    let probeCalls = 0;
    const deviceExists = () => {
      deviceChecks++;
      return true;
    };
    const runProbe = () => {
      probeCalls++;
      return true;
    };

    expect(probeDesktopVaapiSupport({ platform: 'win32', deviceExists, runProbe })).toBe(false);
    expect(probeDesktopVaapiSupport({ platform: 'darwin', deviceExists, runProbe })).toBe(false);
    expect(deviceChecks).toBe(0);
    expect(probeCalls).toBe(0);

    expect(
      probeDesktopVaapiSupport({
        platform: 'linux',
        deviceExists: () => {
          deviceChecks++;
          return false;
        },
        runProbe,
      }),
    ).toBe(false);
    expect(deviceChecks).toBe(1);
    expect(probeCalls).toBe(0);

    expect(probeDesktopVaapiSupport({ platform: 'linux', deviceExists, runProbe })).toBe(true);
    expect(deviceChecks).toBe(2);
    expect(probeCalls).toBe(1);
  });

  it('walks linux nvenc -> vaapi -> libx264 when VAAPI probe succeeds and skips vaapi when probe fails', async () => {
    const triedWithVaapi: string[] = [];
    const fallbacksWithVaapi: string[] = [];
    const resVaapi = await runDesktopEncodeWithFallback(
      async (encoder) => {
        triedWithVaapi.push(encoder);
        if (encoder === 'h264_nvenc') {
          throw new Error('OpenEncodeSessionEx failed: maximum number of concurrent sessions');
        }
        if (encoder === 'h264_vaapi') {
          throw new Error('Failed to initialise VAAPI connection: -1 (unknown libva error).');
        }
        return encoder;
      },
      {
        platform: 'linux',
        vaapiProbe: () => true,
        onFallback: (r) => fallbacksWithVaapi.push(`${r.from}->${r.to}:${r.reason}`),
      },
    );
    expect(triedWithVaapi).toEqual(['h264_nvenc', 'h264_vaapi', 'libx264']);
    expect(resVaapi.encoder).toBe('libx264');
    expect(fallbacksWithVaapi).toEqual([
      'h264_nvenc->h264_vaapi:nvenc-busy',
      'h264_vaapi->libx264:hardware-unavailable',
    ]);

    const triedNoVaapi: string[] = [];
    const fallbacksNoVaapi: string[] = [];
    const resNoVaapi = await runDesktopEncodeWithFallback(
      async (encoder) => {
        triedNoVaapi.push(encoder);
        if (encoder === 'h264_nvenc') {
          throw new Error('Cannot load libcuda.so.1');
        }
        return encoder;
      },
      {
        platform: 'linux',
        vaapiProbe: () => false,
        onFallback: (r) => fallbacksNoVaapi.push(`${r.from}->${r.to}:${r.reason}`),
      },
    );
    expect(triedNoVaapi).toEqual(['h264_nvenc', 'libx264']);
    expect(resNoVaapi.encoder).toBe('libx264');
    expect(fallbacksNoVaapi).toEqual(['h264_nvenc->libx264:hardware-unavailable']);
  });
});
