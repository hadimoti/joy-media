import { createHash } from 'node:crypto';
import { zipSync, type Zippable } from 'fflate';
import { MAX_PNG_INPUT_BYTES, probePng } from './probe-png.js';

const MAX_STORYBOARD_SHOTS = 12;
const MAX_STORYBOARD_PIXELS = 1920 * 1080;
const MAX_STORYBOARD_PNG_BYTES = 64 * 1024 * 1024;
const MAX_STORYBOARD_ARCHIVE_BYTES = MAX_STORYBOARD_PNG_BYTES + 512 * 1024;
const SLIDE_WIDTH = 12_192_000;
const SLIDE_HEIGHT = 6_858_000;
const SLIDE_MARGIN = 320_000;
const SLIDE_HEADER = 610_000;
const SLIDE_FOOTER = 450_000;
const NS_A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const NS_P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const NS_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const NS_CT = 'http://schemas.openxmlformats.org/package/2006/content-types';

export interface StoryboardDocumentShot {
  /** Requested saved-project moment, in microseconds. Input order is retained. */
  readonly timeUs: number;
  /** Exact PNG bytes returned by the native saved-frame renderer. */
  readonly png: Uint8Array;
  /** SHA-256 from the native frame receipt. */
  readonly sha256: string;
}

export interface StoryboardDocumentInput {
  readonly projectId: string;
  readonly projectTitle: string;
  readonly revision: string;
  readonly width: number;
  readonly height: number;
  readonly shots: readonly StoryboardDocumentShot[];
}

export interface StoryboardPptxArtifact {
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly shotCount: number;
  readonly entries: readonly string[];
  readonly sourcePngSha256: readonly string[];
}

interface ValidatedShot extends StoryboardDocumentShot {
  readonly timeLabel: string;
  readonly bytes: Buffer;
}

interface ValidatedDocument {
  readonly projectId: string;
  readonly projectTitle: string;
  readonly revision: string;
  readonly width: number;
  readonly height: number;
  readonly shots: readonly ValidatedShot[];
}

/** Build a self-contained, script-free HTML document for Electron's printToPDF. */
export function buildStoryboardPdfHtml(input: StoryboardDocumentInput): string {
  const document = validateStoryboardDocument(input);
  const pages = document.shots
    .map((shot, index) => {
      const shotNumber = String(index + 1).padStart(2, '0');
      const alt = `Shot ${shotNumber} at ${shot.timeLabel}`;
      const pngUrl = `data:image/png;base64,${shot.bytes.toString('base64')}`;
      return `<section class="storyboard-page" aria-label="${escapeHtml(alt)}">
  <header class="storyboard-header">
    <div class="storyboard-heading">
      <h1 dir="auto">${escapeHtml(document.projectTitle)}</h1>
      <p>${escapeHtml(document.projectId)} · revision ${escapeHtml(document.revision)}</p>
    </div>
    <p class="storyboard-shot">${escapeHtml(alt)}</p>
  </header>
  <div class="storyboard-image"><img src="${pngUrl}" alt="${escapeHtml(alt)}"></div>
  <footer class="storyboard-footer">${escapeHtml(document.projectTitle)} · ${escapeHtml(document.revision)} · ${escapeHtml(shot.timeLabel)}</footer>
</section>`;
    })
    .join('\n');

  return `<!doctype html>
<html lang="en" dir="ltr">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src 'none'">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(document.projectTitle)} — storyboard</title>
  <style>
    @page { size: 16in 9in; margin: 0; }
    * { box-sizing: border-box; }
    html, body { width: 16in; margin: 0; padding: 0; color: #17191d; background: #fff; font-family: "Segoe UI", Tahoma, Arial, sans-serif; }
    .storyboard-page { width: 16in; height: 9in; padding: .36in .48in .32in; display: flex; flex-direction: column; gap: .12in; break-after: page; page-break-after: always; overflow: hidden; background: #fff; }
    .storyboard-page:last-child { break-after: auto; page-break-after: auto; }
    .storyboard-header { min-height: .64in; display: flex; align-items: center; justify-content: space-between; gap: .3in; border-bottom: 1px solid #e1e4e9; padding-bottom: .1in; }
    .storyboard-heading { min-width: 0; }
    h1 { max-width: 10.5in; margin: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-size: 22pt; line-height: 1.15; font-weight: 650; }
    .storyboard-heading p { margin: .04in 0 0; color: #5b6472; font-size: 9pt; }
    .storyboard-shot { flex: none; margin: 0; color: #3c4654; font-size: 12pt; font-variant-numeric: tabular-nums; }
    .storyboard-image { flex: 1; min-height: 0; display: grid; place-items: center; overflow: hidden; background: #fff; }
    .storyboard-image img { display: block; max-width: 100%; max-height: 100%; width: auto; height: auto; object-fit: contain; }
    .storyboard-footer { flex: none; height: .24in; color: #707987; font-size: 8pt; text-align: right; white-space: nowrap; overflow: hidden; }
  </style>
</head>
<body>
${pages}
</body>
</html>`;
}

