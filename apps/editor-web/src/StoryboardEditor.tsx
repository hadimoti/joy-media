import { useEffect, useState } from 'react';
import { isUnresolvedImportAssetId } from '@joy-media/project-schema';
import type { AssetRecordV1, StoryboardCardV1, StoryboardV1 } from '@joy-media/project-schema';
import type { VisualObjectTransaction } from '@joy-media/property-system';

type Dispatch = (transaction: VisualObjectTransaction) => void;

function cardValues(card: StoryboardCardV1) {
  return {
    caption: card.caption,
    durationUs: card.durationUs,
    ...(card.durationRational === undefined ? {} : { durationRational: card.durationRational }),
    ...(card.assetId === undefined ? {} : { assetId: card.assetId }),
    ...(card.characterRefs === undefined ? {} : { characterRefs: card.characterRefs }),
    ...(card.linkedClipId === undefined ? {} : { linkedClipId: card.linkedClipId }),
    ...(card.linkedTrackId === undefined ? {} : { linkedTrackId: card.linkedTrackId }),
    ...(card.linkedCompositionId === undefined
      ? {}
      : { linkedCompositionId: card.linkedCompositionId }),
    ...(card.templateOriginCardId === undefined
      ? {}
      : { templateOriginCardId: card.templateOriginCardId }),
  };
}

