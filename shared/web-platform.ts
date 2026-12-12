/**
 * Shared browser platform modules. Seeding, bundling externals, and Vite
 * aliases consume this list so their module identities cannot drift.
 *
 * This list mirrors the shell's own module table: the shell seeds the snapshot
 * store statically, while ui-slots, ui-primitives, and ui-dockkit arrive as
 * `immediately` dynamic plugin rows that register their exports under the bare
 * package id, which is also the specifier plugins import. `react` and
 * `react-dom` come from the shared browser table. A specifier that is not in
 * this list would be inlined into a plugin bundle — a duplicate runtime
 * instance for anything with identity — so the table is copied verbatim.
 * @module @deepseek-ai/dsh-client-web/src/platform
 */

/** The module specifiers the shell shares into the frozen module table. */
export const PLATFORM_MODULES = [
  'react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
] as const

/** One platform module specifier (a seed-table key). */
export type PlatformModule = (typeof PLATFORM_MODULES)[number]
