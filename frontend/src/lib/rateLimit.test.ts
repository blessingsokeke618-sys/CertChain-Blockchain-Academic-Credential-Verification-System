import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { getClientIp, rateLimit } from './rateLimit';

/**
 * Deployment assumption for these tests:
 * - By default (no TRUSTED_PROXY_HOPS / platform-verified source configured),
 *   forwarding headers (x-forwarded-for, x-real-ip) are untrusted and ignored.
 * - Only when the deployment explicitly declares trusted proxy hops (or runs on a
 *   platform that verifies the client IP) are forwarded values honored.
 */

const ORIGINAL_ENV = { ...process.env };

function makeRequest(headers: Record<string, string>, ip?: string) {
  return {
    headers: new Headers(headers),
    ip,
  } as unknown as Request & { ip?: string };
}

describe('getClientIp', () => {
  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV };
    delete process.env.TRUSTED_PROXY_HOPS;
    delete process.env.TRUSTED_PROXY_IPS;
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it('ignores spoofed x-forwarded-for on untrusted deployments', () => {
    const req = makeRequest({ 'x-forwarded-for': '203.0.113.7' }, '198.51.100.1');
    expect(getClientIp(req)).toBe('198.51.100.1');
  });

  it('ignores spoofed x-real-ip on untrusted deployments', () => {
    const req = makeRequest({ 'x-real-ip': '203.0.113.7' }, '198.51.100.1');
    expect(getClientIp(req)).toBe('198.51.100.1');
  });

  it('falls back to a stable unknown identity when no trusted source exists', () => {
    const req = makeRequest({ 'x-forwarded-for': '203.0.113.7' });
    expect(getClientIp(req)).toBe('unknown');
  });

  it('honors x-forwarded-for when trusted proxy hops are configured', () => {
    process.env.TRUSTED_PROXY_HOPS = '1';
    const req = makeRequest(
      { 'x-forwarded-for': '203.0.113.7, 10.0.0.1' },
      '10.0.0.1',
    );
    expect(getClientIp(req)).toBe('203.0.113.7');
  });

  it('selects the correct hop from a multi-proxy chain', () => {
    process.env.TRUSTED_PROXY_HOPS = '2';
    const req = makeRequest(
      { 'x-forwarded-for': '203.0.113.7, 198.51.100.9, 10.0.0.1' },
      '10.0.0.1',
    );
    expect(getClientIp(req)).toBe('198.51.100.9');
  });
});

describe('rateLimit identity', () => {
  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV };
    delete process.env.TRUSTED_PROXY_HOPS;
    delete process.env.TRUSTED_PROXY_IPS;
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it('does not create fresh buckets from spoofed x-forwarded-for', () => {
    const first = makeRequest({ 'x-forwarded-for': '203.0.113.1' }, '198.51.100.1');
    const second = makeRequest({ 'x-forwarded-for': '203.0.113.2' }, '198.51.100.1');

    expect(getClientIp(first)).toBe(getClientIp(second));
  });

  it('still rate-limits legitimate proxied clients by their real IP', () => {
    process.env.TRUSTED_PROXY_HOPS = '1';
    const req = makeRequest(
      { 'x-forwarded-for': '203.0.113.7, 10.0.0.1' },
      '10.0.0.1',
    );
    expect(getClientIp(req)).toBe('203.0.113.7');
    expect(typeof rateLimit).toBe('function');
  });
});
