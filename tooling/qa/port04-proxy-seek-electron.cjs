'use strict';
// Executed only by port04-proxy-seek.mjs with a synthetic in-memory payload.
const { app, BrowserWindow, session } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
if (path.resolve(app.getPath('userData')) !== path.resolve(payload.profile)) process.exit(2);
app.setPath('userData', payload.profile);
app.setPath('sessionData', payload.profile);
app.setPath('temp', payload.temp);
app.setPath('crashDumps', payload.temp);
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('no-proxy-server');

async function probe(original, proxy, name) {
  // VFR PTS ticks, from the hash-bound fixture manifest, are 3072, 7168,
  // 7680 and 14848 at 1/15360. The anchors lie within those frame intervals.
  const vfr = name === 'vfr-boundaries';
  const positions = vfr
    ? [
        0.35,
        0.485,
        0.7,
        1.1,
        7168 / 15360 - 0.01,
        7168 / 15360 + 0.01,
        14848 / 15360 - 0.01,
        14848 / 15360 + 0.01,
        7168 / 15360 - 0.01,
      ]
    : [1.9, 2.0, 2.05, 2.25, 2.55, 2.8, 2.05];
  const makeVideo = async (base64) => {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], { type: 'video/mp4' }));
    const video = document.createElement('video');
    video.preload = 'auto';
    video.muted = true;
    video.src = url;
    document.body.append(video);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('media load timeout')), 10000);
      video.addEventListener(
        'loadeddata',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
      video.addEventListener(
        'error',
        () => {
          clearTimeout(timer);
          reject(Error('media load failed'));
        },
        { once: true },
      );
    });
    return { video, url };
  };
  const capture = async (item, requested) => {
    const { video } = item;
    // A paused seek can report seeked before the compositor exposes the new
    // video frame to drawImage. Observe both events; never substitute a delay.
    // Reuse the already presented frame only for an exact no-op seek.
    if (item.presentedTime === undefined || Math.abs(video.currentTime - requested) > 0.000001) {
      await new Promise((resolve, reject) => {
        let sought = false,
          presented = false,
          callbackId;
        const cleanup = () => {
          clearTimeout(timer);
          video.removeEventListener('seeked', onSeeked);
          video.removeEventListener('error', onError);
          if (callbackId !== undefined) video.cancelVideoFrameCallback(callbackId);
        };
        const fail = (message) => {
          cleanup();
          reject(Error(message));
        };
        const finish = () => {
          if (sought && presented) {
            cleanup();
            resolve();
          }
        };
        const onSeeked = () => {
          sought = true;
          finish();
        };
        const onError = () => fail('seek failed');
        const onFrame = (_now, metadata) => {
          callbackId = undefined;
          if (sought && !video.seeking && metadata.mediaTime <= video.currentTime + 0.002) {
            item.presentedTime = metadata.mediaTime;
            presented = true;
            finish();
          } else callbackId = video.requestVideoFrameCallback(onFrame);
        };
        const timer = setTimeout(() => fail(`seek/presentation timeout at ${requested}`), 10000);
        video.addEventListener('seeked', onSeeked);
        video.addEventListener('error', onError);
        callbackId = video.requestVideoFrameCallback(onFrame);
        video.currentTime = requested;
      });
    }
    if (video.readyState < 2 || !video.videoWidth || !video.videoHeight)
      throw Error('no decoded frame after seek');
    const canvas = document.createElement('canvas');
    canvas.width = 64;
    canvas.height = 64;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    context.drawImage(video, 0, 0, 64, 64);
    return {
      requested,
      currentTime: video.currentTime,
      presentedTime: item.presentedTime,
      pixels: Array.from(context.getImageData(0, 0, 64, 64).data),
    };
  };
  const source = await makeVideo(original),
    derived = await makeVideo(proxy);
  try {
    const a = [],
      b = [];
    for (const position of positions) {
      a.push(await capture(source, position));
      b.push(await capture(derived, position));
    }
    const distance = (x, y) => {
      let sum = 0;
      for (let i = 0; i < x.length; i += 4)
        sum +=
          Math.abs(x[i] - y[i]) + Math.abs(x[i + 1] - y[i + 1]) + Math.abs(x[i + 2] - y[i + 2]);
      return sum / (64 * 64 * 3);
    };
    if (vfr) {
      const anchors = a.slice(0, 4);
      const separation = [];
      for (let i = 0; i < anchors.length; i++)
        for (let j = i + 1; j < anchors.length; j++) {
          separation.push({
            frames: [i, j],
            pixelDistance: distance(anchors[i].pixels, anchors[j].pixels),
          });
        }
      const rows = [0, 1, 2, 3].map((expected, n) => {
        const i = n + 4,
          frame = a[i],
          derivedFrame = b[i];
        const classify = (pixels) => {
          const distances = anchors.map((anchor) => distance(pixels, anchor.pixels));
          const error = distances[expected];
          const closestOther = Math.min(...distances.filter((_, j) => j !== expected));
          return {
            error,
            closestOther,
            identity: closestOther > error + 2 && closestOther > error * 1.2,
          };
        };
        const originalIdentity = classify(frame.pixels),
          proxyIdentity = classify(derivedFrame.pixels);
        const pixelError = distance(frame.pixels, derivedFrame.pixels);
        const reached =
          Math.abs(frame.currentTime - frame.requested) <= 0.002 &&
          Math.abs(derivedFrame.currentTime - frame.requested) <= 0.002;
        return {
          requested: frame.requested,
          boundary: n < 2 ? 7168 / 15360 : 14848 / 15360,
          side: n % 2 ? 'after' : 'before',
          expectedAnchor: expected,
          originalTime: frame.currentTime,
          proxyTime: derivedFrame.currentTime,
          originalPresentedTime: frame.presentedTime,
          proxyPresentedTime: derivedFrame.presentedTime,
          pixelError,
          originalIdentity,
          proxyIdentity,
          reached,
          match: reached && pixelError <= 12 && originalIdentity.identity && proxyIdentity.identity,
        };
      });
      const repeatError = Math.max(
        distance(a[4].pixels, a[8].pixels),
        distance(b[4].pixels, b[8].pixels),
      );
      const repeatReached =
        Math.abs(a[8].currentTime - a[8].requested) <= 0.002 &&
        Math.abs(b[8].currentTime - b[8].requested) <= 0.002;
      const durationMatches = Math.abs(source.video.duration - derived.video.duration) <= 0.001;
      // The last fixture frame begins at 1.5 s. A proxy ending there cannot
      // reach the interior of that frame even if earlier boundary seeks pass.
      const tailPositions = [23040 / 15360 - 0.01, 23040 / 15360 + 0.01];
      const tailSource = [],
        tailProxy = [];
      for (const position of tailPositions) {
        tailSource.push(position < source.video.duration ? await capture(source, position) : null);
        tailProxy.push(position < derived.video.duration ? await capture(derived, position) : null);
      }
      const tailSeparation = tailSource.every(Boolean)
        ? distance(tailSource[0].pixels, tailSource[1].pixels)
        : null;
      const tailRows = tailPositions.map((requested, i) => {
        const original = tailSource[i],
          proxy = tailProxy[i];
        if (!original || !proxy || !tailSource[1 - i])
          return {
            requested,
            originalReachable: !!original,
            proxyReachable: !!proxy,
            match: false,
          };
        const pixelError = distance(original.pixels, proxy.pixels);
        const closestOther = distance(tailSource[1 - i].pixels, proxy.pixels);
        const reached =
          Math.abs(original.currentTime - requested) <= 0.002 &&
          Math.abs(proxy.currentTime - requested) <= 0.002;
        return {
          requested,
          originalReachable: true,
          proxyReachable: true,
          originalTime: original.currentTime,
          proxyTime: proxy.currentTime,
          originalPresentedTime: original.presentedTime,
          proxyPresentedTime: proxy.presentedTime,
          pixelError,
          closestOther,
          reached,
          match:
            reached &&
            pixelError <= 12 &&
            closestOther > pixelError + 2 &&
            closestOther > pixelError * 1.2,
        };
      });
      return {
        electron: navigator.userAgent,
        originalDuration: source.video.duration,
        proxyDuration: derived.video.duration,
        durationMatches,
        anchorPositions: positions.slice(0, 4),
        separation,
        rows,
        repeatError,
        repeatReached,
        tailSeparation,
        tailRows,
        passed:
          durationMatches &&
          separation.every((pair) => pair.pixelDistance > 2) &&
          rows.every((row) => row.match) &&
          repeatReached &&
          repeatError <= 2 &&
          tailSeparation !== null &&
          tailSeparation > 2 &&
          tailRows.every((row) => row.match),
      };
    }
    const interior = [2, 3, 4, 5];
    const rows = a.map((frame, i) => {
      const pixelError = distance(frame.pixels, b[i].pixels);
      const alternatives = interior
        .filter((j) => j !== i)
        .map((j) => distance(frame.pixels, b[j].pixels));
      const closestOther = alternatives.length ? Math.min(...alternatives) : null;
      // Interior positions are deliberately far apart. Require an absolute and
      // relative margin so visually indistinguishable frames cannot pass as IDs.
      const identity =
        !interior.includes(i) || (closestOther > pixelError + 2 && closestOther > pixelError * 1.2);
      const reached =
        !interior.includes(i) ||
        (Math.abs(frame.currentTime - frame.requested) <= 0.01 &&
          Math.abs(b[i].currentTime - frame.requested) <= 0.01);
      return {
        requested: frame.requested,
        originalTime: frame.currentTime,
        proxyTime: b[i].currentTime,
        originalPresentedTime: frame.presentedTime,
        proxyPresentedTime: b[i].presentedTime,
        pixelError,
        closestOther,
        identity,
        reached,
        match:
          Math.abs(frame.currentTime - b[i].currentTime) <= 0.01 &&
          pixelError <= 12 &&
          identity &&
          reached,
      };
    });
    const repeatError = Math.max(
      distance(a[2].pixels, a[6].pixels),
      distance(b[2].pixels, b[6].pixels),
    );
    const durationMatches = Math.abs(source.video.duration - derived.video.duration) <= 0.001;
    return {
      electron: navigator.userAgent,
      originalDuration: source.video.duration,
      proxyDuration: derived.video.duration,
      durationMatches,
      rows,
      repeatError,
      passed: durationMatches && rows.every((row) => row.match) && repeatError <= 2,
    };
  } finally {
    for (const item of [source, derived]) {
      item.video.removeAttribute('src');
      item.video.load();
      item.video.remove();
      URL.revokeObjectURL(item.url);
    }
  }
}

app
  .whenReady()
  .then(async () => {
    if (
      path.resolve(session.defaultSession.getStoragePath() || '') !== path.resolve(payload.profile)
    )
      throw Error('session path mismatch');
    session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
      callback({ cancel: !/^(data|blob):/u.test(details.url) });
    });
    const window = new BrowserWindow({
      show: false,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    await window.loadURL('data:text/html,<!doctype html><title>Synthetic seek</title>');
    const results = [];
    for (const fixture of payload.cases) {
      const result = await window.webContents.executeJavaScript(
        `(${probe.toString()})(${JSON.stringify(fixture.original)},${JSON.stringify(fixture.proxy)},${JSON.stringify(fixture.name)})`,
      );
      results.push({
        name: fixture.name,
        fixtureSha256: fixture.fixtureSha256,
        proxySha256: fixture.proxySha256,
        ...result,
      });
    }
    console.log(
      `PORT04_RESULT:${JSON.stringify({ cases: results, passed: results.every((result) => result.passed) })}`,
    );
    app.exit(0);
  })
  .catch((error) => {
    console.error(`PORT04_FAILURE: ${error.message}`);
    app.exit(1);
  });
