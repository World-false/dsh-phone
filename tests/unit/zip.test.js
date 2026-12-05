import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  createZipBuffer,
  parseZipBuffer,
  listZipEntries,
  packZip,
  unpackZip
} from '../../server/utils/zip.js';

function makeTempDir(prefix = 'dsh-zip-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * Build a raw ZIP buffer bypassing `createZipBuffer` validation so we can
 * verify `parseZipBuffer` and `unpackZip` reject crafted malicious entries.
 */
function buildRawMaliciousZip(entryName, payloadText = 'pwned') {
  const nameBuf = Buffer.from(entryName, 'utf8');
  const dataBuf = Buffer.from(payloadText, 'utf8');
  const crc = zlib.crc32(dataBuf) >>> 0;

  const localHeader = Buffer.alloc(30 + nameBuf.length);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(0x0800, 6);
  localHeader.writeUInt16LE(0, 8); // STORE
  localHeader.writeUInt16LE(0, 10);
  localHeader.writeUInt16LE(0x5421, 12);
  localHeader.writeUInt32LE(crc, 14);
  localHeader.writeUInt32LE(dataBuf.length, 18);
  localHeader.writeUInt32LE(dataBuf.length, 22);
  localHeader.writeUInt16LE(nameBuf.length, 26);
  localHeader.writeUInt16LE(0, 28);
  nameBuf.copy(localHeader, 30);

  const cdHeader = Buffer.alloc(46 + nameBuf.length);
  cdHeader.writeUInt32LE(0x02014b50, 0);
  cdHeader.writeUInt16LE((3 << 8) | 20, 4);
  cdHeader.writeUInt16LE(20, 6);
  cdHeader.writeUInt16LE(0x0800, 8);
  cdHeader.writeUInt16LE(0, 10);
  cdHeader.writeUInt16LE(0, 12);
  cdHeader.writeUInt16LE(0x5421, 14);
  cdHeader.writeUInt32LE(crc, 16);
  cdHeader.writeUInt32LE(dataBuf.length, 20);
  cdHeader.writeUInt32LE(dataBuf.length, 24);
  cdHeader.writeUInt16LE(nameBuf.length, 28);
  cdHeader.writeUInt16LE(0, 30);
  cdHeader.writeUInt16LE(0, 32);
  cdHeader.writeUInt16LE(0, 34);
  cdHeader.writeUInt16LE(0, 36);
  cdHeader.writeUInt32LE(0, 38);
  cdHeader.writeUInt32LE(0, 42);
  nameBuf.copy(cdHeader, 46);

  const cdOffset = localHeader.length + dataBuf.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdHeader.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([localHeader, dataBuf, cdHeader, eocd]);
}

test('createZipBuffer / parseZipBuffer / listZipEntries 支持标准压缩与中文文件名', () => {
  const repeatedText = '你好，DSH 小手机！这是一段可压缩的中文内容。'.repeat(20);
  const binaryBytes = Buffer.from([0x00, 0x01, 0xfe, 0xff, 0x42, 0x99]);

  const zipBuf = createZipBuffer([
    { name: 'manifest.json', data: '{"id":"note-book","name":"便签"}' },
    { name: '文档/中文笔记.md', data: repeatedText },
    { name: '资源/二进制-样本.bin', data: binaryBytes },
    { name: '空目录/', data: undefined }
  ]);

  assert.equal(Buffer.isBuffer(zipBuf), true);
  assert.equal(zipBuf.readUInt32LE(0), 0x04034b50);

  const listed = listZipEntries(zipBuf);
  assert.deepEqual(
    listed.map((e) => e.name),
    ['manifest.json', '文档/中文笔记.md', '资源/二进制-样本.bin', '空目录/']
  );
  assert.equal(listed[3].isDirectory, true);

  const parsed = parseZipBuffer(zipBuf);
  assert.equal(parsed.length, 4);
  assert.equal(parsed[0].data.toString('utf8'), '{"id":"note-book","name":"便签"}');
  assert.equal(parsed[1].data.toString('utf8'), repeatedText);
  assert.deepEqual(parsed[2].data, binaryBytes);
  assert.equal(parsed[3].isDirectory, true);
});

test('packZip 与 unpackZip 支持磁盘目录与中文文件名无损往返', (t) => {
  const workDir = makeTempDir();
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));

  const srcDir = path.join(workDir, 'src');
  const outZip = path.join(workDir, 'out', '测试包.dshphone');
  const destDir = path.join(workDir, 'dest');

  fs.mkdirSync(path.join(srcDir, '子目录', '嵌套中文'), { recursive: true });
  fs.mkdirSync(path.join(srcDir, '保留空目录'), { recursive: true });
  fs.writeFileSync(path.join(srcDir, 'index.html'), '<h1>你好世界</h1>', 'utf8');
  fs.writeFileSync(path.join(srcDir, '子目录', '嵌套中文', '数据.json'), '{"ok":true}', 'utf8');

  const packInfo = packZip(srcDir, outZip);
  assert.equal(fs.existsSync(outZip), true);
  assert.equal(packInfo.entryCount, 3);

  const entriesFromFile = listZipEntries(outZip);
  assert.deepEqual(
    entriesFromFile.map((e) => e.name).sort(),
    ['index.html', '保留空目录/', '子目录/嵌套中文/数据.json'].sort()
  );

  const unpackInfo = unpackZip(outZip, destDir);
  assert.equal(unpackInfo.files.includes('子目录/嵌套中文/数据.json'), true);
  assert.equal(fs.readFileSync(path.join(destDir, 'index.html'), 'utf8'), '<h1>你好世界</h1>');
  assert.equal(
    fs.readFileSync(path.join(destDir, '子目录', '嵌套中文', '数据.json'), 'utf8'),
    '{"ok":true}'
  );
  assert.equal(fs.existsSync(path.join(destDir, '保留空目录')), true);
});

