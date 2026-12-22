// Render only instances listed on the caller's already-authorized version of the study.
import { open } from 'node:fs/promises';
import {
  dicomRoot,
  instancePath,
  isValidUid,
  studyUidOf,
  parse,
  pixels,
  autoWindow,
  toRGBA,
} from '../../lib/dicom.mjs';
import { encodeJpeg } from '../../lib/jpeg.mjs';
import { HttpError } from '../../lib/http.mjs';
import { requireThat, source } from './common.mjs';

export async function renderFrame(a, study, ctx) {
  const studyUid = studyUidOf(study);
  requireThat(
    [studyUid, a.series, a.instance].every(isValidUid),
    'Supply valid recorded study, series and instance UIDs'
  );
  const series = study.series?.find((s) => s.uid === a.series);
  requireThat(
    series?.instance?.some((i) => i.uid === a.instance),
    'Instance unavailable in this study version',
    404
  );
  const path = instancePath(dicomRoot(), studyUid, a.series, a.instance);
  let handle;
  try {
    handle = await open(path, 'r');
  } catch {
    throw new HttpError(404, 'Instance pixels unavailable in the archive');
  }
  let bytes;
  try {
    requireThat((await handle.stat()).size <= 64 * 1024 * 1024, 'Instance exceeds the preview byte limit', 413);
    bytes = await handle.readFile();
  } finally {
    await handle.close();
  }
  const frameIndex = a.frame ?? 0;
  const href =
    '/dicom-web/wado?' +
    new URLSearchParams({
      studyUID: studyUid,
      seriesUID: a.series,
      objectUID: a.instance,
      _branch: ctx.branch,
      _asOf: ctx.asOf,
    });
  const provenance = { href, study: source(study, ctx), frameIndex, series: a.series, instance: a.instance };
  try {
    const file = parse(bytes);
    requireThat(
      file.str('SOPInstanceUID') === a.instance &&
        file.str('SeriesInstanceUID') === a.series &&
        file.str('StudyInstanceUID') === studyUid,
      'Archive UIDs disagree with the selected study',
      409
    );
    const rows = file.num('Rows'),
      columns = file.num('Columns'),
      frames = file.num('NumberOfFrames') ?? 1;
    requireThat(
      rows > 0 && columns > 0 && rows * columns <= 16e6 && rows * columns * frames <= 32e6,
      'Image exceeds the decoded preview size limit',
      413
    );
    requireThat(frameIndex < frames, 'Requested frame is outside the instance', 422);
    const info = pixels(file);
    requireThat(
      ['MONOCHROME1', 'MONOCHROME2', 'RGB'].includes(info.photometric),
      'Unsupported photometric interpretation',
      422
    );
    const frame = info.frame(frameIndex);
    requireThat((a.center === undefined) === (a.width === undefined), 'Specify window center and width together');
    const window = a.width === undefined ? autoWindow(frame, info) : { center: a.center, width: a.width };
    const rgba = toRGBA(frame, info, window);
    const step = Math.max(1, Math.ceil(Math.max(rows, columns) / 1000));
    const width = Math.ceil(columns / step),
      height = Math.ceil(rows / step);
    const channels = info.samples;
    const data = new Uint8Array(width * height * channels);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const index = (y * step * columns + x * step) * 4;
        for (let ch = 0; ch < channels; ch++) data[(y * width + x) * channels + ch] = rgba[index + ch];
      }
    }
    const encoded = encodeJpeg({ width, height, channels, data });
    const spacingTag =
      file.nums('PixelSpacing').length === 2
        ? 'PixelSpacing'
        : file.nums('ImagerPixelSpacing').length === 2
          ? 'ImagerPixelSpacing'
          : null;
    return {
      source: provenance,
      original: {
        rows,
        columns,
        frames,
        spacingTag,
        rowSpacingMm: info.rowSpacing,
        columnSpacingMm: info.columnSpacing,
      },
      display: {
        width,
        height,
        step,
        windowSource:
          channels !== 1
            ? null
            : a.width !== undefined
              ? 'caller'
              : info.windowCenter != null && info.windowWidth
                ? 'DICOM header'
                : 'frame intensity range',
        window: channels === 1 ? window : null,
        photometric: info.photometric,
        slope: info.slope,
        intercept: info.intercept,
        encoding: '8-bit JPEG preview; source pixel (x*step, y*step)',
      },
      image: { type: 'image', mimeType: 'image/jpeg', data: Buffer.from(encoded).toString('base64') },
    };
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(422, 'Instance could not be rendered: ' + e.message);
  }
}
