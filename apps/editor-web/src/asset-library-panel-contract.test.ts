import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const panelSource = readFileSync(new URL('./AssetLibraryPanel.tsx', import.meta.url), 'utf8');
const appSource = readFileSync(new URL('./App.tsx', import.meta.url), 'utf8');
const iconSource = readFileSync(new URL('./asset-library-icons.ts', import.meta.url), 'utf8');

describe('AssetLibraryPanel successful import contract', () => {
  it('refreshes mounted media panels after the settings dialog changes the library directory', () => {
    expect(appSource).toContain('onDirectoryChanged={notifyAssetLibraryChanged}');
    expect(appSource).toContain(
      '() => window.dispatchEvent(new Event(ASSET_LIBRARY_CHANGED_EVENT))',
    );
  });

  it('uses the writer-gated panel storage rather than raw browser localStorage', () => {
    expect(panelSource).toContain('readonly storage: AssetLibraryStorage;');
    expect(panelSource).not.toContain('window.localStorage');
    expect(panelSource).not.toContain('localStorage.setItem');
  });

  it('opens the native local file picker directly without an intermediate web upload drawer', () => {
    expect(panelSource).toContain('aria-label="Media file"');
    expect(panelSource).toContain('onClick={openMediaFilePicker}');
    expect(panelSource).toContain('importPickedFiles(files)');
    expect(panelSource).not.toContain('asset-import-drawer');
    expect(panelSource).not.toContain('aria-label="Confirm import"');
    expect(panelSource).not.toContain('asset-import-hint');
    expect(panelSource).not.toContain('The file is verified, stored in this browser');
    expect(panelSource).not.toContain('JOY generates the opaque asset ID automatically.');
  });

  it('uses phase-neutral failure copy for the full cache, registration, and upload transaction', () => {
    expect(panelSource).toContain(
      'setStatus({ error: `Media import failed: ${message(error)}` });',
    );
    expect(panelSource).not.toContain('Failed to register media:');
  });

  it('includes ownership, applies the reveal state, and retains refresh reconciliation', () => {
    const successPath = panelSource.slice(
      panelSource.indexOf('const imported = await importMediaFile'),
      panelSource.indexOf('const addAssetToTimeline'),
    );

    expect(successPath).toContain(
      'items: includeOwnedAsset(current.items, new Set(), imported).items',
    );
    expect(successPath).toContain('const reveal = importedAssetRevealState(imported);');
    expect(successPath).not.toContain('setAssetSource');
    expect(successPath).toContain(
      "setCategory(reveal.category === 'all' ? 'image' : reveal.category);",
    );
    expect(successPath).toContain('setQuery(reveal.query);');
    expect(successPath).toContain('setSort(reveal.sort);');
    expect(successPath).toContain('setImportRevealVersion((version) => version + 1);');
    expect(successPath).toContain('await refresh();');
  });

  it('renders an add-to-timeline action for every rendered asset', () => {
    expect(panelSource).toContain('renderItem={(item, index) =>');
    expect(panelSource).toContain('`Add ${asset.displayName} to timeline`');
    expect(panelSource).not.toContain('<span>Add to timeline</span>');
  });

  it('carries verified import integrity metadata through the timeline callback', () => {
    const callbackContract = panelSource.slice(
      panelSource.indexOf('readonly onAddToTimeline?:'),
      panelSource.indexOf('/** Attach image/video to the built-in JOY Agent Engine'),
    );
    expect(callbackContract).toContain("readonly sha256: BrowserAsset['sha256'];");
    expect(callbackContract).toContain("readonly bytes: BrowserAsset['bytes'];");
    const cardAction = panelSource.slice(
      panelSource.indexOf('`Add ${asset.displayName} to timeline`'),
    );
    expect(cardAction).toContain('sha256: asset.sha256,');
    expect(cardAction).toContain('bytes: asset.bytes,');
  });

  it('loads only the desktop asset catalog and reports when the desktop app is unavailable', () => {
    const refreshPath = panelSource.slice(
      panelSource.indexOf('const refresh = useCallback'),
      panelSource.indexOf('  useEffect(() => {\n    void refresh();'),
    );
    expect(refreshPath).not.toContain('ensureProject(');
    expect(refreshPath).not.toContain('client.myAssets()');
    expect(refreshPath).not.toContain('if (!projectScopeReady) return;');
    expect(refreshPath).toContain('if (!isDesktopHost())');
    expect(refreshPath).toContain('getDesktopAssetLibraryCatalog()');
    expect(refreshPath).toContain('The asset library needs the JOY Media desktop app.');
    expect(refreshPath).not.toContain('client.sharedCloudAssets()');
    expect(refreshPath).not.toContain('getStoredMediaToken');
    expect(refreshPath).toMatch(/indexAssetLibraryCatalogs\(\[\s*\{\s*source,\s*assets\s*\},/);
    expect(refreshPath).toContain('items: indexedItems,');
    expect(refreshPath).toMatch(
      /client\.derivatives\((?:item\.)?asset\.projectId \|\| projectId,\s*(?:item\.)?asset\.id\)/,
    );
    expect(refreshPath).toContain('void Promise.all(');
  });

  it('removes sign-in, cloud listing, and stock discovery from the panel', () => {
    for (const removedBehavior of [
      'getStoredMediaToken',
      'MEDIA_SESSION_CHANGED_EVENT',
      'MediaSessionStorage',
      'sharedCloudAssets',
      'sharedCloudOriginalBytes',
      'fetchCloudOriginal',
      'asset.cloudBacked',
      'StockVideoDiscovery',
      'BrowserStockVideo',
      'STOCK_VIDEO_CATEGORIES',
      'stock-video-category-rail',
      'setAssetSource',
      'Cloud library',
      'Ready in cloud',
    ]) {
      expect(panelSource).not.toContain(removedBehavior);
    }
  });

  it('binds catalog deletion to its indexed source and witness and keeps original upload calls', () => {
    expect(
      panelSource.match(
        /client\.deleteAsset\(\s*asset\.projectId \|\| projectId,\s*asset\.id,\s*context\.witness,\s*\)/g,
      ),
    ).toHaveLength(2);
    expect(panelSource).toContain('item.source !== context');
    expect(panelSource).toContain('targets.some((item) => item.source !== context)');
    expect(panelSource).toContain(
      'client.uploadAssetOriginal(asset.projectId || projectId, asset, file)',
    );
    expect(panelSource).not.toContain('cloudObjectPurgeFailures');
    expect(panelSource).not.toContain('cloud cleanup will need an operational retry');
  });

  it('reports partial bulk-delete failures and keeps failed ids selected', () => {
    const bulkDelete = panelSource.slice(
      panelSource.indexOf('const bulkDelete = useCallback'),
      panelSource.indexOf('const visibleKeys = useMemo'),
    );

    expect(bulkDelete).toContain('summarizeBulkDeleteOutcomes(outcomes)');
    expect(bulkDelete).toContain('for (const key of completedKeys) next.delete(key);');
    expect(bulkDelete).toContain(': summary.status,');
  });

  it('reports concrete media category counts without an All tab', () => {
    const categoriesSlice = panelSource.slice(
      panelSource.indexOf('const categories:'),
      panelSource.indexOf('type Library3dModelItem'),
    );
    expect(categoriesSlice).not.toContain("'all'");
    expect(categoriesSlice).not.toContain("label: 'All'");
    expect(panelSource).toContain('formatCompactTabCount(count)');
    expect(panelSource).toMatch(
      /'3d':\s*models3dLoadedRef\.current\s*\?\s*models3d\.length\s*:\s*models3dTotal/,
    );
  });

  it('associates a cross-project catalog asset before adding it to the timeline', () => {
    expect(panelSource).toContain('catalogItem !== undefined');
    expect(panelSource).toContain('items.find(');
    expect(panelSource).toContain('client.associateAsset(projectId, catalogAsset.id),');
    expect(panelSource).toContain('const associated = await withAssetTimelineTimeout(');
    expect(panelSource).toContain(
      'setStatus(`${scopedAsset.displayName} added to the timeline.`);',
    );
    expect(panelSource).toContain('Could not add ${asset.displayName} to this project');
  });

  it('bounds and deduplicates catalog-to-timeline transactions', () => {
    expect(panelSource).toContain('const ASSET_TIMELINE_OPERATION_TIMEOUT_MS = 15_000;');
    expect(panelSource).toContain('withAssetTimelineTimeout(');
    expect(panelSource).toContain('timelineAddRef.current.has(addTrackingKey)');
    expect(panelSource).toContain(
      'Timeline insertion is unavailable; refresh the editor and retry.',
    );
    expect(panelSource).toContain('timelineAddRef.current.delete(addTrackingKey);');
  });

  it('defines the four concrete media categories with icons and wires tab selection', () => {
    const categoriesSlice = panelSource.slice(
      panelSource.indexOf('const categories:'),
      panelSource.indexOf('type Library3dModelItem'),
    );
    expect(categoriesSlice).not.toContain("'all'");
    expect(categoriesSlice).toContain("{ id: 'image', label: 'Images' }");
    expect(categoriesSlice).toContain("{ id: 'video', label: 'Video' }");
    expect(categoriesSlice).toContain("{ id: 'audio', label: 'Audio' }");
    expect(categoriesSlice).toContain("{ id: '3d', label: '3D' }");
    expect(iconSource).toContain('image: ImageIcon');
    expect(iconSource).toContain('video: FilmIcon');
    expect(iconSource).toContain('audio: SpeakerOnIcon');
    expect(iconSource).toContain("'3d': CubeIcon");
    expect(panelSource).toContain('label: entry.label');
    expect(panelSource).toContain('count,');
    expect(panelSource).toContain('countLabel: formatCompactTabCount(count),');
    expect(panelSource).toContain('icon: ASSET_CATEGORY_ICONS[entry.id]');
    expect(panelSource).toContain('ariaLabel:');
    expect(panelSource).toContain('tooltip:');
    expect(panelSource).toMatch(
      /'3d':\s*models3dLoadedRef\.current\s*\?\s*models3d\.length\s*:\s*models3dTotal/,
    );
    expect(panelSource).toContain('counts[asset.kind] += 1;');
    expect(panelSource).toContain('activeTab={category}');
    expect(panelSource).toContain('setCategory(nextCategory)');
  });

  it('retires the 15-bucket VPS collection sidebar and dead availability filter UI while keeping compact SVG category rails (1A-04)', () => {
    for (const retired of [
      'asset-library-sidebar',
      'assetCollectionIconUrl',
      'Filter by availability',
      'Cached locally',
      'Cache evicted',
      'Needs repair',
      'No derivative',
      'asset-list-header-collection',
    ]) {
      expect(panelSource, retired).not.toContain(retired);
    }
    expect(panelSource).toContain('className="asset-category-rail"');
    expect(panelSource).toContain('renderCategoryRailIcon');
    expect(panelSource).toContain("if (mediaCollections.length <= 2) return 'browse';");
    expect(iconSource).toContain('ASSET_LIBRARY_ICON_DISPOSITIONS');
    expect(iconSource).not.toContain('assetCollectionIconUrl');
  });
});
