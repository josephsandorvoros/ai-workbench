import { createElement as h } from "react";
import ReactMarkdown from "react-markdown";
import { BuiltinActionType, createLibrary, createParser, defineComponent, type ActionEvent } from "@openuidev/react-lang";
import { openuiLibrary as upstreamLibrary, openuiExamples } from "@openuidev/react-ui/genui-lib";
import { z } from "zod/v4";

const visualProps = z.object({
  title: z.string().max(200).describe("Short heading"),
  kind: z.enum(["cards", "table", "bars"]).describe("Display style; bars require non-negative numeric values"),
  labels: z.array(z.string().max(500)).min(1).max(30).describe("Labels in display order"),
  values: z.array(z.string().max(500)).min(1).max(30).describe("Corresponding values as text, in the same order"),
});

const Visual = defineComponent({
  name: "Visual",
  description: "A read-only set of labeled values, shown as cards, a table, or a bar chart.",
  props: visualProps,
  component: ({ props }) => {
    const rows = props.labels.map((label, index) => ({ label, value: props.values[index] ?? "" }));
    const numbers = rows.map((row) => Number(row.value));
    const canChart = props.kind === "bars" && rows.length > 0 &&
      rows.every((row, index) => row.value.trim() !== "" && Number.isFinite(numbers[index]) && numbers[index] >= 0);
    const max = Math.max(0, ...numbers.filter(Number.isFinite));
    return h("section", { className: `openui-visual openui-${props.kind}`, "aria-label": props.title },
      h("h3", null, props.title),
      props.kind === "bars" && !canChart
        ? h("p", { className: "openui-warning" }, "Chart unavailable: values must be non-negative numbers.")
        : null,
      h("dl", null, rows.map((row, index) =>
        h("div", { className: "openui-row", key: index },
          h("dt", null, row.label),
          h("dd", null, canChart
            ? h("span", { className: "openui-bar", "aria-hidden": true },
              h("span", { style: { width: `${max ? numbers[index] / max * 100 : 0}%` } }))
            : null, row.value)))));
  },
});

export const legacyOpenuiLibrary = createLibrary({ components: [Visual], root: "Visual" });
const legacyParser = createParser(legacyOpenuiLibrary.toJSONSchema(), legacyOpenuiLibrary.root);

// Generated Markdown cannot load remote images automatically.
const TextContent = defineComponent({
  name: "TextContent",
  description: "Markdown text block with an optional size.",
  props: z.object({
    text: z.string(),
    size: z.enum(["small", "default", "large", "small-heavy", "large-heavy"]).optional(),
  }),
  component: ({ props }) => h("div", { className: `openui-text-${props.size ?? "default"}` },
    h(ReactMarkdown, {
      components: { img: ({ alt }) => h("span", null, alt || "[Image not loaded]") },
      children: props.text,
    })),
});

const componentNames = [
  "Stack", "Card", "CardHeader", "InlineHeader", "TextCallout", "Separator",
  "Tabs", "TabItem", "Accordion", "AccordionItem", "Steps", "StepsItem",
  "Table", "Col", "EditableTable",
  "BarChart", "LineChart", "AreaChart", "RadarChart", "HorizontalBarChart", "Series",
  "PieChart", "RadialChart", "SingleStackedBarChart", "Slice", "ScatterChart", "ScatterSeries", "Point",
  "Form", "FormControl", "Label", "Input", "TextArea", "Select", "SelectItem", "DatePicker",
  "Slider", "CheckBoxGroup", "CheckBoxItem", "RadioGroup", "RadioItem", "SwitchGroup", "SwitchItem",
  "ChipItem", "Chips", "OptionCard", "OptionCards", "Button", "Buttons", "IconButton", "Tag", "TagBlock", "Icon",
];

export const openuiLibrary = createLibrary({
  components: [TextContent, ...componentNames.map((name) => {
    const component = upstreamLibrary.components[name];
    if (!component) throw new Error(`Missing OpenUI component: ${name}`);
    return component;
  })],
  root: "Stack",
});
const parser = createParser(openuiLibrary.toJSONSchema(), openuiLibrary.root);

function validChartData(value: unknown, depth = 0): boolean {
  if (depth > 64) return false;
  if (Array.isArray(value)) return value.every((item) => validChartData(item, depth + 1));
  if (!value || typeof value !== "object") return true;
  const node = value as Record<string, unknown>;
  if (node.type === "element" && node.hasDynamicProps !== true && node.props && typeof node.props === "object") {
    const props = node.props as Record<string, unknown>;
    if (["PieChart", "RadialChart", "SingleStackedBarChart"].includes(String(node.typeName))) {
      if (!Array.isArray(props.labels) || !Array.isArray(props.values) || !props.labels.length ||
          props.labels.length !== props.values.length ||
          props.values.some((item) => typeof item !== "number" || !Number.isFinite(item) || item < 0)) return false;
    }
    if (["BarChart", "LineChart", "AreaChart", "RadarChart", "HorizontalBarChart"].includes(String(node.typeName))) {
      const labels = props.labels;
      if (!Array.isArray(labels) || !labels.length || !Array.isArray(props.series) || !props.series.length ||
          props.series.some((series: unknown) => {
            if (!series || typeof series !== "object" || !("props" in series) || !series.props || typeof series.props !== "object" ||
                !("values" in series.props) || !Array.isArray(series.props.values)) return true;
            return series.props.values.length !== labels.length ||
              series.props.values.some((item: unknown) => typeof item !== "number" || !Number.isFinite(item));
          })) return false;
    }
  }
  return Object.values(node).every((item) => validChartData(item, depth + 1));
}