/** Create a 16:9 OOXML PowerPoint deck with original captured PNG bytes. */
export function buildStoryboardPptx(input: StoryboardDocumentInput): StoryboardPptxArtifact {
  const document = validateStoryboardDocument(input);
  const entries: Zippable = {
    '[Content_Types].xml': contentTypesXml(document.shots.length),
    '_rels/.rels': rootRelationshipsXml(),
    'ppt/presentation.xml': presentationXml(document.shots.length),
    'ppt/_rels/presentation.xml.rels': presentationRelationshipsXml(document.shots.length),
    'ppt/slideMasters/slideMaster1.xml': slideMasterXml(),
    'ppt/slideMasters/_rels/slideMaster1.xml.rels': slideMasterRelationshipsXml(),
    'ppt/slideLayouts/slideLayout1.xml': slideLayoutXml(),
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels': slideLayoutRelationshipsXml(),
    'ppt/theme/theme1.xml': themeXml(),
  };

  document.shots.forEach((shot, index) => {
    const slideNumber = index + 1;
    entries[`ppt/slides/slide${slideNumber}.xml`] = slideXml(document, shot, index);
    entries[`ppt/slides/_rels/slide${slideNumber}.xml.rels`] = slideRelationshipsXml(slideNumber);
    entries[`ppt/media/image${slideNumber}.png`] = shot.bytes;
  });

  const bytes = zipSync(entries, { level: 0 });
  if (bytes.byteLength > MAX_STORYBOARD_ARCHIVE_BYTES)
    throw new Error('The storyboard PowerPoint exceeds its 64 MiB PNG size limit.');
  return {
    bytes,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    shotCount: document.shots.length,
    entries: Object.keys(entries),
    sourcePngSha256: document.shots.map((shot) => shot.sha256),
  };
}

