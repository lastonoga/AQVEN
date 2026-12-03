/**
 * Mock layer public surface — ONLY for `mocks/gallery.tsx` and mock unit tests.
 * Production screens and components import hooks from `@/lib/api` and
 * contract types from `@aqven/shared` so mock fixtures are never statically
 * bundled into live builds.
 */
export * from "./fixtures";
export * from "./data-access";