export function selectOpenUILibrary(source: string, isStreaming = false) {
  if (source.length > 24_000) return null;
  if (/^\s*root\s*=\s*Visual\s*\(/.test(source)) {
    const result = legacyParser.parse(source);
    if (!result.root || result.root.hasDynamicProps !== false || result.meta.incomplete ||
        result.meta.statementCount !== 1 || result.meta.unresolved.length || result.meta.errors.length) return null;
    const props = visualProps.safeParse(result.root.props);
    return props.success && props.data.labels.length === props.data.values.length ? legacyOpenuiLibrary : null;
  }
  const result = parser.parse(source);
  if (!result.root || result.queryStatements.length || result.mutationStatements.length) return null;
  if (isStreaming) return openuiLibrary;
  if (result.meta.incomplete || result.meta.unresolved.length || result.meta.errors.length || !validChartData(result.root)) return null;
  return openuiLibrary;
}

export function isValidOpenUI(source: string): boolean {
  return selectOpenUILibrary(source) !== null;
}

function boundFields(source: string, formName: string): Map<string, string> {
  const bindings = new Map<string, string>();
  const visit = (value: unknown, inForm = false) => {
    if (Array.isArray(value)) {
      value.forEach((item) => visit(item, inForm));
      return;
    }
    if (!value || typeof value !== "object") return;
    const node = value as Record<string, unknown>;
    if (node.type !== "element" || !node.props || typeof node.props !== "object") return;
    const props = node.props as Record<string, unknown>;
    const inside = node.typeName === "Form" ? props.name === formName : inForm;
    if (inside && typeof props.name === "string" && props.value && typeof props.value === "object" &&
        "k" in props.value && props.value.k === "StateRef" && "n" in props.value && typeof props.value.n === "string") {
      bindings.set(props.name, props.value.n);
    }
    Object.values(props).forEach((item) => visit(item, inside));
  };
  visit(parser.parse(source).root);
  return bindings;
}

export function openUIActionDraft(event: ActionEvent, source = "", state: Record<string, unknown> = {}): string | null {
  if (event.type !== BuiltinActionType.ContinueConversation) return null;
  const heading = event.humanFriendlyMessage.trim() || "Form response";
  const fields = event.formName && event.formState?.[event.formName];
  const values = new Map<string, unknown>();
  if (fields && typeof fields === "object" && !Array.isArray(fields)) {
    for (const [name, field] of Object.entries(fields)) {
      values.set(name, field && typeof field === "object" && "value" in field ? field.value : field);
    }
  }
  if (source && event.formName) {
    for (const [name, binding] of boundFields(source, event.formName)) {
      if (Object.hasOwn(state, binding)) values.set(name, state[binding]);
      else if (event.formState && Object.hasOwn(event.formState, binding)) values.set(name, event.formState[binding]);
    }
  }
  if (!event.formName) return `Response: ${heading}`;
  const lines = [...values].map(([name, value]) => {
    return `${name}: ${typeof value === "string" ? value : JSON.stringify(value) ?? ""}`;
  });
  return [`Form response: ${heading}`, ...lines].join("\n");
}

export type OpenUIMode = "auto" | "on" | "off";

const hint = "For requested in-chat visuals (tables, comparison charts, dashboards or forms), load the openui-lang-authoring skill if available and follow its validation guidance. Otherwise use normal Markdown.";
let instructions: string | undefined;

export function withOpenUI(prompt: string, mode: OpenUIMode): string {
  if (mode === "on") return `${prompt}\n\n${instructions ??= generateInstructions()}`;
  if (mode === "auto") return `${prompt}\n\n${hint}`;
  return prompt;
}

const generateInstructions = () => openuiLibrary.prompt({
  preamble: "AI Workbench can display an interactive OpenUI visual inside a fenced ```openui block alongside your normal Markdown answer. Use one when a chart, dashboard, table, or form would help, but do not add one to ordinary prose or code answers. Use only data provided by the user or tool results; never invent facts. Include a useful explanation outside the block.",
  toolCalls: false,
  bindings: true,
  builtinFunctions: true,
  additionalRules: [
    "All OpenUI code must be inside a fenced ```openui block. Use plain Markdown for everything else.",
    "Forms must have a button using @ToAssistant with a literal message, not $field interpolation; the form values are included automatically. Submitting only drafts a message for the user to review; it does not save changes or run tools.",
    "Do not add a Reset button unless the field values are explicitly bound to the variables being reset. Do not claim that submitting a form creates alerts or saves settings.",
    "Do not repeat derived numbers in prose unless verified by a tool or given by the user; use the built-in functions for calculations in the visual.",
    "Never use Query, Mutation, @Run, @OpenUrl, or external images. Use real conversation or tool-result data for charts.",
  ],
  examples: [
    ...openuiExamples.slice(0, 4),
    'Pie chart:\nroot = Stack([chart])\nchart = PieChart(["A", "B"], [12, 8], "donut")',
  ],
});
