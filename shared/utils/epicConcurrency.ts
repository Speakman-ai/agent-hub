/**
 * How many tickets an autonomous epic or phase dispatches at once when nobody
 * has set it. New epics and phases are created with this value, and web and
 * mobile forms fall back to it when a row has no value.
 */
export const DEFAULT_TICKETS_AT_ONCE = 2;
