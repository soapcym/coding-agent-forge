import type { Tool } from "./tool.js";

interface EchoInput {
  text: string;
}

function parseEchoInput(input: unknown): EchoInput {
  if (
    typeof input !== "object" ||
    input === null ||
    !("text" in input) ||
    typeof input.text !== "string"
  ) {
    throw new Error('echo input must be an object with a string "text" field.');
  }

  return { text: input.text };
}

export const echoTool: Tool = {
  readOnly: true,
  executionMode: "parallel",
  permission: {
    mode: "allow",
    reason: "deterministic_read_only_utility",
  },
  definition: {
    name: "echo",
    description: "Returns the supplied text. Used to verify the tool loop.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string" },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },

  async execute(input) {
    const parsed = parseEchoInput(input);
    return { output: parsed.text };
  },
};
