import { useId } from 'react';
import { Button, RadioGroup, Text } from '../../designSystem';
import type { BriefLength } from '../../lib/briefLength';
import styles from './BriefLengthSection.module.css';
import { BRIEF_LENGTH_OPTIONS, isBriefLengthLocked } from './briefLengthSectionLogic';
import { type BriefLengthPreferenceState, useBriefLengthPreference } from './useBriefLengthPreference';

/** Settings → Weekly review → "Brief length": how long the account's generated briefs are. */
export function BriefLengthSection() {
    return <BriefLengthSectionView state={useBriefLengthPreference()} />;
}

/** The control for a given preference state — split out so every state has a story. */
export function BriefLengthSectionView({ state }: { state: BriefLengthPreferenceState }) {
    const headingId = useId();
    return (
        <div className={styles.root} data-testid="briefLengthSection">
            <Text variant="bodySm" weight="semibold" id={headingId}>
                Brief length
            </Text>
            <Text variant="caption" tone="secondary">
                Applies to this account on every device. Changing it rewrites the briefs of your open items, usually within half an hour. Pinned briefs stay as
                they are.
            </Text>
            {/* A failed re-read (after a reconnect, say) must not take a working control away. */}
            {state.briefLength === null ? (
                <LoadStatus state={state} />
            ) : (
                <BriefLengthChoice state={state} briefLength={state.briefLength} headingId={headingId} />
            )}
        </div>
    );
}

function LoadStatus({ state }: { state: BriefLengthPreferenceState }) {
    if (state.loadError) {
        return (
            <div className={styles.status}>
                <Text variant="bodySm" tone="error" data-testid="briefLengthStatus">
                    {state.loadError}
                </Text>
                <Button size="sm" onClick={state.retryLoad} disabled={!state.isOnline} data-testid="briefLengthRetryButton">
                    Retry
                </Button>
            </div>
        );
    }
    return (
        <Text variant="bodySm" tone="secondary" data-testid="briefLengthStatus">
            {state.isOnline ? 'Loading…' : 'Connect to the internet to see your brief length.'}
        </Text>
    );
}

interface BriefLengthChoiceProps {
    state: BriefLengthPreferenceState;
    briefLength: BriefLength;
    headingId: string;
}

function BriefLengthChoice({ state, briefLength, headingId }: BriefLengthChoiceProps) {
    return (
        <>
            <RadioGroup
                aria-labelledby={headingId}
                value={briefLength}
                onValueChange={state.choose}
                options={BRIEF_LENGTH_OPTIONS}
                disabled={isBriefLengthLocked(state)}
                data-testid="briefLengthRadio"
            />
            {!state.isOnline && (
                <Text variant="caption" tone="secondary" data-testid="briefLengthOfflineNote">
                    Changing the brief length needs a connection.
                </Text>
            )}
            {/* Always mounted: a live region inserted together with its text is not announced reliably. */}
            <div role="status">
                {state.isRewriting && !state.saveError && (
                    <Text variant="bodySm" tone="secondary" data-testid="briefLengthRewriteNotice">
                        Saved. Your open items' briefs are being rewritten and will update on their own.
                    </Text>
                )}
            </div>
            {state.saveError && (
                <Text variant="bodySm" tone="error" role="alert" data-testid="briefLengthError">
                    {state.saveError}
                </Text>
            )}
        </>
    );
}