export function formatStoryboardTime(timeUs: number): string {
  if (!Number.isSafeInteger(timeUs) || timeUs < 0)
    throw new Error('Storyboard moment must be a non-negative integer number of microseconds.');
  const totalSeconds = Math.floor(timeUs / 1_000_000);
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  const microseconds = timeUs % 1_000_000;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(microseconds).padStart(6, '0')}`;
}

function validateStoryboardDocument(input: StoryboardDocumentInput): ValidatedDocument {
  validateMetadata('Project ID', input.projectId, 256);
  validateMetadata('Project title', input.projectTitle, 512);
  validateMetadata('Saved revision', input.revision, 256);
  if (
    !Number.isSafeInteger(input.width) ||
    input.width < 1 ||
    !Number.isSafeInteger(input.height) ||
    input.height < 1 ||
    input.width * input.height > MAX_STORYBOARD_PIXELS
  )
    throw new Error('Storyboard canvas exceeds the 1920×1080 pixel limit.');
  if (
    !Array.isArray(input.shots) ||
    input.shots.length < 1 ||
    input.shots.length > MAX_STORYBOARD_SHOTS
  )
    throw new Error('Choose between 1 and 12 storyboard moments.');

  let totalBytes = 0;
  const shots = input.shots.map((shot) => {
    const timeLabel = formatStoryboardTime(shot.timeUs);
    if (
      !(shot.png instanceof Uint8Array) ||
      shot.png.byteLength < 1 ||
      shot.png.byteLength > MAX_PNG_INPUT_BYTES
    )
      throw new Error('A storyboard PNG is missing or exceeds its 32 MiB per-shot limit.');
    if (!/^[a-f0-9]{64}$/u.test(shot.sha256))
      throw new Error('A storyboard PNG receipt has an invalid SHA-256 digest.');
    const bytes = Buffer.from(shot.png);
    if (createHash('sha256').update(bytes).digest('hex') !== shot.sha256)
      throw new Error('A storyboard PNG no longer matches its captured SHA-256 digest.');
    const descriptor = probePng(bytes);
    if (descriptor.width !== input.width || descriptor.height !== input.height)
      throw new Error('Storyboard frames must match the saved composition dimensions.');
    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_STORYBOARD_PNG_BYTES)
      throw new Error('Storyboard PNGs exceed the 64 MiB total size limit.');
    return { ...shot, timeLabel, bytes };
  });
  return {
    projectId: input.projectId,
    projectTitle: input.projectTitle,
    revision: input.revision,
    width: input.width,
    height: input.height,
    shots,
  };
}

function validateMetadata(label: string, value: string, maxBytes: number): void {
  if (
    typeof value !== 'string' ||
    value.trim().length === 0 ||
    Buffer.byteLength(value, 'utf8') > maxBytes
  )
    throw new Error(`${label} is missing or exceeds its ${maxBytes}-byte limit.`);
  for (const character of value) {
    const codePoint = character.codePointAt(0)!;
    if (!(
      codePoint === 0x09 ||
      codePoint === 0x0a ||
      codePoint === 0x0d ||
      (codePoint >= 0x20 && codePoint <= 0xd7ff) ||
      (codePoint >= 0xe000 && codePoint <= 0xfffd) ||
      (codePoint >= 0x10000 && codePoint <= 0x10ffff)
    ))
      throw new Error(`${label} contains a character that cannot be written to a review document.`);
  }
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/gu, (character) => {
    switch (character) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      case "'":
        return '&#39;';
      default:
        return character;
    }
  });
}

function contentTypesXml(slideCount: number): Uint8Array {
  const slides = Array.from(
    { length: slideCount },
    (_, index) =>
      `<Override PartName="/ppt/slides/slide${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`,
  ).join('');
  return xml(`<Types xmlns="${NS_CT}">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  <Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>
  <Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>
  <Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>
  ${slides}
</Types>`);
}

function rootRelationshipsXml(): Uint8Array {
  return xml(`<Relationships xmlns="${NS_REL}">
  <Relationship Id="rId1" Type="${NS_R}/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`);
}

function presentationXml(slideCount: number): Uint8Array {
  const slides = Array.from(
    { length: slideCount },
    (_, index) => `<p:sldId id="${256 + index}" r:id="rId${index + 2}"/>`,
  ).join('');
  return xml(`<p:presentation xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}">
  <p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>
  <p:sldIdLst>${slides}</p:sldIdLst>
  <p:sldSz cx="${SLIDE_WIDTH}" cy="${SLIDE_HEIGHT}" type="screen16x9"/>
  <p:notesSz cx="6858000" cy="9144000"/>
</p:presentation>`);
}

function presentationRelationshipsXml(slideCount: number): Uint8Array {
  const slides = Array.from(
    { length: slideCount },
    (_, index) =>
      `<Relationship Id="rId${index + 2}" Type="${NS_R}/slide" Target="slides/slide${index + 1}.xml"/>`,
  ).join('');
  return xml(`<Relationships xmlns="${NS_REL}">
  <Relationship Id="rId1" Type="${NS_R}/slideMaster" Target="slideMasters/slideMaster1.xml"/>
  ${slides}
</Relationships>`);
}

