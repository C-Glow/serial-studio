import assert from 'node:assert/strict';
import {
  hexToBytes,
  bytesToHex,
  bytesToText,
  textToBytes,
  crc16Modbus,
  sum8,
  xor8,
  appendChecksum,
  formatBytes,
  formatDuration,
  concatBytes,
} from '../js/format.js';

let passed = 0;
function check(label, fn) {
  fn();
  passed += 1;
  console.log(`  ok  ${label}`);
}

console.log('format.js');

check('HEX 解析:空格分隔', () => {
  assert.equal(bytesToHex(hexToBytes('48 65 6c 6C 6F')), '48 65 6C 6C 6F');
});

check('HEX 解析:无分隔', () => {
  assert.equal(bytesToHex(hexToBytes('48656C6C6F')), '48 65 6C 6C 6F');
});

check('HEX 解析:0x 前缀与逗号', () => {
  assert.equal(bytesToHex(hexToBytes('0x48,0x65,0x6C')), '48 65 6C');
});

check('HEX 解析:空输入', () => {
  assert.equal(hexToBytes('   ').length, 0);
});

check('HEX 解析:非法字符报错', () => {
  assert.throws(() => hexToBytes('4G'), /非法字符/);
});

check('HEX 解析:奇数字节报错', () => {
  assert.throws(() => hexToBytes('486'), /奇数/);
});

check('HEX 输出限制长度', () => {
  assert.equal(bytesToHex(hexToBytes('00 01 02 03'), { limit: 2 }), '00 01 … (+2)');
});

check('ASCII 编码往返', () => {
  assert.equal(bytesToText(textToBytes('Temp: 24.6°C')), 'Temp: 24.6°C');
});

check('CRLF 归一化为单换行', () => {
  assert.equal(bytesToText(hexToBytes('41 0D 0A 42')), 'A\nB');
});

check('控制字符降级为可见符号', () => {
  assert.equal(bytesToText(hexToBytes('00 01 7F')), '···');
});

check('非法 UTF-8 退化为逐字节显示', () => {
  assert.equal(bytesToText(hexToBytes('FF 41')), '·A');
});

check('CRC16/Modbus 标准校验值', () => {
  assert.equal(crc16Modbus(textToBytes('123456789')), 0x4b37);
});

check('CRC16 追加顺序为小端', () => {
  const body = hexToBytes('01 03 00 00 00 01');
  const crc = crc16Modbus(body);
  const framed = appendChecksum(body, 'crc16');
  assert.equal(framed.length, 8);
  assert.equal(framed[6], crc & 0xff);
  assert.equal(framed[7], (crc >>> 8) & 0xff);
});

check('SUM8 / XOR8', () => {
  const data = hexToBytes('01 02 03');
  assert.equal(sum8(data), 6);
  assert.equal(xor8(data), 0);
  assert.equal(appendChecksum(data, 'sum8')[3], 6);
});

check('校验和 none 不改变数据', () => {
  const data = hexToBytes('AA BB');
  assert.equal(appendChecksum(data, 'none'), data);
});

check('concatBytes 保序拼接', () => {
  const out = concatBytes([hexToBytes('01 02'), hexToBytes('03')]);
  assert.equal(bytesToHex(out), '01 02 03');
});

check('formatBytes 分级', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(999), '999 B');
  assert.equal(formatBytes(1536), '1.50 KB');
  assert.equal(formatBytes(5 * 1024 * 1024), '5.00 MB');
});

check('formatDuration', () => {
  assert.equal(formatDuration(0), '00:00');
  assert.equal(formatDuration(65_000), '01:05');
  assert.equal(formatDuration(3_725_000), '01:02:05');
});

console.log(`\n${passed} 项检查全部通过。`);
