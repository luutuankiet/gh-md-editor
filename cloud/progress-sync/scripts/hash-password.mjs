// Prints a scrypt hash for the password in the PASSWORD env var (kept out of argv/history).
//   PASSWORD='...' node scripts/hash-password.mjs
import { hashPassword } from '../auth.mjs';

const password = process.env.PASSWORD;
if (!password || password.length < 16) {
  console.error('Set PASSWORD (at least 16 characters).');
  process.exit(1);
}
console.log(hashPassword(password));
