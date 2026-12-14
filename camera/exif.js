// Minimal zero-dependency JPEG EXIF reader.
// Extracts only ExposureTime and ISOSpeedRatings when reported by the camera blob.
// Never invents or estimates missing values.
window.CameraExif = (function () {
  function readAscii(view, start, length) {
    let out = '';
    for (let i = 0; i < length; i++) {
      out += String.fromCharCode(view.getUint8(start + i));
    }
    return out;
  }

  function formatShutter(num, den) {
    if (!den || !num) return '';
    const sec = num / den;
    if (!isFinite(sec) || sec <= 0) return '';
    if (sec < 1) return '1/' + Math.round(den / num) + 's';
    return (sec < 10 ? sec.toFixed(1) : Math.round(sec)) + 's';
  }

  function scanIfd(view, tiffStart, tiffEnd, ifdRel, le) {
    const pos = tiffStart + ifdRel;
    if (pos + 2 > tiffEnd) return null;
    const count = view.getUint16(pos, le);
    const entries = {};
    for (let i = 0; i < count; i++) {
      const e = pos + 2 + i * 12;
      if (e + 12 > tiffEnd) break;
      const tag = view.getUint16(e, le);
      const type = view.getUint16(e + 2, le);
      const num = view.getUint32(e + 4, le);
      entries[tag] = { type, count: num, entryOffset: e };
    }
    return entries;
  }

  function parseJpegExif(buffer) {
    const result = { iso: '', shutter: '' };
    const view = new DataView(buffer);
    const len = view.byteLength;
    if (len < 4 || view.getUint16(0, false) !== 0xFFD8) return result;

    let pos = 2;
    while (pos + 2 <= len) {
      if (view.getUint8(pos) !== 0xFF) break;
      while (pos < len && view.getUint8(pos) === 0xFF) pos++;
      if (pos >= len) break;
      const marker = view.getUint8(pos++);
      if (marker === 0xDA || marker === 0xD9) break; // SOS or EOI
      if (marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) continue;
      if (pos + 2 > len) break;
      const segLen = view.getUint16(pos, false);
      if (segLen < 2 || pos + segLen > len) break;

      if (marker === 0xE1 && segLen >= 16 && readAscii(view, pos + 2, 6) === 'Exif\0\0') {
        const tiffStart = pos + 8;
        const tiffEnd = pos + segLen;
        const order = view.getUint16(tiffStart, false);
        const le = order === 0x4949 ? true : order === 0x4D4D ? false : null;
        if (le === null || view.getUint16(tiffStart + 2, le) !== 0x002A) return result;

        const ifd0Rel = view.getUint32(tiffStart + 4, le);
        const ifd0 = scanIfd(view, tiffStart, tiffEnd, ifd0Rel, le);
        if (!ifd0 || !ifd0[0x8769]) return result;

        const exifRel = view.getUint32(ifd0[0x8769].entryOffset + 8, le);
        const exif = scanIfd(view, tiffStart, tiffEnd, exifRel, le);
        if (!exif) return result;

        // ExposureTime (0x829A, RATIONAL = type 5)
        const exp = exif[0x829A];
        if (exp && exp.type === 5 && exp.count >= 1) {
          const valPos = tiffStart + view.getUint32(exp.entryOffset + 8, le);
          if (valPos + 8 <= tiffEnd) {
            result.shutter = formatShutter(
              view.getUint32(valPos, le),
              view.getUint32(valPos + 4, le)
            );
          }
        }

        // ISOSpeedRatings (0x8827, SHORT = type 3)
        const isoTag = exif[0x8827];
        if (isoTag && isoTag.type === 3 && isoTag.count >= 1) {
          const val = isoTag.count === 1
            ? view.getUint16(isoTag.entryOffset + 8, le)
            : (() => {
                const p = tiffStart + view.getUint32(isoTag.entryOffset + 8, le);
                return p + 2 <= tiffEnd ? view.getUint16(p, le) : 0;
              })();
          if (val > 0) result.iso = String(val);
        }

        // Fallback: RecommendedExposureIndex (0x8832, LONG = type 4)
        if (!result.iso && exif[0x8832] && exif[0x8832].type === 4) {
          const val = view.getUint32(exif[0x8832].entryOffset + 8, le);
          if (val > 0) result.iso = String(val);
        }
        return result;
      }

      pos += segLen;
    }
    return result;
  }

  async function readExposureAndIso(blob) {
    try {
      if (!blob || blob.type !== 'image/jpeg') return { iso: '', shutter: '' };
      // EXIF always sits near the front of the JPEG; slice to keep parsing fast and tiny
      const head = await blob.slice(0, 256 * 1024).arrayBuffer();
      return parseJpegExif(head);
    } catch {
      return { iso: '', shutter: '' };
    }
  }

  return { readExposureAndIso };
})();
