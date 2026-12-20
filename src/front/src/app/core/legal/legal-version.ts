/**
 * The version of the Privacy Notice and Terms of Use this build shows and asks users to accept.
 *
 * Must equal `Settings.TERMS_VERSION` on the server: registration and `POST /profile/terms` send
 * it back, and the server refuses a mismatch (`TERMS_VERSION_MISMATCH`). Bump both together.
 */
export const LEGAL_VERSION = '1.0';

/** When this version took effect, as shown on both pages and in settings. */
export const LEGAL_EFFECTIVE_DATE = '20 Dec 2026';

/** The youngest age a user confirms at registration. */
export const MINIMUM_AGE = 16;
