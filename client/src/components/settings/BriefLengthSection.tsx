import { useId } from 'react';
import { Button, RadioGroup, Text } from '../../designSystem';
import type { BriefLength } from '../../lib/briefLength';
import styles from './BriefLengthSection.module.css';
import { BRIEF_LENGTH_OPTIONS, isBriefLengthLocked } from './briefLengthSectionLogic';
import { type BriefLengthPreferenceState, useBriefLengthPreference } from './useBriefLengthPreference';

/** Settings → Briefs → "Default brief length": the length briefs show at unless a page's own switch says otherwise. */
export function BriefLengthSection() {
    return <BriefLengthSectionView state={useBriefLengthPreference()} />;
}

/** The control for a given preference state — split out so every state has a story. */
export function BriefLengthSectionView({ state }: { state: BriefLengthPreferenceState }) {
    const headingId = useId();
    return (
        <div className={styles.root} data-testid="briefLengthSection">
            <Text variant="bodySm" weight="semibold" id={headingId}>
                Default brief length
            </Text>
            <Text variant="caption" tone="secondary">
                Applies to this account on every device. Every brief is written at all three lengths, so changing this takes effect at once; the switch on a
                page that shows briefs flips them for that page only. Briefs you wrote yourself read the same at every length.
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
            {state.isOnline ? 'Loading…' : 'Connect to the internet to see your default brief length.'}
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
                    Changing the default brief length needs a connection.
                </Text>
            )}
            {/* Always mounted: a live region inserted together with its text is not announced reliably. */}
            <div role="status">
                {state.isSaved && !state.saveError && (
                    <Text variant="bodySm" tone="secondary" data-testid="briefLengthSavedNotice">
                        Saved.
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
