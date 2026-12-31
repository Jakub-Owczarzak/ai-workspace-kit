// Takes one file out of a .tar.gz or .zip that is held in memory. The caller checks the checksum of the result.
import { gunzipSync, inflateRawSync } from 'node:zlib';

const TAR_BLOCK = 512;
const ZIP_END = 0x06054b50;
const ZIP_ENTRY = 0x02014b50;

function fromTar(tar, wanted) {
  const text = (start, length) => tar.toString('latin1', start, start + length).replace(/\0.*$/s, '');
  for (let offset = 0; offset + TAR_BLOCK <= tar.length && tar[offset] !== 0; ) {
    const size = parseInt(text(offset + 124, 12), 8);
    const start = offset + TAR_BLOCK;
    if (text(offset, 100) === wanted) return tar.subarray(start, start + size);
    offset = start + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
  }
  return null;
}

function fromZip(zip, wanted) {
  let end = zip.length - 22;
  while (end >= 0 && zip.readUInt32LE(end) !== ZIP_END) end -= 1;
  if (end < 0) return null;
  let entry = zip.readUInt32LE(end + 16);
  while (zip.readUInt32LE(entry) === ZIP_ENTRY) {
    const nameLength = zip.readUInt16LE(entry + 28);
    if (zip.toString('utf8', entry + 46, entry + 46 + nameLength) === wanted) {
      const local = zip.readUInt32LE(entry + 42);
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      const packed = zip.subarray(start, start + zip.readUInt32LE(entry + 20));
      return zip.readUInt16LE(entry + 10) === 0 ? packed : inflateRawSync(packed);
    }
    entry += 46 + nameLength + zip.readUInt16LE(entry + 30) + zip.readUInt16LE(entry + 32);
  }
  return null;
}

export function extractFile(archive, archiveName, wanted) {
  const content = archiveName.endsWith('.zip') ? fromZip(archive, wanted) : fromTar(gunzipSync(archive), wanted);
  if (!content) throw new Error(`${archiveName} does not contain ${wanted}`);
  return content;
}
