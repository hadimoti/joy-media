/* global document, window, MutationObserver */

// Serialized into the inspected page. Only weak references survive observer delivery.
export function installDetachedRootCensus() {
  if (typeof WeakRef !== 'function' || typeof MutationObserver !== 'function') {
    return { status: 'unsupported', reason: 'WeakRef and MutationObserver are required' };
  }

  const limit = 384;
  const recent = [];
  let cursor = 0;
  let cappedDeliveries = 0;
  let replacements = 0;
  const observer = new MutationObserver((records) => {
    let visited = 0;
    for (const { removedNodes } of records) {
      for (const node of removedNodes) {
        if (visited === limit) {
          cappedDeliveries++;
          return;
        }
        visited++;
        if (node.nodeType !== 1 && node.nodeType !== 11) continue;
        if (recent.length === limit) replacements++;
        recent[cursor] = new WeakRef(node);
        cursor = (cursor + 1) % limit;
      }
    }
  });
  observer.observe(document, { childList: true, subtree: true });

  window.__joyDetachedRootCensus = (bounds) => {
    const roots = new Set();
    for (let offset = 1; offset <= recent.length; offset++) {
      const node = recent[(cursor + limit - offset) % limit]?.deref();
      if (node === undefined || node.isConnected) continue;
      const root = node.getRootNode({ composed: true });
      if (root.nodeType === 1 || root.nodeType === 11) roots.add(root);
    }
    const ordered = [...roots].sort(
      (left, right) => (right.childElementCount ?? 0) - (left.childElementCount ?? 0),
    );
    const selected = [];
    let visitedNodes = 0;
    let selectedNodes = 0;
    let consideredRoots = 0;
    let oversizedRoots = 0;
    for (const root of ordered) {
      if (
        selected.length >= bounds.roots ||
        consideredRoots >= bounds.candidates ||
        visitedNodes >= bounds.walkedNodes
      )
        break;
      consideredRoots++;
      const walk = document.createTreeWalker(root);
      let count = 1;
      const budget = Math.min(bounds.nodesPerRoot, bounds.walkedNodes - visitedNodes);
      while (count <= budget && walk.nextNode()) count++;
      visitedNodes += Math.min(count, budget);
      if (count > budget || count > bounds.sampledNodes - selectedNodes) {
        oversizedRoots++;
        continue;
      }
      selectedNodes += count;
      selected.push({
        root,
        nodeName: root.nodeName,
        classes: root.getAttribute?.('class')?.slice(0, 160),
        subtreeNodes: count,
      });
    }
    // Returning an array lets CDP bind just the selected roots and release them as one group.
    return [
      JSON.stringify({
        candidateLimit: limit,
        observedEntries: recent.length,
        overwrittenEntries: replacements,
        cappedDeliveries,
        distinctDetachedRoots: roots.size,
        consideredRoots,
        oversizedRoots,
        selectedNodes,
        roots: selected.map(({ nodeName, classes, subtreeNodes }) => ({
          nodeName,
          classes,
          subtreeNodes,
        })),
      }),
      ...selected.map(({ root }) => root),
    ];
  };
  return { status: 'ready' };
}

const sampleBounds = {
  roots: 8,
  candidates: 24,
  nodesPerRoot: 4096,
  sampledNodes: 8192,
  walkedNodes: 16384,
};
const maxSites = 24;
const maxTargetDetails = 4;

export function detachedCensusError(error, operation) {
  const reason = error instanceof Error ? error.message : String(error);
  return {
    status: /method not found|wasn't found|unknown command|not implemented|-32601/iu.test(reason)
      ? 'unsupported'
      : 'failed',
    operation,
    reason,
  };
}

