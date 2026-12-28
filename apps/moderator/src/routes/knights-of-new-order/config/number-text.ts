/** A typed whole number as the actions read it: trimmed, thousands separators dropped. Validation is the caller's. */
export const cleanInt = (text: string) => text.trim().replaceAll(',', '');
