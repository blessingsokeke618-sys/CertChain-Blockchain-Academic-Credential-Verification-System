import { describe, it, expect } from 'vitest';
import { getIPFSUrl, normalizeIpfsCidPath } from './ipfs';

describe('normalizeIpfsCidPath', () => {
    it('accepts a valid CIDv0', () => {
        const cid = 'QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG';
        expect(normalizeIpfsCidPath(cid)).toEqual({ cid, path: '' });
    });

    it('accepts ipfs:// prefix and safe path segments', () => {
        const cid = 'QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG';
        expect(normalizeIpfsCidPath(`ipfs://${cid}/metadata.json`)).toEqual({
            cid,
            path: '/metadata.json',
        });
    });

    it('rejects empty values', () => {
        expect(() => normalizeIpfsCidPath('')).toThrow(/empty/i);
        expect(() => normalizeIpfsCidPath('   ')).toThrow(/empty/i);
    });

    it('rejects malformed CID', () => {
        expect(() => normalizeIpfsCidPath('not-a-cid')).toThrow(/invalid/i);
    });

    it('rejects traversal segments', () => {
        const cid = 'QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG';
        expect(() => normalizeIpfsCidPath(`${cid}/../etc/passwd`)).toThrow(/traversal|unsafe/i);
        expect(() => normalizeIpfsCidPath(`${cid}/.`)).toThrow(/traversal|unsafe/i);
    });

    it('rejects query/fragment/spaces that can change request target', () => {
        const cid = 'QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG';
        expect(() => normalizeIpfsCidPath(`${cid}?foo=bar`)).toThrow(/unsafe/i);
        expect(() => normalizeIpfsCidPath(`${cid}#frag`)).toThrow(/unsafe/i);
        expect(() => normalizeIpfsCidPath(`${cid}/my file.json`)).toThrow(/unsafe/i);
    });

    it('rejects percent-encoded segments', () => {
        const cid = 'QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG';
        expect(() => normalizeIpfsCidPath(`${cid}/foo%2e%2e`)).toThrow(/percent-encoded|unsafe/i);
    });
});

describe('getIPFSUrl', () => {
    it('returns # for unsafe input (deterministic)', () => {
        expect(getIPFSUrl('https://evil.com/x')).toBe('#');
        expect(getIPFSUrl('../nope')).toBe('#');
    });

    it('builds a gateway URL for a valid CID/path', () => {
        const cid = 'QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG';
        const url = getIPFSUrl(`ipfs://${cid}/metadata.json`);
        expect(url).toContain(`/ipfs/${cid}/metadata.json`);
        expect(url).not.toContain('..');
    });
});
