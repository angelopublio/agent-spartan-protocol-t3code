// In-memory account profiles registry parsing and duplicate-key rejection.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parseAccountProfiles } from "../../src/account-profiles.mjs";

const CUSTOM_SINGLE = {
  default: "cobalt",
  profiles: {
    cobalt: { Codex: "opaque-codex-11", "Claude Code": "opaque-claude-22" },
  },
};

const CUSTOM_MULTI = {
  default: "amber",
  profiles: {
    cobalt: { Codex: "opaque-codex-11", "Claude Code": "opaque-claude-22", Antigravity: "unused-1" },
    amber: { Codex: "opaque-codex-33", "Claude Code": "opaque-claude-44" },
    constructor: { Codex: "opaque-codex-55", "Claude Code": "opaque-claude-66" },
  },
};

describe("account profiles registry parsing and duplicate-key rejection", () => {
  it("accepts valid single, multiple and constructor profile aliases without personal or work", () => {
    const single = parseAccountProfiles(JSON.stringify(CUSTOM_SINGLE));
    assert.equal(single.ok, true);
    assert.equal(single.registry.defaultProfile, "cobalt");
    assert.equal(single.registry.defaultExplicit, true);
    assert.equal(single.registry.profiles.cobalt.Codex, "opaque-codex-11");

    const multi = parseAccountProfiles(JSON.stringify(CUSTOM_MULTI));
    assert.equal(multi.ok, true);
    assert.equal(Object.hasOwn(multi.registry.profiles, "constructor"), true);
    assert.equal(multi.registry.profiles.constructor["Claude Code"], "opaque-claude-66");
  });

  it("applies implicit personal only when default key is omitted", () => {
    const res = parseAccountProfiles(JSON.stringify({ profiles: { personal: { Codex: "c1", "Claude Code": "cl1" } } }));
    assert.equal(res.ok, true);
    assert.equal(res.registry.defaultProfile, "personal");
    assert.equal(res.registry.defaultExplicit, false);
  });

  it("rejects duplicate keys at root, alias and host levels including JSON escapes and identical values", () => {
    const cases = [
      '{"default":"cobalt","default":"amber","profiles":{"cobalt":{"Codex":"c1","Claude Code":"cl1"}}}',
      '{"default":"cobalt","\\u0064efault":"cobalt","profiles":{"cobalt":{"Codex":"c1","Claude Code":"cl1"}}}',
      '{"profiles":{"cobalt":{"Codex":"c1","Claude Code":"cl1"}},"pr\\u006ffiles":{"amber":{"Codex":"c2","Claude Code":"cl2"}}}',
      '{"profiles":{"cobalt":{"Codex":"c1","Claude Code":"cl1"},"cobalt":{"Codex":"c2","Claude Code":"cl2"}}}',
      '{"profiles":{"cobalt":{"Codex":"c1","Claude Code":"cl1"},"c\\u006fbalt":{"Codex":"c1","Claude Code":"cl1"}}}',
      '{"profiles":{"cobalt":{"Codex":"c1","Codex":"c2","Claude Code":"cl1"}}}',
      '{"profiles":{"cobalt":{"Codex":"c1","C\\u006fdex":"c1","Claude Code":"cl1"}}}',
      // Duplicate inside an unused profile is still rejected.
      '{"default":"cobalt","profiles":{"cobalt":{"Codex":"c1","Claude Code":"cl1"},"other":{"Codex":"secret-dup","Codex":"secret-dup"}}}',
    ];
    for (const raw of cases) {
      const res = parseAccountProfiles(raw);
      assert.equal(res.ok, false, raw);
      assert.match(res.reason, /duplicate keys/);
      assert.doesNotMatch(res.reason, /secret-dup/);
    }
    // Same host names under separate aliases remain valid, including strings containing braces/colons.
    const valid = parseAccountProfiles(
      '{"profiles":{"a":{"Codex":"c1","Claude Code":"cl1","Note":"{\\"k\\":\\"v\\",\\"k\\":\\"v\\"}"},"b":{"Codex":"c2","Claude Code":"cl2"}}}',
    );
    assert.equal(valid.ok, true, valid.reason);
  });

  it("rejects unknown top-level keys even when personal is registered", () => {
    const base = { personal: { Codex: "c1", "Claude Code": "cl1" } };
    for (const bad of [
      JSON.stringify({ defaults: "cobalt", profiles: base }),
      JSON.stringify({ defaultProfile: "cobalt", profiles: base }),
      `{"__proto__":"secret-proto","profiles":${JSON.stringify(base)}}`,
      JSON.stringify({ default: "personal", extra: "secret-val", profiles: base }),
    ]) {
      const res = parseAccountProfiles(bad);
      assert.equal(res.ok, false, bad);
      assert.match(res.reason, /unsupported top-level key/);
      assert.doesNotMatch(res.reason, /secret-proto|secret-val/);
    }
  });

  it("rejects malformed JSON without quoting parser excerpts or registry contents", () => {
    const res = parseAccountProfiles('{"profiles":{"cobalt":{"Codex":"secret-token-xyz"');
    assert.equal(res.ok, false);
    assert.match(res.reason, /not valid JSON/);
    assert.doesNotMatch(res.reason, /secret-token-xyz|cobalt|Codex/);
  });

  it("rejects invalid structures, blank names and blank IDs", () => {
    const cases = [
      "[]",
      '"text"',
      "null",
      "{}",
      JSON.stringify({ default: "", profiles: {} }),
      JSON.stringify({ default: "  ", profiles: {} }),
      JSON.stringify({ default: " cobalt", profiles: {} }),
      JSON.stringify({ default: 123, profiles: {} }),
      JSON.stringify({ profiles: [] }),
      JSON.stringify({ profiles: { "": { Codex: "c1" } } }),
      JSON.stringify({ profiles: { " cobalt ": { Codex: "c1" } } }),
      JSON.stringify({ profiles: { cobalt: "not-an-object" } }),
      JSON.stringify({ profiles: { cobalt: { "": "c1" } } }),
      JSON.stringify({ profiles: { cobalt: { Codex: "" } } }),
      JSON.stringify({ profiles: { cobalt: { Codex: "  " } } }),
      JSON.stringify({ profiles: { cobalt: { Codex: " c1 " } } }),
      JSON.stringify({ profiles: { cobalt: { Codex: 42 } } }),
    ];
    for (const raw of cases) {
      const res = parseAccountProfiles(raw);
      assert.equal(res.ok, false, raw);
    }
  });
});
