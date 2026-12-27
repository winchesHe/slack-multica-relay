import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  signForwardPayload,
  verifyForwardSignature,
  verifySlackSignature,
} from '../src/signature.js';

describe('verifySlackSignature', () => {
  it('verifies a fresh Slack signature', () => {
    const body = '{"type":"event_callback"}';
    const timestamp = '1700000000';
    const signature = `v0=${createHmac('sha256', 'secret').update(`v0:${timestamp}:${body}`).digest('hex')}`;
    expect(verifySlackSignature(body, timestamp, signature, 'secret', 1700000000)).toBe(true);
  });

  it('rejects stale signatures', () => {
    expect(verifySlackSignature('body', '1700000000', 'v0=' + '0'.repeat(64), 'secret', 1700000401)).toBe(false);
  });
});

describe('verifyForwardSignature', () => {
  it('verifies a valid forward signature within 300 seconds', () => {
    const body = '{"text":"小 win 帮我查一下"}';
    const timestamp = '1700000000';
    const signature = signForwardPayload(body, timestamp, 'forward-secret');
    expect(verifyForwardSignature(body, timestamp, signature, 'forward-secret', 1700000000)).toBe(true);
    expect(verifyForwardSignature(body, timestamp, signature, 'forward-secret', 1700000300)).toBe(true);
    expect(verifyForwardSignature(body, timestamp, signature, 'forward-secret', 1699999700)).toBe(true);
  });

  it('rejects wrong secret, tampered body, invalid timestamp, or expired timestamp', () => {
    const body = '{"text":"小 win"}';
    const timestamp = '1700000000';
    const signature = signForwardPayload(body, timestamp, 'forward-secret');
    expect(verifyForwardSignature(body, timestamp, signature, 'wrong-secret', 1700000000)).toBe(false);
    expect(verifyForwardSignature(body + ' ', timestamp, signature, 'forward-secret', 1700000000)).toBe(false);
    expect(verifyForwardSignature(body, timestamp, signature, 'forward-secret', 1700000301)).toBe(false);
    expect(verifyForwardSignature(body, timestamp, signature, 'forward-secret', 1699999699)).toBe(false);
    expect(verifyForwardSignature(body, '1700000000.5', signature, 'forward-secret', 1700000000)).toBe(false);
    expect(verifyForwardSignature(body, undefined, signature, 'forward-secret', 1700000000)).toBe(false);
    expect(verifyForwardSignature(body, timestamp, undefined, 'forward-secret', 1700000000)).toBe(false);
  });
});
