import { createHash as createSha256 } from 'node:crypto';
import { deflateSync, crc32 } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { unzipSync } from 'fflate';
import { buildStoryboardPdfHtml, buildStoryboardPptx } from './storyboard-document.js';

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function pngChunk(type: string, data: Buffer): Buffer {
  const chunkTypeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(chunkTypeAndData));
  return Buffer.concat([length, chunkTypeAndData, crc]);
}

function syntheticPng(): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(2, 0);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(Buffer.from([0, 255, 0, 0, 255, 0, 0, 255, 255]))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function source(projectTitle = '<Storyboard & one>') {
  const png = syntheticPng();
  const sha256 = createHash(png);
  return {
    projectId: 'synthetic-review',
    projectTitle,
    revision: 'saved-rev-17',
    width: 2,
    height: 1,
    shots: [
      { timeUs: 1_800_000, png, sha256 },
      { timeUs: 900_000, png, sha256 },
    ],
  };
}

function createHash(bytes: Buffer): string {
  return createSha256('sha256').update(bytes).digest('hex');
}

describe('storyboard review document generation', () => {
  it('renders escaped metadata and keeps explicit moments in caller order', () => {
    const html = buildStoryboardPdfHtml(source());

    expect(html).toContain('&lt;Storyboard &amp; one&gt;');
    expect(html).not.toContain('<Storyboard & one>');
    expect(html).not.toContain('https://');
    expect(html.indexOf('00:00:01.800000')).toBeLessThan(html.indexOf('00:00:00.900000'));
    expect(html.match(/class="storyboard-page"/gu)).toHaveLength(2);
    expect(html).toContain(`data:image/png;base64,${syntheticPng().toString('base64')}`);
  });

  it('writes an OOXML deck with one original PNG per slide in explicit order', () => {
    const deck = buildStoryboardPptx(source());
    const files = unzipSync(deck.bytes);

    expect(files['[Content_Types].xml']).toBeDefined();
    expect(files['ppt/presentation.xml']).toBeDefined();
    const firstSlide = Buffer.from(files['ppt/slides/slide1.xml']!).toString('utf8');
    const secondSlide = Buffer.from(files['ppt/slides/slide2.xml']!).toString('utf8');

    expect(firstSlide).toContain('00:00:01.800000');
    expect(secondSlide).toContain('00:00:00.900000');
    expect(firstSlide).toContain('&lt;Storyboard &amp; one&gt;');
    expect(firstSlide).toContain('</p:txBody>');
    expect(firstSlide).not.toContain('</a:txBody>');
    expect(Buffer.from(files['ppt/media/image1.png']!).equals(syntheticPng())).toBe(true);
    expect(Buffer.from(files['ppt/media/image2.png']!).equals(syntheticPng())).toBe(true);
    expect(deck.shotCount).toBe(2);
    expect(deck.sha256).toMatch(/^[a-f0-9]{64}$/u);
  });

  it('keeps Persian title RTL on the paragraph properties only', () => {
    const deck = buildStoryboardPptx(source('پروژه آزمایشی'));
    const files = unzipSync(deck.bytes);
    const slide = Buffer.from(files['ppt/slides/slide1.xml']!).toString('utf8');

    expect(slide).toContain('<a:bodyPr wrap="square" anchor="ctr"><a:spAutoFit/></a:bodyPr>');
    expect(slide).not.toContain('<a:bodyPr wrap="square" anchor="ctr" rtl="1">');
    expect(slide).toContain('<a:pPr algn="r" rtl="1"><a:buNone/></a:pPr>');
  });
});