function slideMasterXml(): Uint8Array {
  return xml(`<p:sldMaster xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}">
  <p:cSld name="JOY Storyboard"><p:spTree>${emptyShapeTree()}</p:spTree></p:cSld>
  <p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>
  <p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>
  <p:txStyles>
    <p:titleStyle><a:lvl1pPr algn="l"><a:defRPr sz="2800"/></a:lvl1pPr></p:titleStyle>
    <p:bodyStyle><a:lvl1pPr marL="0" indent="0"><a:defRPr sz="1800"/></a:lvl1pPr></p:bodyStyle>
    <p:otherStyle><a:lvl1pPr><a:defRPr sz="1400"/></a:lvl1pPr></p:otherStyle>
  </p:txStyles>
</p:sldMaster>`);
}

function slideMasterRelationshipsXml(): Uint8Array {
  return xml(`<Relationships xmlns="${NS_REL}">
  <Relationship Id="rId1" Type="${NS_R}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
  <Relationship Id="rId2" Type="${NS_R}/theme" Target="../theme/theme1.xml"/>
</Relationships>`);
}

function slideLayoutXml(): Uint8Array {
  return xml(`<p:sldLayout xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}" type="blank" preserve="1">
  <p:cSld name="Blank"><p:spTree>${emptyShapeTree()}</p:spTree></p:cSld>
  <p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:sldLayout>`);
}

function slideLayoutRelationshipsXml(): Uint8Array {
  return xml(`<Relationships xmlns="${NS_REL}">
  <Relationship Id="rId1" Type="${NS_R}/slideMaster" Target="../slideMasters/slideMaster1.xml"/>
</Relationships>`);
}

function themeXml(): Uint8Array {
  return xml(`<a:theme xmlns:a="${NS_A}" name="JOY Storyboard">
  <a:themeElements>
    <a:clrScheme name="JOY">
      <a:dk1><a:srgbClr val="17191D"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>
      <a:dk2><a:srgbClr val="343A45"/></a:dk2><a:lt2><a:srgbClr val="F2F4F7"/></a:lt2>
      <a:accent1><a:srgbClr val="6157D9"/></a:accent1><a:accent2><a:srgbClr val="168C8C"/></a:accent2>
      <a:accent3><a:srgbClr val="D98B32"/></a:accent3><a:accent4><a:srgbClr val="3E76B8"/></a:accent4>
      <a:accent5><a:srgbClr val="9A5BA5"/></a:accent5><a:accent6><a:srgbClr val="5A9A61"/></a:accent6>
      <a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink>
    </a:clrScheme>
    <a:fontScheme name="JOY">
      <a:majorFont><a:latin typeface="Arial"/><a:ea typeface="Arial"/><a:cs typeface="Arial"/></a:majorFont>
      <a:minorFont><a:latin typeface="Arial"/><a:ea typeface="Arial"/><a:cs typeface="Arial"/></a:minorFont>
    </a:fontScheme>
    <a:fmtScheme name="JOY">
      <a:fillStyleLst>
        <a:solidFill><a:schemeClr val="phClr"/></a:solidFill>
        <a:gradFill rotWithShape="1"><a:gsLst><a:gs pos="0"><a:schemeClr val="phClr"/></a:gs><a:gs pos="100000"><a:schemeClr val="phClr"/></a:gs></a:gsLst><a:lin ang="0" scaled="1"/></a:gradFill>
        <a:solidFill><a:schemeClr val="phClr"/></a:solidFill>
      </a:fillStyleLst>
      <a:lnStyleLst>
        <a:ln w="9525" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="solid"/><a:miter lim="800000"/></a:ln>
        <a:ln w="19050" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="solid"/><a:miter lim="800000"/></a:ln>
        <a:ln w="28575" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="solid"/><a:miter lim="800000"/></a:ln>
      </a:lnStyleLst>
      <a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>
      <a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>
    </a:fmtScheme>
  </a:themeElements>
</a:theme>`);
}