function CardEditor({
  card,
  index,
  count,
  assets,
  onDispatch,
  onMove,
  onRemove,
}: {
  readonly card: StoryboardCardV1;
  readonly index: number;
  readonly count: number;
  readonly assets: Readonly<Record<string, AssetRecordV1>>;
  readonly onDispatch: Dispatch;
  readonly onMove: (offset: number) => void;
  readonly onRemove: () => void;
}) {
  const [draft, setDraft] = useState(() => ({
    expected: cardValues(card),
    caption: card.caption,
    duration: String(card.durationUs),
    asset: card.assetId ?? '',
  }));
  const [error, setError] = useState('');
  const {
    id,
    caption: savedCaption,
    durationUs: savedDuration,
    durationRational,
    assetId,
    characterRefs,
    linkedClipId,
    linkedTrackId,
    linkedCompositionId,
    templateOriginCardId,
  } = card;
  useEffect(() => {
    setDraft((current) =>
      current.caption === current.expected.caption &&
      current.duration === String(current.expected.durationUs) &&
      current.asset === (current.expected.assetId ?? '')
        ? {
            expected: {
              caption: savedCaption,
              durationUs: savedDuration,
              ...(durationRational === undefined ? {} : { durationRational }),
              ...(assetId === undefined ? {} : { assetId }),
              ...(characterRefs === undefined ? {} : { characterRefs }),
              ...(linkedClipId === undefined ? {} : { linkedClipId }),
              ...(linkedTrackId === undefined ? {} : { linkedTrackId }),
              ...(linkedCompositionId === undefined ? {} : { linkedCompositionId }),
              ...(templateOriginCardId === undefined ? {} : { templateOriginCardId }),
            },
            caption: savedCaption,
            duration: String(savedDuration),
            asset: assetId ?? '',
          }
        : current,
    );
  }, [
    id,
    savedCaption,
    savedDuration,
    durationRational,
    assetId,
    characterRefs,
    linkedClipId,
    linkedTrackId,
    linkedCompositionId,
    templateOriginCardId,
  ]);
  const { caption, duration, asset, expected } = draft;
  const selectedAsset = Object.hasOwn(assets, asset) ? assets[asset] : undefined;
  const savedAssetMissing = card.assetId !== undefined && !Object.hasOwn(assets, card.assetId);
  const supported = (item: AssetRecordV1) => item.kind === 'image' || item.kind === 'video';
  const missingOriginal = (item: AssetRecordV1) =>
    isUnresolvedImportAssetId(item.id) || item.originalIdentity?.state === 'unresolved-import';
  const available = (item: AssetRecordV1) => supported(item) && !missingOriginal(item);
  const changedExternally =
    card.caption !== expected.caption ||
    card.durationUs !== expected.durationUs ||
    card.assetId !== expected.assetId;
  const number = index + 1;
  return (
    <li>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const durationUs = Number(duration);
          if (!Number.isSafeInteger(durationUs) || durationUs < 1 || durationUs > 3_600_000_000) {
            setError('Duration must be a whole number from 1 to 3600000000 microseconds.');
            return;
          }
          if (
            caption === expected.caption &&
            durationUs === expected.durationUs &&
            asset === (expected.assetId ?? '')
          )
            return;
          try {
            if (changedExternally) throw new Error('storyboard card edit conflict');
            if (
              asset &&
              asset !== expected.assetId &&
              (!selectedAsset || !available(selectedAsset))
            ) {
              throw new Error('selected asset is unavailable');
            }
            const values = {
              caption,
              durationUs,
              ...(expected.durationRational === undefined
                ? {}
                : { durationRational: expected.durationRational }),
              ...(asset ? { assetId: asset } : {}),
              ...(expected.characterRefs === undefined
                ? {}
                : { characterRefs: expected.characterRefs }),
              ...(expected.linkedClipId === undefined
                ? {}
                : { linkedClipId: expected.linkedClipId }),
              ...(expected.linkedTrackId === undefined
                ? {}
                : { linkedTrackId: expected.linkedTrackId }),
              ...(expected.linkedCompositionId === undefined
                ? {}
                : { linkedCompositionId: expected.linkedCompositionId }),
              ...(expected.templateOriginCardId === undefined
                ? {}
                : { templateOriginCardId: expected.templateOriginCardId }),
            };
            onDispatch({
              label: 'Edit storyboard card',
              commands: [
                { type: 'storyboard.card.edit', payload: { cardId: card.id, expected, values } },
              ],
            });
            setDraft({ expected: values, caption, duration: String(durationUs), asset });
            setError('');
          } catch {
            setError(
              'Could not save this card. It may have changed; reload the current card or copy your draft before reloading.',
            );
          }
        }}
      >
        <fieldset>
          <legend>Card {number}</legend>
          <label>
            Caption
            <textarea
              aria-label={`Caption for card ${number}`}
              dir="auto"
              maxLength={2000}
              value={caption}
              onChange={(event) =>
                setDraft((current) => ({ ...current, caption: event.target.value }))
              }
            />
          </label>
          <label>
            Asset
            <select
              aria-label={`Asset for card ${number}`}
              value={asset}
              onChange={(event) =>
                setDraft((current) => ({ ...current, asset: event.target.value }))
              }
            >
              <option value="">No asset</option>
              {asset && !selectedAsset && (
                <option value={asset} disabled>
                  Missing asset: {asset}
                </option>
              )}
              {Object.entries(assets).map(([assetId, item]) => (
                <option key={assetId} value={assetId} disabled={!available(item)}>
                  {!supported(item)
                    ? `Unsupported asset: ${item.displayName} (${item.kind})`
                    : missingOriginal(item)
                      ? `Missing original: ${item.displayName}`
                      : `${item.displayName} (${item.kind})`}
                </option>
              ))}
            </select>
          </label>
          {savedAssetMissing && (
            <p>
              Missing asset: {card.assetId}. The existing storyboard reference must be repaired
              before edits can be saved.
            </p>
          )}
          {asset && !selectedAsset && asset !== card.assetId && <p>Missing asset: {asset}.</p>}
          {selectedAsset && !supported(selectedAsset) && (
            <p>
              Unsupported asset: {selectedAsset.displayName} ({selectedAsset.kind}).
            </p>
          )}
          {selectedAsset && missingOriginal(selectedAsset) && (
            <p>Missing original: {selectedAsset.displayName}.</p>
          )}
          <label>
            Duration (microseconds)
            <input
              aria-label={`Duration in microseconds for card ${number}`}
              type="number"
              min="1"
              max="3600000000"
              step="1"
              required
              value={duration}
              onChange={(event) =>
                setDraft((current) => ({ ...current, duration: event.target.value }))
              }
            />
          </label>
          {card.durationRational !== undefined && (
            <span className="storyboard-rational-duration">
              Rational: {card.durationRational.num}/{card.durationRational.den}s
            </span>
          )}
          {card.linkedClipId !== undefined && (
            <span className="storyboard-linked-cut">Timeline cut: {card.linkedClipId}</span>
          )}
          {card.characterRefs !== undefined && card.characterRefs.length > 0 && (
            <div className="storyboard-character-refs" aria-label={`Characters for card ${number}`}>
              {card.characterRefs.map((ref) => (
                <span key={`${ref.characterId}:${ref.assetId}`} dir="auto">
                  {ref.label} ({ref.characterId}
                  {ref.attribution?.author ? ` · ${ref.attribution.author}` : ''})
                </span>
              ))}
            </div>
          )}
          <button type="submit" aria-label={`Save card ${number}`}>
            Save
          </button>
          {(changedExternally || error) && (
            <button
              type="button"
              aria-label={`Reload card ${number}`}
              onClick={() => {
                setDraft({
                  expected: cardValues(card),
                  caption: card.caption,
                  duration: String(card.durationUs),
                  asset: card.assetId ?? '',
                });
                setError('');
              }}
            >
              Discard draft and reload card
            </button>
          )}
          <button
            type="button"
            aria-label={`Move card ${number} earlier`}
            disabled={index === 0}
            onClick={() => onMove(-1)}
          >
            Move earlier
          </button>
          <button type="button" aria-label={`Remove card ${number}`} onClick={onRemove}>
            Remove card
          </button>
          <button
            type="button"
            aria-label={`Move card ${number} later`}
            disabled={index === count - 1}
            onClick={() => onMove(1)}
          >
            Move later
          </button>
          {(error || changedExternally) && (
            <p role="alert">
              {error ||
                'This card changed elsewhere. Your draft is preserved; copy it or discard it and reload the card.'}
            </p>
          )}
        </fieldset>
      </form>
    </li>
  );
}

