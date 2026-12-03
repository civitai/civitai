import { birthday2026 } from '~/server/events/birthday2026.event';
import { holiday2024 } from '~/server/events/holiday2024.event';
import { treefarm2026 } from '~/server/events/treefarm2026.event';

// Apart from the event engine (events/index), which reaches back to the modules that load this
// list (docs/dev/import-cycles.md).
export const events = [holiday2024, birthday2026, treefarm2026];
