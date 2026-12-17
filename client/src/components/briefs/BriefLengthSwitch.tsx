import { useBriefDisplayLength } from '../../contexts/BriefLengthProvider';
import { ToggleGroup, type ToggleOption } from '../../designSystem';
import type { BriefLength } from '../../lib/briefLength';

/** Compact labels: the switch sits in toolbars and beside the Brief label, where the Settings descriptions would not fit. */
export const BRIEF_LENGTH_SWITCH_OPTIONS: readonly ToggleOption<BriefLength>[] = [
    { value: 'short', label: 'Short', 'data-testid': 'briefLengthSwitch-short' },
    { value: 'standard', label: 'Standard', 'data-testid': 'briefLengthSwitch-standard' },
    { value: 'detailed', label: 'Detailed', 'data-testid': 'briefLengthSwitch-detailed' },
];

interface BriefLengthSwitchViewProps {
    value: BriefLength;
    onValueChange: (length: BriefLength) => void;
    className?: string | undefined;
}

/** The segmented control itself, for a given value — split out so every state has a story. */
export function BriefLengthSwitchView({ value, onValueChange, className }: BriefLengthSwitchViewProps) {
    return (
        <ToggleGroup
            aria-label="Brief length on this page"
            value={value}
            onValueChange={onValueChange}
            options={BRIEF_LENGTH_SWITCH_OPTIONS}
            className={className}
            data-testid="briefLengthSwitch"
        />
    );
}

/** Flips every brief on the current page; the Settings default comes back on the next page. */
export function BriefLengthSwitch({ className }: { className?: string | undefined }) {
    const { length, setPageLength } = useBriefDisplayLength();
    return <BriefLengthSwitchView value={length} onValueChange={setPageLength} className={className} />;
}
