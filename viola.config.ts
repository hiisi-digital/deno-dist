/**
 * What this package has to be true of before anything may be committed.
 *
 * Deliberately harsher than the code currently is. A lint set tuned to what
 * already passes measures nothing, and the point of putting it here is that it
 * refuses work rather than describes it.
 *
 * @module
 */

import defaultLints from "@hiisi/viola-default-lints";
import typescript from "@hiisi/viola-grammar-ts";
import { report, viola, when } from "@hiisi/viola";

/**
 * The plugin interface's own method names.
 *
 * Two lints ask about these for different reasons, so the list is named once
 * rather than written twice: `duplicate-logic` sees four-line delegates that
 * necessarily resemble each other, and `similar-functions` sees one name
 * appearing in every plugin, which is the interface rather than a collision.
 */
const PLUGIN_PHASE_METHODS = [
  "preprocess",
  "transform",
  "postprocess",
  "setup",
  "release",
  "debug",
];

export default viola()
  .use(defaultLints)
  // the grammar is what turns a file into something a lint can ask questions
  // of. the alias defaults to the grammar's own id, so naming it "typescript"
  // said the same thing twice.
  .add(typescript)
  // anything a linter has any confidence in at all is a failure. a warning
  // is a finding nobody acts on, and a gate that warns is not a gate. the
  // floor was 50 and everything under it passed silently.
  .rule(report.error, when.confidence.atLeast(1))
  // tests are held to the same bar as source. a fixture that drifts is how a
  // suite stops measuring the thing it names.
  .rule(report.error, when.in("tests/**/*.ts"))
  // fixtures that are supposed to be wrong are the one exception, since being
  // wrong is their entire job.
  .rule(report.off, when.in("tests/compile_fail/**"))
  .rule(report.off, when.in("**/fixtures/**"))
  // a literal spelled out across several test cases is several tests each
  // asserting its own expected value. counting those toward a duplication
  // threshold asks for a shared constant, and a test comparing a constant to
  // itself has stopped testing anything. they still show in the locations
  // list, they just do not push a string over the threshold on their own.
  .set("duplicate-strings.countIn", [
    "**",
    "!**/*_test.ts",
    "!**/*.test.ts",
    "!**/tests/**",
    "!**/fixtures/**",
  ])
  // `deno.json` publishes four entry points, and viola guesses them from
  // filenames knowing only `mod` and `index`. The plugin modules are entry
  // points too: `plugins/mod.ts` reaches each one by dynamic import, which no
  // static walk can follow. Reading `exports` instead of guessing is filed
  // upstream; until then this says what the manifest already says.
  .set("orphaned-code.entryPointPatterns", [
    /^cli$/,
    /^src\/cli$/,
    /^src\/types$/,
    /\/plugins\/[a-z_]+$/,
  ])
  // `scripts/` is build tooling that never ships. `publish.include` does not
  // name it, so holding it to the shipping bar measures something nobody
  // installs.
  .rule(report.off, when.in("scripts/**"))
  // Almost none of this is our vocabulary. `version`, `keywords`, `repository`,
  // `imports` and `dist` are manifest keys npm and deno define; `MPL-2.0` is an
  // SPDX id; `0.1.0` and `0.0.0` are the version literals a generated manifest
  // starts from; ` --provenance` is an npm flag. `file`, `directory` and
  // `literal` are the two-or-three cases a helper switches on, written where a
  // reader can see which case they are reading.
  .set("duplicate-strings.ignoreStrings", [
    "version",
    "keywords",
    "repository",
    "imports",
    "dist",
    "build",
    "check",
    "help",
    "file",
    "directory",
    "literal",
    "MPL-2.0",
    "0.1.0",
    "0.0.0",
    " --provenance",
    "(.+?)",
    "metadata.dist.scope",
  ])
  // The phase handlers are four-line delegates: succeed when nothing is
  // configured, otherwise run the script for that phase. Their similarity is
  // the plugin interface's shape rather than duplication, and building the
  // object dynamically to remove it would lose the explicit surface a plugin
  // author reads. The same goes for the wrappers around `runScriptExport`,
  // which are thin precisely because the work moved into one place.
  .set("duplicate-logic.ignoreFunctions", [
    ...PLUGIN_PHASE_METHODS,
    "runCustomScript",
    "runCustomSetupScript",
    "runCustomReleaseScript",
    "runBuild",
    "runRelease",
    "toStringArray",
    "parsePlugins",
  ])
  // Reviewed, and each pair is genuinely two things. `DistributionConfigSchema`
  // is the raw shape generated from the json schema and `DistributionConfig` is
  // what parsing produces from it, which is the whole point of having both.
  // `InlinePluginConfig` and `RegistryConfig` carry the same three fields and
  // mean different things: merging them would let a plugin id pass where a
  // registry id is wanted, which is the mistake the separate names prevent.
  // `ValidationResult` is one check's answer; `ConfigValidationResult` is a
  // whole config's. `ResolvedPlugin` is the plugin; `ResolvedPluginInfo` is
  // what the registry knows about it.
  .set("similar-types.ignoreTypes", [
    "DistributionConfig",
    "DistributionConfigSchema",
    "InlinePluginConfig",
    "RegistryConfig",
    "ValidationResult",
    "ConfigValidationResult",
    "ResolvedPlugin",
    "ResolvedPluginInfo",
  ])
  // `processFile` is the name each plugin gives its own per-file step, and each
  // takes what that plugin needs. They are never called across plugins.
  .set("similar-functions.ignoreFunctions", [
    ...PLUGIN_PHASE_METHODS,
    "processFile",
  ]);
