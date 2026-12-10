import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * WHICH credential the XGuard docs tell an operator to ask for.
 *
 * 🔴 This page is the human distribution channel for a service token, so what it names is what
 * people end up holding: `XGUARD_INBOUND_TOKEN`, the one credential `CREDENTIAL_SCOPE` accepts on
 * these endpoints and on no others.
 * 🔴 DELIBERATELY NOT `expect(page).not.toMatch(/WEBHOOK_TOKEN/)`. The page names the shared token
 * on purpose, to say that it is refused — a blanket ban on the word would fail on
 * the explanation and push a future editor to delete the very sentence that prevents the mistake.
 * (That exact trap cost two rounds elsewhere in this app: a guard forbidding a string failed on the
 * comment explaining the string.) Assert the INSTRUCTION and the COPY-PASTEABLE EXAMPLE — the two
 * things an operator actually acts on.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const page = readFileSync(join(HERE, '../+page.svelte'), 'utf8');
const readme = readFileSync(join(HERE, '../../../../../xguard-lab/README.md'), 'utf8');

describe('the XGuard docs hand out the XGuard token', () => {
  it('the "ask for" instruction names XGUARD_INBOUND_TOKEN', () => {
    const ask = /Ask a moderator admin for\s*<code[^>]*>([A-Z_]+)<\/code>/.exec(page);
    expect(ask, 'the getting-access step must still name a specific variable').toBeTruthy();
    expect(ask![1]).toBe('XGUARD_INBOUND_TOKEN');
  });

  it('the curl example an operator copies uses the same token', () => {
    // The instruction and the example are edited independently; one updated without the other
    // leaves the page telling you to ask for one credential and paste another.
    const curl = /curl -H "Authorization: Bearer \$([A-Z_]+)"/.exec(page);
    expect(curl, 'the page must still carry a copy-pasteable example').toBeTruthy();
    expect(curl![1]).toBe('XGUARD_INBOUND_TOKEN');
  });

  it('the lab README points the same way, and says why', () => {
    // Two surfaces, one instruction: an operator reaches either. The "why" is what stops the next
    // editor "simplifying" back to a shared token.
    expect(readme).toMatch(/Hand out `XGUARD_INBOUND_TOKEN`; these endpoints accept no other/);
    expect(readme, 'the reason must survive, not just the name').toMatch(/inbound-only/);
    expect(readme).toMatch(/`WEBHOOK_TOKEN` is not accepted here/);
  });

  it('the page says the shared token is not accepted', () => {
    // Asserted positively rather than as a ban on the word: an operator whose caller is refused
    // needs to find the reason here.
    expect(page).toMatch(/WEBHOOK_TOKEN<\/code> is not accepted by this app/);
  });
});
