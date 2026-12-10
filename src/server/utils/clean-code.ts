import { randomInt } from 'crypto';
import { isUsernamePermitted } from '~/server/services/user.service';

/** No 0/O or 1/I/L: 32 letters, so each character is 5 bits. */
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const randomCode = (length: number) =>
  Array.from({ length }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');

/**
 * A random code that doesn't trip the username blocklist (substring match against the static list
 * and the moderators' dynamic one). Five tries, then a raw code rather than failing the caller: with
 * a small blocklist the budget is effectively never spent.
 */
export async function generateCleanCode(length: number) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const candidate = randomCode(length);
    if (await isUsernamePermitted(candidate)) return candidate;
  }
  return randomCode(length);
}
