import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { PublicCredentialCard } from '../src/components/student/PublicCredentialCard';

const credential = {
    tokenId: 'tok-123',
    studentName: 'Ada Lovelace',
    institutionName: 'Example University',
    degree: 'BSc Computer Science',
    credentialType: 'degree',
    issueDate: '2026-01-01',
    revoked: false,
    isPublic: true,
};

describe('Public credential page headings', () => {
    it('renders the credential degree as a secondary heading (no h1 inside the card)', () => {
        const html = renderToStaticMarkup(<PublicCredentialCard credential={credential} />);

        expect(html).not.toContain('<h1');
        expect(html).toContain('<h2');
        expect(html).toContain('BSc Computer Science');
    });

    it('exposes exactly one h1 when the page title is composed with the credential card', () => {
        // Mirrors the public credential page structure:
        // page-level title (h1) + credential card (h2 for degree).
        const html = renderToStaticMarkup(
            <div>
                <div>
                    <h1>Verified Academic Credential</h1>
                    <p>Public credential showcase backed by Stellar blockchain verification</p>
                </div>
                <PublicCredentialCard credential={credential} />
            </div>,
        );

        const h1Count = (html.match(/<h1[\s>]/g) ?? []).length;
        expect(h1Count).toBe(1);
        expect(html).toContain('>Verified Academic Credential<');
        expect(html).toContain('>BSc Computer Science<');
    });
});
