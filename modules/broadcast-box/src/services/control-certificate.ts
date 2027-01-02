/**
 * Is the certificate of a box's control page safe to install? The clerk's
 * device then trusts it as an authority, so it must be limited, by itself, to
 * the addresses of the box: whoever installs it must not end up trusting it
 * for any other site.
 */

import type { X509Certificate } from 'node:crypto';

/** What browsers accept at most for such a certificate. */
const MAX_VALID_DAYS = 825;
/** The firmware permits this name, which cannot exist, to shut out the rest. */
const NO_SITE = 'box.invalid';

const SUBJECT_ALT_NAME = '551d11'; // 2.5.29.17
const NAME_CONSTRAINTS = '551d1e'; // 2.5.29.30
const EXTENDED_KEY_USAGE = '551d25'; // 2.5.29.37
const SERVER_AUTH = '2b06010505070301'; // 1.3.6.1.5.5.7.3.1

interface Der {
  tag: number;
  value: Buffer;
}

/** The DER elements in `data`, one after the other. Throws when malformed. */
function elements(data: Buffer): Der[] {
  const out: Der[] = [];
  let at = 0;
  while (at < data.length) {
    const tag = data[at]!;
    let length = data[at + 1] ?? NaN;
    at += 2;
    if (length > 0x80 && length <= 0x84) {
      const bytes = length - 0x80;
      if (at + bytes > data.length) throw new Error('malformed DER');
      length = data.readUIntBE(at, bytes);
      at += bytes;
    } else if (!(length < 0x80)) {
      throw new Error('malformed DER');
    }
    if (at + length > data.length) throw new Error('malformed DER');
    out.push({ tag, value: data.subarray(at, at + length) });
    at += length;
  }
  return out;
}

const only = (data: Buffer, tag: number): Buffer => {
  const found = elements(data);
  if (found.length !== 1 || found[0]!.tag !== tag) {
    throw new Error('unexpected DER');
  }
  return found[0]!.value;
};

/** The extensions by object identifier (hex). Throws when one is repeated. */
function extensionsOf(
  raw: Buffer
): Map<string, { critical: boolean; value: Buffer }> {
  const tbs = elements(only(raw, 0x30))[0]!.value;
  const wrapper = elements(tbs).find((e) => e.tag === 0xa3);
  const out = new Map<string, { critical: boolean; value: Buffer }>();
  for (const { value } of wrapper ? elements(only(wrapper.value, 0x30)) : []) {
    const parts = elements(value);
    const id = parts[0]!.value.toString('hex');
    if (out.has(id)) throw new Error('repeated extension');
    out.set(id, {
      critical: parts.length === 3 && parts[1]!.value[0] === 0xff,
      value: parts.at(-1)!.value,
    });
  }
  return out;
}

const ipv4 = (b: Buffer): string => [...b].join('.');

/** The addresses of the certificate: nothing but IPv4 addresses, or throws. */
function ownAddresses(value: Buffer): string[] {
  return elements(only(value, 0x30)).map(({ tag, value: name }) => {
    if (tag !== 0x87 || name.length !== 4) throw new Error('not an address');
    return ipv4(name);
  });
}

/** What it may vouch for: single IPv4 addresses, and NO_SITE; or throws. */
function permittedAddresses(value: Buffer): string[] {
  const permitted = elements(only(value, 0x30)).find((e) => e.tag === 0xa0);
  const out: string[] = [];
  let shutsOutNames = false;
  for (const subtree of permitted ? elements(permitted.value) : []) {
    const base = elements(subtree.value)[0]!;
    if (base.tag === 0x82 && base.value.toString('latin1') === NO_SITE) {
      shutsOutNames = true;
    } else if (
      base.tag === 0x87 &&
      base.value.length === 8 &&
      base.value.readUInt32BE(4) === 0xffffffff
    ) {
      out.push(ipv4(base.value.subarray(0, 4)));
    } else {
      throw new Error('not limited to an address');
    }
  }
  // A kind of name without an entry would not be limited at all.
  if (!shutsOutNames || out.length === 0) throw new Error('not limited');
  return out;
}

/** For web servers and nothing else: no software, e-mail or persons? */
function onlyServers(value: Buffer): boolean {
  return only(only(value, 0x30), 0x06).toString('hex') === SERVER_AUTH;
}

/** Limited to its own addresses, `address` among them, as a web server? */
export function isLimitedToBox(
  cert: X509Certificate,
  address: string
): boolean {
  try {
    const days =
      (Date.parse(cert.validTo) - Date.parse(cert.validFrom)) / 86_400_000;
    if (!(days <= MAX_VALID_DAYS)) return false;
    if (!cert.checkIssued(cert) || !cert.verify(cert.publicKey)) return false;
    const extensions = extensionsOf(cert.raw);
    const constraints = extensions.get(NAME_CONSTRAINTS);
    const names = extensions.get(SUBJECT_ALT_NAME);
    const usage = extensions.get(EXTENDED_KEY_USAGE);
    if (!constraints?.critical || !names || !usage) return false;
    if (!onlyServers(usage.value)) return false;
    const own = ownAddresses(names.value);
    const permitted = permittedAddresses(constraints.value);
    return (
      own.includes(address) &&
      permitted.every((a) => own.includes(a)) &&
      own.every((a) => permitted.includes(a))
    );
  } catch {
    return false; // what cannot be read is not vouched for
  }
}
