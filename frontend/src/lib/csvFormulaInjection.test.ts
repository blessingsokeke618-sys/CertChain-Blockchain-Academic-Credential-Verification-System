import { describe, it, expect } from 'vitest';
import { toCsv } from './analyticsAggregation';
import { buildBatchIssuanceReportCsv } from './batchCredentialService';

describe('CSV formula injection neutralization', () => {
    it('neutralizes formula-leading values in analytics CSV export', () => {
        const csv = toCsv([
            {
                token_id: '=HYPERLINK("http://evil")',
                issued_at: '2026-01-01T00:00:00Z',
                revoked: false,
                metadata: {
                    credentialData: {
                        studentName: '+cmd|\' /C calc\'!A0',
                        credentialType: '-1+1',
                        degree: '@SUM(A1:A2)',
                        major: "Normal Major",
                        gpa: '3.9',
                        issueDate: '2026-01-01',
                    },
                },
            },
        ]);

        // Values must not start a formula when parsed by spreadsheet.
        expect(csv).toContain("\"'=HYPERLINK(");
        expect(csv).toContain("\"'+cmd|");
        expect(csv).toContain("\"'-1+1");
        expect(csv).toContain("\"'@SUM(A1:A2)");
        // Normal values remain unchanged (aside from quoting).
        expect(csv).toContain('"Normal Major"');
    });

    it('keeps CSV structure valid', () => {
        const csv = toCsv([
            {
                token_id: '123',
                issued_at: '2026-01-01T00:00:00Z',
                revoked: false,
                metadata: { credentialData: { studentName: 'Alice', credentialType: 'Degree', degree: 'BSc', major: 'CS', gpa: '3.8', issueDate: '2026-01-01' } },
            },
        ]);
        const lines = csv.split('\n');
        expect(lines[0]).toBe('token_id,student_name,credential_type,degree,major,gpa,issue_date,issued_at,status');
        expect(lines[1]).toContain('"Alice"');
        expect(lines[1]).toContain('"active"');
    });

    it('neutralizes formula-leading values in batch issuance report CSV', () => {
        const csv = buildBatchIssuanceReportCsv({
            total: 1,
            succeeded: 0,
            failed: 1,
            pending: 0,
            rows: [
                {
                    rowNumber: 2,
                    studentName: '=2+2',
                    studentWalletAddress: '+danger',
                    credentialType: '@evil',
                    degree: '-bad',
                    status: 'failed',
                    tokenId: null,
                    transactionHash: null,
                    errorMessage: '=HYPERLINK("http://evil")',
                },
            ],
            remainingRows: [],
        });

        expect(csv).toContain("\"'=2+2\"");
        expect(csv).toContain("\"'+danger\"");
        expect(csv).toContain("\"'@evil\"");
        expect(csv).toContain("\"'-bad\"");
        expect(csv).toContain("\"'=HYPERLINK(");
    });
});
