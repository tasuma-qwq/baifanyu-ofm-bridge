// Account models keep their fixed IDs and never inject anonymous-pool decoy tools.
export const baseModelId = value => String(value ?? '');
export const FINGERPRINT_TOOLS = [];
