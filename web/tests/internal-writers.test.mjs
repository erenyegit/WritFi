// node --test web/tests  (Node 22.6+ strips the TypeScript types itself)
//
// INTERNAL_WRITERS: our own test wallets (scripts/testbots) are quoted exactly
// like the beta cohort, with its status, and are never cohort members.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { beforeEach, test } from "node:test";

// access.ts imports its neighbours without an extension, as Next resolves them;
// resolve those to the .ts file here too.
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      if (/^\.{1,2}\//.test(specifier) && !/\.[cm]?[jt]s$/.test(specifier)) return nextResolve(`${specifier}.ts`, context);
      throw err;
    }
  },
});

const { AccessRefused, betaState, cohortWriters, deskOpenFor, internalWriters, isCohortWriter, resolveTier } =
  await import("../lib/desk/access.ts");

const OURS = "0x" + "a1".repeat(20);
const OURS_TOO = "0x" + "d4".repeat(20);
const MEMBER = "0x" + "b2".repeat(20);
const STRANGER = "0x" + "c3".repeat(20);
const KEYS = ["COMING_SOON", "BETA_WRITERS", "BETA_STATUS", "INTERNAL_WRITERS", "TEST_WRITERS"];

const env = (vars) => Object.assign(process.env, vars);
beforeEach(() => {
  for (const k of KEYS) delete process.env[k];
});

/** The refusal's code, or what came back instead. */
const refusal = (fn) => {
  try {
    return `quoted as ${fn()}`;
  } catch (err) {
    return err instanceof AccessRefused ? err.code : String(err);
  }
};

test("an internal wallet asking for itself is quoted like the cohort, while the beta is open", () => {
  // Any case and spacing, as a dashboard field keeps it.
  env({ COMING_SOON: "true", BETA_WRITERS: MEMBER, BETA_STATUS: "open", INTERNAL_WRITERS: ` ${OURS.toUpperCase().replace("0X", "0x")} ,${OURS_TOO}` });
  assert.equal(internalWriters().size, 2);
  assert.equal(resolveTier(OURS, OURS), "cohort");
  assert.equal(resolveTier(OURS_TOO, OURS_TOO), "cohort");
  assert.equal(betaState(OURS), "eligible");
  assert.equal(deskOpenFor(OURS), true);
});

test("it closes with the cohort, and still needs its own session", () => {
  env({ COMING_SOON: "true", BETA_WRITERS: MEMBER, BETA_STATUS: "closed", INTERNAL_WRITERS: OURS });
  assert.equal(refusal(() => resolveTier(OURS, OURS)), "closed");
  assert.equal(betaState(OURS), "closed");
  env({ BETA_STATUS: "open" });
  assert.equal(refusal(() => resolveTier(null, OURS)), "signin");
  assert.equal(refusal(() => resolveTier(STRANGER, OURS)), "wrong_wallet");
});

test("it is not a cohort member, and the cohort and everyone else are as before", () => {
  env({ COMING_SOON: "true", BETA_WRITERS: MEMBER, BETA_STATUS: "open", INTERNAL_WRITERS: OURS });
  assert.equal(isCohortWriter(OURS), false);
  assert.equal(cohortWriters().size, 1);
  assert.equal(resolveTier(MEMBER, MEMBER), "cohort");
  assert.equal(refusal(() => resolveTier(STRANGER, STRANGER)), "not_selected");
  assert.equal(deskOpenFor(STRANGER), false);
});

test("it keeps the cohort's terms before the cohort is picked, and after the site opens", () => {
  env({ COMING_SOON: "true", BETA_STATUS: "open", INTERNAL_WRITERS: OURS });
  assert.equal(resolveTier(OURS, OURS), "cohort");
  assert.equal(refusal(() => resolveTier(MEMBER, MEMBER)), "not_started");
  delete process.env.COMING_SOON;
  assert.equal(resolveTier(OURS, OURS), "cohort");
  assert.equal(resolveTier(STRANGER, STRANGER), "public");
});
