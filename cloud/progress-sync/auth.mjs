// HTTP Basic auth against scrypt hashes. Hash format: scrypt$<saltHex>$<hashHex>
import { scryptSync, randomBytes, timingSafeEqual } from 'node:crypto';

const KEY_LEN = 32;
const SCRYPT = { N: 16384, r: 8, p: 1 };

export function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, KEY_LEN, SCRYPT);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

// A fixed fake record so an unknown user costs the same as a wrong password.
const DUMMY = hashPassword(randomBytes(8).toString('hex'));

export function verifyPassword(password, stored) {
  const [scheme, saltHex, hashHex] = String(stored ?? DUMMY).split('$');
  if (scheme !== 'scrypt' || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = scryptSync(password, Buffer.from(saltHex, 'hex'), expected.length, SCRYPT);
  return timingSafeEqual(actual, expected);
}

/** users: { name: hash }. Returns the username on success, else null. */
export function authenticate(header, users) {
  if (!header?.startsWith('Basic ')) return null;
  const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
  const sep = decoded.indexOf(':');
  if (sep < 1) return null;
  const user = decoded.slice(0, sep);
  const password = decoded.slice(sep + 1);
  const stored = Object.hasOwn(users, user) ? users[user] : undefined;
  const ok = verifyPassword(password, stored);
  return ok && stored !== undefined ? user : null;
}
