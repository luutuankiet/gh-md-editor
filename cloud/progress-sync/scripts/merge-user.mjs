// Merges one user into the users JSON and prints the result.
//   EXISTING='{"a":"scrypt$.."}' PASSWORD='...' node scripts/merge-user.mjs <username>
import { hashPassword } from '../auth.mjs';

const username = process.argv[2];
const password = process.env.PASSWORD;
if (!username || !/^[A-Za-z0-9._-]{1,40}$/.test(username)) {
  console.error('usage: merge-user.mjs <username>   (letters, digits, . _ -; no colon)');
  process.exit(1);
}
if (!password || password.length < 16) {
  console.error('Set PASSWORD (at least 16 characters).');
  process.exit(1);
}
const users = JSON.parse(process.env.EXISTING || '{}');
users[username] = hashPassword(password);
console.log(JSON.stringify(users));
