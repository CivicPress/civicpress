/**
 * The control page a box serves itself (close and return without CivicPress):
 * what the box reports about it, the PIN that opens it, and its certificate.
 *
 * The PIN is made here and shown once. Only its scrypt hash leaves this file,
 * for the box; neither is stored or logged.
 */

import { randomBytes, randomInt, scrypt, X509Certificate } from 'node:crypto';
import { BlockList, isIP } from 'node:net';
import { connect } from 'node:tls';
import { isLimitedToBox } from './control-certificate.js';

/** `control` of a status report, checked. */
export interface ControlPageStatus {
  /** A PIN is set. */
  enabled: boolean;
  /** The page is open now. */
  running: boolean;
  port: number;
  /** IP addresses only, as the box reported them. */
  addresses: string[];
  /** SHA-256 of the page's certificate, lower-case hex. */
  fingerprint: string | null;
  /** Many wrong PINs were tried during the last hour. */
  wrong_pins: boolean;
  error: string | null;
}

const MAX_ADDRESSES = 4;
const MAX_ERROR = 200;
const CONNECT_TIMEOUT_MS = 3_000;

// Never the address of a box on the network, and never to be connected to.
const NOT_A_BOX = new BlockList();
NOT_A_BOX.addSubnet('0.0.0.0', 8, 'ipv4');
NOT_A_BOX.addSubnet('127.0.0.0', 8, 'ipv4');
NOT_A_BOX.addSubnet('169.254.0.0', 16, 'ipv4');
NOT_A_BOX.addSubnet('224.0.0.0', 3, 'ipv4');
NOT_A_BOX.addSubnet('::', 127, 'ipv6');
NOT_A_BOX.addSubnet('fe80::', 10, 'ipv6');
NOT_A_BOX.addSubnet('ff00::', 8, 'ipv6');

const isBoxAddress = (a: unknown): a is string => {
  const family = typeof a === 'string' ? isIP(a) : 0;
  return (
    family !== 0 &&
    !NOT_A_BOX.check(a as string, family === 6 ? 'ipv6' : 'ipv4')
  );
};

const isPort = (v: unknown): v is number =>
  Number.isInteger(v) && (v as number) > 0 && (v as number) <= 65535;

/** Read `control` of a status report; null when it says nothing usable. */
export function parseControlStatus(input: unknown): ControlPageStatus | null {
  if (!input || typeof input !== 'object') return null;
  const c = input as Record<string, unknown>;
  if (typeof c.enabled !== 'boolean') return null;
  const fingerprint =
    typeof c.fingerprint === 'string'
      ? c.fingerprint.replace(/:/g, '').toLowerCase()
      : '';
  return {
    enabled: c.enabled,
    running: c.running === true,
    port: isPort(c.port) ? c.port : 0,
    addresses: Array.isArray(c.addresses)
      ? c.addresses.filter(isBoxAddress).slice(0, MAX_ADDRESSES)
      : [],
    fingerprint: /^[0-9a-f]{64}$/.test(fingerprint) ? fingerprint : null,
    wrong_pins: c.wrong_pins === true,
    error:
      typeof c.error === 'string' && c.error
        ? c.error.slice(0, MAX_ERROR)
        : null,
  };
}

/** What the ack of `control.set_pin` says: is the page on now? */
export function controlAck(
  payload: unknown
): { enabled: boolean; port?: number } | null {
  const p = payload as Record<string, any> | null | undefined;
  const body = [p, p?.result, p?.data].find(
    (b) => typeof b?.enabled === 'boolean'
  );
  return body
    ? {
        enabled: body.enabled,
        ...(isPort(body.port) ? { port: body.port } : {}),
      }
    : null;
}

/** Eight random digits, and the hash the box checks them against. */
export async function newControlPin(): Promise<{
  pin: string;
  pinHash: string;
}> {
  const pin = String(randomInt(0, 100_000_000)).padStart(8, '0');
  const salt = randomBytes(16);
  const [n, r, p] = [16384, 8, 1];
  const hash = await new Promise<Buffer>((resolve, reject) => {
    scrypt(pin, salt, 32, { N: n, r, p }, (error, key) =>
      error ? reject(error) : resolve(key)
    );
  });
  return {
    pin,
    pinHash: `scrypt$${n}$${r}$${p}$${salt.toString('base64')}$${hash.toString('base64')}`,
  };
}

function peerCertificate(
  host: string,
  port: number
): Promise<X509Certificate | null> {
  return new Promise((resolve) => {
    // The certificate is the box's own, so no authority vouches for it. It is
    // only read here: nothing is sent, and the caller compares it with the
    // fingerprint the box reported over its authenticated connection.
    const socket = connect({ host, port, rejectUnauthorized: false });
    const done = (found: X509Certificate | null) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(found);
    };
    const timer = setTimeout(() => done(null), CONNECT_TIMEOUT_MS);
    socket.once('error', () => done(null));
    socket.once('close', () => done(null));
    socket.once('secureConnect', () => {
      const raw = socket.getPeerCertificate()?.raw;
      done(raw ? new X509Certificate(raw) : null);
    });
  });
}

/**
 * The page's certificate (PEM), fetched from the addresses the box reported
 * and given out only when it is the one the box named and can vouch for
 * nothing but the box.
 */
export async function fetchControlCertificate(
  status: Pick<ControlPageStatus, 'addresses' | 'port' | 'fingerprint'>
): Promise<
  { pem: string } | { error: 'unreachable' | 'mismatch' | 'not_limited' }
> {
  let error: 'unreachable' | 'mismatch' | 'not_limited' = 'unreachable';
  for (const address of status.addresses) {
    const cert = await peerCertificate(address, status.port);
    if (!cert) continue;
    const found = cert.fingerprint256.replace(/:/g, '').toLowerCase();
    if (found === status.fingerprint) {
      if (isLimitedToBox(cert, address)) return { pem: cert.toString() };
      error = 'not_limited';
    } else if (error === 'unreachable') {
      error = 'mismatch';
    }
  }
  return { error };
}