function slideXml(document: ValidatedDocument, shot: ValidatedShot, index: number): Uint8Array {
  const imageBox = {
    x: SLIDE_MARGIN,
    y: SLIDE_HEADER,
    width: SLIDE_WIDTH - 2 * SLIDE_MARGIN,
    height: SLIDE_HEIGHT - SLIDE_HEADER - SLIDE_FOOTER,
  };
  const scale = Math.min(imageBox.width / document.width, imageBox.height / document.height);
  const imageWidth = Math.max(1, Math.round(document.width * scale));
  const imageHeight = Math.max(1, Math.round(document.height * scale));
  const imageX = imageBox.x + Math.floor((imageBox.width - imageWidth) / 2);
  const imageY = imageBox.y + Math.floor((imageBox.height - imageHeight) / 2);
  const shotNumber = String(index + 1).padStart(2, '0');
  const timeText = `Shot ${shotNumber} · ${shot.timeLabel}`;
  const titleRtl = isRtl(document.projectTitle);
  const titleAlign = titleRtl ? 'r' : 'l';
  const titleRtlAttr = titleRtl ? ' rtl="1"' : '';
  const titleLang = titleRtl ? 'fa-IR' : 'en-US';
  const footer = `${document.projectId} · revision ${document.revision}`;

  return xml(`<p:sld xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}">
  <p:cSld name="Shot ${shotNumber}"><p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg><p:spTree>
    ${emptyShapeTree()}
    <p:pic>
      <p:nvPicPr><p:cNvPr id="2" name="Shot ${shotNumber} image" descr="${escapeXml(timeText)}"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr>
      <p:blipFill><a:blip r:embed="rId2"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>
      <p:spPr><a:xfrm><a:off x="${imageX}" y="${imageY}"/><a:ext cx="${imageWidth}" cy="${imageHeight}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
    </p:pic>
    ${textShape(3, 'Project title', SLIDE_MARGIN, 35_000, SLIDE_WIDTH - 2 * SLIDE_MARGIN, 270_000, document.projectTitle, 17, titleAlign, titleRtlAttr, titleLang)}
    ${textShape(4, 'Shot label', SLIDE_MARGIN, 315_000, SLIDE_WIDTH - 2 * SLIDE_MARGIN, 250_000, timeText, 11, 'l', '', 'en-US')}
    ${textShape(5, 'Project and saved revision', SLIDE_MARGIN, SLIDE_HEIGHT - 380_000, SLIDE_WIDTH - 2 * SLIDE_MARGIN, 260_000, footer, 10, 'l', '', 'en-US', '657080')}
  </p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:sld>`);
}

function textShape(
  id: number,
  name: string,
  x: number,
  y: number,
  width: number,
  height: number,
  text: string,
  pointSize: number,
  align: 'l' | 'r',
  rtl: string,
  language: string,
  color = '17191D',
): string {
  return `<p:sp>
      <p:nvSpPr><p:cNvPr id="${id}" name="${escapeXml(name)}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
      <p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${width}" cy="${height}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></p:spPr>
      <p:txBody><a:bodyPr wrap="square" anchor="ctr"><a:spAutoFit/></a:bodyPr><a:lstStyle/><a:p><a:pPr algn="${align}"${rtl}><a:buNone/></a:pPr><a:r><a:rPr lang="${language}" sz="${pointSize * 100}" b="1"><a:solidFill><a:srgbClr val="${color}"/></a:solidFill><a:latin typeface="Arial"/><a:ea typeface="Arial"/><a:cs typeface="Arial"/></a:rPr><a:t>${escapeXml(text)}</a:t></a:r><a:endParaRPr lang="${language}" sz="${pointSize * 100}"/></a:p></p:txBody>
    </p:sp>`;
}

function slideRelationshipsXml(slideNumber: number): Uint8Array {
  return xml(`<Relationships xmlns="${NS_REL}">
  <Relationship Id="rId1" Type="${NS_R}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
  <Relationship Id="rId2" Type="${NS_R}/image" Target="../media/image${slideNumber}.png"/>
</Relationships>`);
}

function emptyShapeTree(): string {
  return `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
    <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>`;
}

function isRtl(value: string): boolean {
  return /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufeff]/u.test(value);
}

function escapeXml(value: string): string {
  return value.replace(/[&<>"']/gu, (character) => {
    switch (character) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      case "'":
        return '&apos;';
      default:
        return character;
    }
  });
}

function xml(value: string): Uint8Array {
  return Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n${value}`, 'utf8');
}
