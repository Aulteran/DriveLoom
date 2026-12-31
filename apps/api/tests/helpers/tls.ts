// A throwaway self-signed certificate made at run time, so the real outbound
// fetch can be tested over TLS on this machine with no key kept in the repository.
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';

const der = (tag: number, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts);
  const len = body.length < 128 ? [body.length] : body.length < 256 ? [0x81, body.length] : [0x82, body.length >> 8, body.length & 255];
  return Buffer.concat([Buffer.from([tag, ...len]), body]);
};
const seq = (...p: Buffer[]) => der(0x30, ...p);
const oid = (...bytes: number[]) => der(0x06, Buffer.from(bytes));
const utc = (d: Date) => der(0x17, Buffer.from(`${d.toISOString().replace(/[-:T]/g, '').slice(2, 14)}Z`, 'latin1'));
const extension = (id: Buffer, value: Buffer) => seq(id, der(0x04, value));

export function selfSigned(dnsNames: string[], ipv4: string[]): { key: string; cert: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const algorithm = seq(oid(0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02)); // ecdsa-with-SHA256
  const name = seq(der(0x31, seq(oid(0x55, 0x04, 0x03), der(0x0c, Buffer.from('driveloom test')))));
  const now = Date.now();
  const names = [...dnsNames.map((n) => der(0x82, Buffer.from(n))), ...ipv4.map((a) => der(0x87, Buffer.from(a.split('.').map(Number))))];
  const tbs = seq(
    der(0xa0, der(0x02, Buffer.from([2]))), // version 3
    der(0x02, Buffer.from([1, ...randomBytes(8)])),
    algorithm, name,
    seq(utc(new Date(now - 86_400_000)), utc(new Date(now + 86_400_000))),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
    der(0xa3, seq(
      extension(oid(0x55, 0x1d, 0x13), seq(der(0x01, Buffer.from([0xff])))), // basicConstraints CA
      extension(oid(0x55, 0x1d, 0x11), seq(...names)),
    )),
  );
  const certificate = seq(tbs, algorithm, der(0x03, Buffer.from([0]), sign('sha256', tbs, privateKey)));
  const cert = `-----BEGIN CERTIFICATE-----\n${certificate.toString('base64').replace(/.{64}/g, '$&\n').replace(/\n?$/, '\n')}-----END CERTIFICATE-----\n`;
  return { key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), cert };
}
