import { createHmac, timingSafeEqual } from 'node:crypto';

export function signForwardPayload(
  rawBody: string,
  timestamp: string,
  secret: string,
): string {
  const base = `v0:${timestamp}:${rawBody}`;
  return `v0=${createHmac('sha256', secret).update(base).digest('hex')}`;
}

function verifyHmacV0Signature(
  rawBody: string,
  timestamp: string | undefined,
  signature: string | undefined,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
  if (!secret || !timestamp || !signature || !/^v0=[0-9a-f]{64}$/u.test(signature)) return false;
  if (!/^\d+$/u.test(timestamp)) return false;
  const timestampSeconds = Number(timestamp);
  if (!Number.isInteger(timestampSeconds) || Math.abs(nowSeconds - timestampSeconds) > 300) return false;
  const expected = signForwardPayload(rawBody, timestamp, secret);
  return timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
}

export function verifySlackSignature(
  rawBody: string,
  timestamp: string | undefined,
  signature: string | undefined,
  signingSecret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
  return verifyHmacV0Signature(rawBody, timestamp, signature, signingSecret, nowSeconds);
}

export function verifyForwardSignature(
  rawBody: string,
  timestamp: string | undefined,
  signature: string | undefined,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
  return verifyHmacV0Signature(rawBody, timestamp, signature, secret, nowSeconds);
}
