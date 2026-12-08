/**
 * Runtime invariants for `dsh-connect-opencode`.
 *
 * The plugin's observable relationships are already enforced where they are
 * created: the config validator rejects an empty base URL at load, and the
 * adapter's provider metadata is checked by the `llm` registry on
 * registration. There is no independent second observation to compare against
 * one of those facts, so this module exports no installer.
 *
 * @module dsh-connect-opencode/invariant
 */

export {}