test('ZIP 打包与解包必须严格拦截路径穿越和绝对路径', (t) => {
  const workDir = makeTempDir();
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));

  const maliciousNames = [
    '../../evil.txt',
    'a/../../../evil.txt',
    '..\\..\\evil.txt',
    '/etc/passwd',
    'C:\\Windows\\evil.txt',
    'C:/evil.txt',
    'bad\0name.txt'
  ];

  for (const badName of maliciousNames) {
    assert.throws(
      () => createZipBuffer([{ name: badName, data: 'x' }]),
      (err) => err && (err.code === 'PATH_TRAVERSAL' || err.code === 'INVALID_ZIP_ENTRY')
    );
  }

  const destDir = path.join(workDir, 'safe-root', 'dest');
  fs.mkdirSync(destDir, { recursive: true });
  const outsideFile = path.join(workDir, 'evil.txt');

  for (const craftedName of ['../../evil.txt', 'nested/../../../evil.txt', '/tmp/evil.txt', 'C:/evil.txt']) {
    const evilZip = buildRawMaliciousZip(craftedName, 'malicious');
    assert.throws(
      () => parseZipBuffer(evilZip),
      (err) => err && err.code === 'PATH_TRAVERSAL'
    );
    assert.throws(
      () => unpackZip(evilZip, destDir),
      (err) => err && err.code === 'PATH_TRAVERSAL'
    );
    assert.equal(fs.existsSync(outsideFile), false);
  }
});

test('parseZipBuffer 检测到 CRC32 篡改必须报错', () => {
  const validZip = createZipBuffer([{ name: 'hello.txt', data: 'hello world' }]);
  const corrupted = Buffer.from(validZip);
  // Flip a byte in the CRC32 field of the central directory header.
  const cdSigOffset = corrupted.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  assert.ok(cdSigOffset >= 0);
  corrupted[cdSigOffset + 16] ^= 0xff;

  assert.throws(
    () => parseZipBuffer(corrupted),
    (err) => err && err.code === 'ZIP_CRC_MISMATCH'
  );
});
