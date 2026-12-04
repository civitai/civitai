/** The tag sources that are the image tagger's own output, as `TagSource` values. */
export const IMAGE_TAGGER_SOURCES = ['WD14', 'Rekognition'] as const;

/** A tag name in the spelling the scan stores and compares: lowercase, spaces for underscores. */
export const normalizeScanTagName = (name: string) => name.toLowerCase().replace(/_/g, ' ');
