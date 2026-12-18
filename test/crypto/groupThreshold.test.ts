import { describe, it, expect } from "vitest";
import fixtures from "./fixtures/padded-groups.json";
import { decodeAggregateKey, groupThreshold, testCrypt } from "../../src/crypto/core";

// guardians -> [slots, fillers, ciphertext threshold]
const cases: Record<string, [number, number, number]> = {
  "1": [2, 0, 1], // one guardian: it alone decrypts
  "3": [4, 0, 2], // already a power of two: no fillers
  "4": [8, 3, 5], // 2 guardians + 3 public fillers
  "6": [8, 1, 3], // 2 guardians + 1 public filler
};

describe("groupThreshold", () => {
  for (const [g, [slots, fillers, t]] of Object.entries(cases)) {
    it(`raises the threshold by the fillers for ${g} guardian(s)`, () => {
      const agg = decodeAggregateKey((fixtures.groups as Record<string, string>)[g]);
      expect(agg.pk).toHaveLength(slots);
      expect(t - fillers).toBe(Math.min(2, Number(g)));
      expect(groupThreshold(agg)).toBe(t);
    });

    it(`testCrypt encrypts to ${g} guardian(s) with that threshold`, () => {
      const { ciph } = testCrypt(fixtures.tauParams, (fixtures.groups as Record<string, string>)[g]);
      expect(ciph.t).toBe(t);
    });
  }
});

describe("encrypt", () => {
  it("draws a fresh gamma for every ciphertext", () => {
    const agg = (fixtures.groups as Record<string, string>)["3"];
    const a = testCrypt(fixtures.tauParams, agg).ciph;
    const b = testCrypt(fixtures.tauParams, agg).ciph;
    // A repeated gamma_g2 would make each guardian's share identical across ciphertexts.
    expect(a.gamma_g2.equals(b.gamma_g2)).toBe(false);
  });
});
