import { describe, expect, it } from "vitest";
import { configDoPasso } from "../src/agents/passos";

describe("último passo do turno", () => {
  it("só o último passo fica sem ferramentas", () => {
    expect(configDoPasso(0, 10)).toBeUndefined();
    expect(configDoPasso(8, 10)).toBeUndefined();
    expect(configDoPasso(9, 10)).toEqual({ toolChoice: "none" });
    expect(configDoPasso(19, 20)).toEqual({ toolChoice: "none" });
    expect(configDoPasso(18, 20)).toBeUndefined();
  });
});
