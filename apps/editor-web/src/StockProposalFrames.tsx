import { useEffect, useRef, useState } from 'react';
import type { CommandTransaction } from '@joy-media/commands';
import { renderStockProposalFrame } from './stock-proposal-frame.js';
import type { AgentPreviewStore } from './agent-preview-store.js';
import './StockProposalFrames.css';

export function numberStockProposalSources(
  frames: ReadonlyMap<string, Blob>,
  timeline: CommandTransaction | undefined,
) {
  const sources = new Map<string, number>();
  for (const command of timeline?.commands ?? []) {
    if (command.type !== 'timeline.insertClip' || command.payload.clip.kind !== 'video') continue;
    const { clip } = command.payload;
    if (!frames.has(clip.assetId)) continue;
    if (!sources.has(clip.assetId)) sources.set(clip.assetId, sources.size + 1);
  }
  for (const id of frames.keys()) {
    if (!sources.has(id)) sources.set(id, sources.size + 1);
  }
  return sources;
}

export function StockProposalFrames({
  store,
  version,
  sourceNumbers,
}: {
  store: AgentPreviewStore;
  version: number;
  sourceNumbers?: ReadonlyMap<string, number>;
}) {
  const frames = store.stockFrames?.(version);
  if (!frames?.size) return null;
  const numbers = sourceNumbers ?? numberStockProposalSources(frames, undefined);
  return (
    <section className="stock-proposal-sources" aria-label="Proposed stock media">
      <p>Source thumbnails · first frames</p>
      <p>
        Review the proposed timing below. Program does not show how these clips will look together.
        Source trims, fit and layer order may change what you see after applying.
      </p>
      <ul className="stock-proposal-source-grid" role="list">
        {[...numbers].map(([id, position]) => {
          const blob = frames.get(id);
          return blob === undefined ? null : (
            <li key={id} className="stock-proposal-source">
              <StockFrame id={id} blob={blob} store={store} version={version} position={position} />
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function StockFrame({
  id,
  blob,
  store,
  version,
  position,
}: {
  id: string;
  blob: Blob;
  store: AgentPreviewStore;
  version: number;
  position: number;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    return renderStockProposalFrame(canvas, store, version, id, blob, () => setFailed(true));
  }, [blob, id, store, version]);
  const label = 'Stock source ' + position;
  return (
    <>
      {failed ? (
        <p role="alert">Stock media could not be previewed. Request a new edit.</p>
      ) : (
        <canvas
          ref={ref}
          role="img"
          aria-label={blob.type.startsWith('video/') ? label + ', first frame' : label}
        />
      )}
      <span className="stock-proposal-source-label" aria-hidden={failed ? undefined : true}>
        {label}
      </span>
    </>
  );
}
