import type { ComponentType } from 'react';
import { BrowseIcon, CubeIcon, FilmIcon, ImageIcon, SpeakerOnIcon } from './icons.js';
import type { AssetCategory } from './asset-library-state.js';

/**
 * The section glyphs of the Asset Library. They come from the shared outline
 * set (T-D09), so the library's tabs have the same weight and colour as the
 * rest of the app.
 */
export const ASSET_CATEGORY_ICONS: Readonly<Record<AssetCategory, ComponentType>> = {
  all: BrowseIcon,
  image: ImageIcon,
  video: FilmIcon,
  audio: SpeakerOnIcon,
  '3d': CubeIcon,
};

export interface AssetLibraryIconDisposition {
  readonly id: string;
  readonly disposition: 'retained' | 'retired';
  readonly assetPath?: string;
  readonly reason: string;
}

/**
 * Explicit retained/retired icon disposition ledger for 1A-04 (D-01):
 * primary media-kind SVG tabs are retained; the 15 legacy VPS-bucket PNG
 * collection rail icons are retired from the UI.
 */
export const ASSET_LIBRARY_ICON_DISPOSITIONS: readonly AssetLibraryIconDisposition[] =
  Object.freeze([
    { id: 'all', disposition: 'retained', reason: 'Primary All media tab (BrowseIcon SVG)' },
    { id: 'image', disposition: 'retained', reason: 'Primary Images media tab (ImageIcon SVG)' },
    { id: 'video', disposition: 'retained', reason: 'Primary Video media tab (FilmIcon SVG)' },
    { id: 'audio', disposition: 'retained', reason: 'Primary Audio media tab (SpeakerOnIcon SVG)' },
    { id: '3d', disposition: 'retained', reason: 'Primary 3D media tab (CubeIcon SVG)' },
    {
      id: 'browse',
      disposition: 'retired',
      assetPath: 'asset/24_Browse.png',
      reason: '1A-04 retired VPS collection rail',
    },
    {
      id: 'elements',
      disposition: 'retired',
      assetPath: 'asset/24_creative.png',
      reason: '1A-04 retired VPS collection rail',
    },
    {
      id: 'logo',
      disposition: 'retired',
      assetPath: 'asset/24_Brand.png',
      reason: '1A-04 retired VPS collection rail',
    },
    {
      id: 'arrow',
      disposition: 'retired',
      assetPath: 'asset/24_arrows.png',
      reason: '1A-04 retired VPS collection rail',
    },
    {
      id: 'effects',
      disposition: 'retired',
      assetPath: 'ui/effects-org_24x24.png',
      reason: '1A-04 retired VPS collection rail',
    },
    {
      id: 'icon',
      disposition: 'retired',
      assetPath: 'asset/24_Icons.png',
      reason: '1A-04 retired VPS collection rail',
    },
    {
      id: 'illustration',
      disposition: 'retired',
      assetPath: 'asset/24_illustrator.png',
      reason: '1A-04 retired VPS collection rail',
    },
    {
      id: 'pattern',
      disposition: 'retired',
      assetPath: 'asset/24_patterns.png',
      reason: '1A-04 retired VPS collection rail',
    },
    {
      id: 'photo',
      disposition: 'retired',
      assetPath: 'asset/24_Images.png',
      reason: '1A-04 retired VPS collection rail',
    },
    {
      id: 'shape',
      disposition: 'retired',
      assetPath: 'asset/24_Shapes.png',
      reason: '1A-04 retired VPS collection rail',
    },
    {
      id: 'text',
      disposition: 'retired',
      assetPath: 'asset/24_Text.png',
      reason: '1A-04 retired VPS collection rail',
    },
    {
      id: 'ui',
      disposition: 'retired',
      assetPath: 'asset/24_UI.png',
      reason: '1A-04 retired VPS collection rail',
    },
    {
      id: 'clips',
      disposition: 'retired',
      assetPath: 'asset/24_video.png',
      reason: '1A-04 retired VPS collection rail',
    },
    {
      id: 'tracks',
      disposition: 'retired',
      assetPath: 'asset/24_Audio.png',
      reason: '1A-04 retired VPS collection rail',
    },
    {
      id: 'transition',
      disposition: 'retired',
      assetPath: 'ui/transition_24x24.png',
      reason: '1A-04 retired VPS collection rail',
    },
  ]);
