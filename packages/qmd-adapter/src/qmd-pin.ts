/**
 * The one `@tobilu/qmd` version this package is written against. It must equal
 * the exact pins in the root package.json and packages/qmd-runtime/package.json
 * (a test asserts both). The scrub's index layout, the owned-runtime check and
 * the strict recovery profile all follow it, so a qmd bump changes this line and
 * then has to re-verify each of those against the new release.
 */
export const PINNED_QMD_VERSION = '2.9.0';
