'use client';

import { useState } from 'react';
import { AlertCircle, Check, Copy, ExternalLink } from 'lucide-react';
import { Button } from '@/components/ui/button';

type CopyState = 'idle' | 'copied' | 'failed';

/**
 * A long cryptographic identifier — hash, CID, contract or wallet address.
 *
 * These are the values most likely to blow out a 390px viewport, so the value
 * wraps (`break-all`) inside a `min-w-0` track and the controls never shrink.
 */
export function CopyableValue({
    label,
    value,
    href,
    hrefLabel = 'Open',
}: {
    label: string;
    value: string;
    /** Optional explorer / gateway link for this value. */
    href?: string;
    hrefLabel?: string;
}) {
    const [copyState, setCopyState] = useState<CopyState>('idle');

    const copy = async () => {
        try {
            await navigator.clipboard.writeText(value);
            setCopyState('copied');
            window.setTimeout(() => setCopyState('idle'), 2000);
        } catch {
            // Clipboard access can be blocked by browser permissions policy.
            setCopyState('failed');
            window.setTimeout(() => setCopyState('idle'), 3000);
        }
    };

    const ariaLabel =
        copyState === 'copied'
            ? `${label} copied`
            : copyState === 'failed'
              ? `Copy ${label} failed — select the text manually`
              : `Copy ${label}`;

    return (
        <div className="min-w-0">
            <dt className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                {label}
            </dt>
            <dd className="mt-1 flex items-start gap-2">
                <code className="min-w-0 flex-1 break-all font-mono text-xs leading-5 text-foreground">
                    {value}
                </code>
                <div className="flex shrink-0 items-center gap-1 print:hidden">
                    <Button
                        variant="ghost"
                        size="sm"
                        onClick={copy}
                        aria-label={ariaLabel}
                    >
                        {copyState === 'copied' ? (
                            <Check className="h-4 w-4 text-success" />
                        ) : copyState === 'failed' ? (
                            <AlertCircle className="h-4 w-4 text-destructive" />
                        ) : (
                            <Copy className="h-4 w-4" />
                        )}
                    </Button>
                    {href && (
                        <Button variant="ghost" size="sm" asChild>
                            <a
                                href={href}
                                target="_blank"
                                rel="noopener noreferrer"
                                aria-label={`${hrefLabel} ${label} in a new tab`}
                            >
                                <ExternalLink className="h-4 w-4" />
                            </a>
                        </Button>
                    )}
                </div>
            </dd>
            {copyState === 'failed' && (
                <p className="mt-1 text-xs text-destructive" role="alert">
                    Copy failed — select and copy the text manually.
                </p>
            )}
        </div>
    );
}
