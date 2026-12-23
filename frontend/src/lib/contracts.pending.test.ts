import { describe, it, expect, vi, beforeEach } from 'vitest';

const { getTransactionMock } = vi.hoisted(() => ({
    getTransactionMock: vi.fn(),
}));

vi.mock('./stellar', () => ({
    activeNetwork: { networkPassphrase: 'Test SDF Network ; September 2015', networkName: 'testnet' },
    getContractAddress: vi.fn(() => 'C'.padEnd(56, 'A')),
    sorobanServer: {
        getTransaction: getTransactionMock,
        getAccount: vi.fn(),
        simulateTransaction: vi.fn(),
        prepareTransaction: vi.fn(),
        sendTransaction: vi.fn(),
    },
}));

import { isTransactionPendingError, getSubmittedTransactionStatus } from './contracts';

describe('transaction confirmation status handling', () => {
    beforeEach(() => {
        getTransactionMock.mockReset();
    });

    it('treats NOT_FOUND/pending as indeterminate (not failure)', async () => {
        getTransactionMock.mockResolvedValue({ status: 'NOT_FOUND' });
        const res = await getSubmittedTransactionStatus('abc123');
        expect(res).toEqual({ hash: 'abc123', status: 'pending' });
    });

    it('reports success when confirmed', async () => {
        getTransactionMock.mockResolvedValue({ status: 'SUCCESS', returnValue: undefined });
        const res = await getSubmittedTransactionStatus('abc123');
        expect(res).toEqual({ hash: 'abc123', status: 'success' });
    });

    it('reports failed when chain reports FAILED', async () => {
        getTransactionMock.mockResolvedValue({ status: 'FAILED' });
        const res = await getSubmittedTransactionStatus('abc123');
        expect(res).toEqual({ hash: 'abc123', status: 'failed' });
    });

    it('identifies pending errors by shape', () => {
        const err = Object.assign(new Error('pending'), { name: 'TransactionPendingError', transactionHash: 'h1' });
        expect(isTransactionPendingError(err)).toBe(true);
        expect(isTransactionPendingError(new Error('nope'))).toBe(false);
    });
});
