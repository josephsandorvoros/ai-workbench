import { z } from "zod";

const schema = z.strictObject({
  version: z.literal(1),
  questions: z.array(z.strictObject({
    prompt: z.string(),
    type: z.enum(["text", "choice", "yes-no"]),
    options: z.array(z.string().regex(/^[^\r\n]*$/)),
    answer: z.string(),
  })).min(1),
});

export type CanvasForm = z.infer<typeof schema>;
export type Question = CanvasForm["questions"][number];

export function newQuestion(): Question {
  return { prompt: "", type: "text", options: [], answer: "" };
}

export function writeForm(form: CanvasForm) {
  return `\`\`\`canvas-form\n${JSON.stringify(form, null, 2)}\n\`\`\``;
}

export function readForm(content: string): CanvasForm | null {
  const match = /^```canvas-form\r?\n([\s\S]*)\r?\n```\s*$/.exec(content);
  if (!match) return null;
  try {
    return schema.safeParse(JSON.parse(match[1])).data ?? null;
  } catch {
    return null;
  }
}

export function choices(question: Question) {
  return question.type === "yes-no" ? ["Yes", "No"] :
    [...new Set(question.options.map((option) => option.trim()).filter(Boolean))];
}