export async function sampleDetachedRootCensus(cdp) {
  const objectGroup = 'diagnostic-detached-root-census';
  const roots = [];
  const measuredTargets = new Set();
  let scope;
  let failure;
  let cleanup;
  let operation = 'Runtime.evaluate';
  try {
    const { result, exceptionDetails } = await cdp.send(operation, {
      expression: 'window.__joyDetachedRootCensus(' + JSON.stringify(sampleBounds) + ')',
      objectGroup,
    });
    if (exceptionDetails || !result?.objectId)
      throw new Error(exceptionDetails?.text ?? 'Detached root list has no inspector handle');
    operation = 'Runtime.getProperties';
    const { result: props, exceptionDetails: propertiesError } = await cdp.send(operation, {
      objectId: result.objectId,
      ownProperties: true,
    });
    if (propertiesError) throw new Error(propertiesError.text);
    const entries = new Map(props.map(({ name, value }) => [name, value]));
    scope = JSON.parse(entries.get('0')?.value);
    for (const [index, root] of scope.roots.entries()) {
      operation = 'DOMDebugger.getEventListeners';
      try {
        const objectId = entries.get(String(index + 1))?.objectId;
        if (!objectId) throw new Error('Detached root has no inspector handle');
        const { listeners } = await cdp.send(operation, { objectId, depth: -1, pierce: false });
        const newTargets = new Map();
        const repeatedTargets = new Set();
        const sites = new Map();
        let uniqueListeners = 0;
        let unidentifiedListeners = 0;
        for (const listener of listeners) {
          const { type, scriptId, lineNumber, columnNumber, useCapture, backendNodeId } = listener;
          if (!Number.isInteger(backendNodeId)) unidentifiedListeners++;
          else if (measuredTargets.has(backendNodeId)) {
            repeatedTargets.add(backendNodeId);
            continue;
          } else {
            newTargets.set(backendNodeId, (newTargets.get(backendNodeId) ?? 0) + 1);
            uniqueListeners++;
          }
          // Different handlers at the same source location still count separately.
          const key = JSON.stringify({ type, scriptId, lineNumber, columnNumber, useCapture });
          sites.set(key, (sites.get(key) ?? 0) + 1);
        }
        for (const target of newTargets.keys()) measuredTargets.add(target);
        const largestTargets = [...newTargets].sort(([, left], [, right]) => right - left);
        const topTargets = [];
        for (const [backendNodeId, listeners] of largestTargets.slice(0, maxTargetDetails)) {
          try {
            const { node } = await cdp.send('DOM.describeNode', { backendNodeId, depth: 0 });
            const classIndex =
              node.attributes?.findIndex((value, index) => index % 2 === 0 && value === 'class') ??
              -1;
            topTargets.push({
              backendNodeId,
              listeners,
              nodeName: node.nodeName,
              ...(classIndex === -1
                ? {}
                : { classes: node.attributes[classIndex + 1]?.slice(0, 160) }),
            });
          } catch (error) {
            topTargets.push({
              backendNodeId,
              listeners,
              ...detachedCensusError(error, 'DOM.describeNode'),
            });
          }
        }
        roots.push({
          ...root,
          status: 'sampled',
          uniqueTargets: newTargets.size,
          repeatedTargets: repeatedTargets.size,
          uniqueListeners,
          unidentifiedListeners,
          topTargets,
          sourceSites: sites.size,
          topSites: [...sites]
            .sort(([, left], [, right]) => right - left)
            .slice(0, maxSites)
            .map(([site, count]) => ({ ...JSON.parse(site), count })),
        });
      } catch (error) {
        const problem = detachedCensusError(error, operation);
        roots.push({ ...root, ...problem });
        if (problem.status === 'unsupported') {
          failure = problem;
          break;
        }
      }
    }
  } catch (error) {
    failure = detachedCensusError(error, operation);
  } finally {
    try {
      await cdp.send('Runtime.releaseObjectGroup', { objectGroup });
    } catch (error) {
      cleanup = detachedCensusError(error, 'Runtime.releaseObjectGroup');
    }
  }
  const measured = roots.filter(({ status }) => status === 'sampled');
  const status =
    failure?.status === 'unsupported' && measured.length === 0
      ? 'unsupported'
      : !scope || (roots.length > 0 && measured.length === 0)
        ? 'failed'
        : failure || cleanup || measured.length !== roots.length
          ? 'partial'
          : 'sampled';
  return {
    status,
    bounds: {
      ...sampleBounds,
      sourceSitesPerRoot: maxSites,
      describedTargetsPerRoot: maxTargetDetails,
    },
    ...(scope === undefined ? {} : { scope }),
    ...(failure === undefined ? {} : { failure }),
    ...(cleanup === undefined ? {} : { cleanup }),
    roots,
    uniqueListeners: measured.reduce((total, { uniqueListeners }) => total + uniqueListeners, 0),
    unidentifiedListeners: measured.reduce(
      (total, { unidentifiedListeners }) => total + unidentifiedListeners,
      0,
    ),
  };
}