export function StoryboardEditor({
  board,
  assets = {},
  onDispatch,
  onPromoteToTimeline,
  onSyncFromTimeline,
  onDuplicateTemplate,
}: {
  readonly board: StoryboardV1 | undefined;
  readonly assets?: Readonly<Record<string, AssetRecordV1>>;
  readonly onDispatch: Dispatch;
  readonly onPromoteToTimeline?: () => void;
  readonly onSyncFromTimeline?: () => void;
  readonly onDuplicateTemplate?: () => void;
}) {
  const [error, setError] = useState('');
  if (board && board.version !== 1) return null;
  return (
    <section aria-label="Project storyboard" className="linked-shot-board-intro" dir="ltr">
      <h2>Project storyboard</h2>
      <p>Planning cards are separate from timeline clips.</p>
      <div className="storyboard-actions">
        <button
          type="button"
          disabled={(board?.cards.length ?? 0) >= 1000}
          onClick={() => {
            try {
              onDispatch({
                label: 'Add storyboard card',
                commands: [
                  {
                    type: 'storyboard.card.insert',
                    payload: {
                      expectedOrder: board ? board.cards.map((item) => item.id) : null,
                      index: board?.cards.length ?? 0,
                      card: { id: crypto.randomUUID(), caption: '', durationUs: 1_000_000 },
                    },
                  },
                ],
              });
              setError('');
            } catch {
              setError('Could not add a card. The storyboard may have changed; try again.');
            }
          }}
        >
          Add storyboard card
        </button>
        {onPromoteToTimeline !== undefined && (
          <button
            type="button"
            disabled={(board?.cards.length ?? 0) === 0}
            onClick={onPromoteToTimeline}
          >
            Promote sequence to timeline
          </button>
        )}
        {onSyncFromTimeline !== undefined && (
          <button type="button" onClick={onSyncFromTimeline}>
            Sync from timeline
          </button>
        )}
        {onDuplicateTemplate !== undefined && (
          <button
            type="button"
            disabled={board === undefined}
            onClick={onDuplicateTemplate}
          >
            Duplicate board as template
          </button>
        )}
      </div>
      {error && <p role="alert">{error}</p>}
      <ol>
        {board?.cards.map((card, index) => (
          <CardEditor
            key={card.id}
            card={card}
            index={index}
            count={board.cards.length}
            assets={assets}
            onDispatch={onDispatch}
            onRemove={() => {
              try {
                onDispatch({
                  label: 'Remove storyboard card',
                  commands: [
                    {
                      type: 'storyboard.card.remove',
                      payload: {
                        expectedOrder: board.cards.map((item) => item.id),
                        card,
                        removeBoard: false,
                      },
                    },
                  ],
                });
                setError('');
              } catch {
                setError('Could not remove this card. The storyboard may have changed; try again.');
              }
            }}
            onMove={(offset) => {
              const expectedOrder = board.cards.map((item) => item.id);
              const order = [...expectedOrder];
              const target = index + offset;
              if (target < 0 || target >= order.length) return;
              [order[index], order[target]] = [order[target]!, order[index]!];
              try {
                onDispatch({
                  label: 'Reorder storyboard cards',
                  commands: [
                    { type: 'storyboard.cards.reorder', payload: { expectedOrder, order } },
                  ],
                });
                setError('');
              } catch {
                setError('Could not reorder the cards. Try again.');
              }
            }}
          />
        ))}
      </ol>
    </section>
  );
}
