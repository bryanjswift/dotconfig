/**
 * The version of bash the probe corpus describes (SPEC.md S6.3), and so the
 * one the parser follows. The probe check needs the major and minor versions
 * to match; S6.12 needs only the major version to.
 */
export const FOLLOWED_BASH = {major: 5, minor: 3} as const;
