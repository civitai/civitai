// DO NOT MERGE. Flips the demo stub's tamper control: `?on=1` corrupts the first entity of every
// answer after signing, so the live read must refuse it; `?on=0` restores it.
import type { NextApiRequest, NextApiResponse } from 'next';
import {
  isFpDemoStubEnabled,
  setFpDemoTamper,
} from '~/server/services/feature-pages/demo-stub-relay';

export default function handler(req: NextApiRequest, res: NextApiResponse) {
  if (!isFpDemoStubEnabled()) return res.status(404).end();
  const on = req.query.on === '1';
  setFpDemoTamper(on);
  res.status(200).send(`tamper ${on}\n`);
}
