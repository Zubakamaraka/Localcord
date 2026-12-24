// Собственный сертификат сервера для шифрования (TLS): создаётся один раз и хранится у хоста.
// Он самоподписанный: в локальной сети нет центра, который мог бы его заверить, поэтому клиенты
// запоминают отпечаток при первом входе и предупреждают, если он сменился (как SSH).
// Node умеет создавать ключи, но не сертификаты, — небольшой X.509 собирается здесь вручную (DER).
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function der(tag, ...parts) {
  const body = Buffer.concat(parts);
  if (body.length < 128) return Buffer.concat([Buffer.from([tag, body.length]), body]);
  const len = [];
  for (let n = body.length; n; n >>= 8) len.unshift(n & 255);
  return Buffer.concat([Buffer.from([tag, 0x80 | len.length, ...len]), body]);
}
const seq = (...p) => der(0x30, ...p);
const oid = hex => der(0x06, Buffer.from(hex, 'hex'));
const ECDSA_SHA256 = seq(oid('2a8648ce3d040302'));
const COMMON_NAME = oid('550403');
const SUBJECT_ALT_NAME = oid('551d11');

/** Создать пару { key, cert } в PEM */
function generate() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const serial = crypto.randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x40; // положительное число без лишнего нуля впереди
  const name = seq(der(0x31, seq(COMMON_NAME, der(0x0c, Buffer.from('LocalCord')))));
  // даты фиксированные: часы у друзей могут отставать, а доверие держится на отпечатке, не на сроке
  const validity = seq(der(0x17, Buffer.from('240101000000Z')), der(0x17, Buffer.from('491231235959Z')));
  const altName = seq(SUBJECT_ALT_NAME, der(0x04, seq(der(0x82, Buffer.from('localcord')))));
  const tbs = seq(
    der(0xa0, der(0x02, Buffer.from([2]))), // версия 3
    der(0x02, serial),
    ECDSA_SHA256, name, validity, name,
    publicKey.export({ type: 'spki', format: 'der' }),
    der(0xa3, seq(altName)),
  );
  const signature = crypto.sign('sha256', tbs, privateKey);
  const cert = seq(tbs, ECDSA_SHA256, der(0x03, Buffer.from([0]), signature));
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    cert: `-----BEGIN CERTIFICATE-----\n${cert.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`,
  };
}

/** Отпечаток сертификата в том же виде, в каком его сообщает Chromium: sha256/BASE64 */
function fingerprint(raw) {
  return 'sha256/' + crypto.createHash('sha256').update(raw).digest('base64');
}

/** Взять сертификат из папки или создать новый. Возвращает { key, cert, fingerprint } */
function loadOrCreate(dir) {
  const file = path.join(dir, 'tls.json');
  let pair = null;
  try {
    pair = JSON.parse(fs.readFileSync(file, 'utf8'));
    const x = new crypto.X509Certificate(pair.cert);
    if (!x.checkPrivateKey(crypto.createPrivateKey(pair.key))) pair = null;
  } catch { pair = null; }
  if (!pair) {
    pair = generate();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file + '.tmp', JSON.stringify(pair), { mode: 0o600 });
    fs.renameSync(file + '.tmp', file);
  }
  return { ...pair, fingerprint: fingerprint(new crypto.X509Certificate(pair.cert).raw) };
}

module.exports = { generate, loadOrCreate, fingerprint };
