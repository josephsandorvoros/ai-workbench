import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BuiltinActionType, Renderer } from "@openuidev/react-lang";
import { isValidOpenUI, legacyOpenuiLibrary, openUIActionDraft, openuiLibrary } from "./openui.ts";

test("valid visual programs parse and render their data", () => {
  const source = 'root = Visual("Requests", "bars", ["A", "B"], ["12", "8"])';
  assert.equal(isValidOpenUI(source), true);
  const html = renderToStaticMarkup(createElement(Renderer, { response: source, library: legacyOpenuiLibrary }));
  assert.match(html, /Requests/);
  assert.match(html, /12/);
  assert.match(html, /66\.6/);
});

test("upstream charts, dashboards, and forms parse and render", () => {
  const dashboard = `root = Stack([title, chart, trend, table])
title = TextContent("System overview", "large-heavy")
chart = PieChart(["A", "B"], [12, 8], "donut")
trend = LineChart(["Mon", "Tue"], [Series("Requests", [12, 8])])
table = Table([Col("Host", ["A", "B"]), Col("Requests", [12, 8])])`;
  const form = `root = Form("settings", buttons, [field])
field = FormControl("Name", Input("name", "Enter a name", "text", { required: true }))
buttons = Buttons([Button("Review", @ToAssistant("Review settings"), "primary")])`;
  for (const source of [dashboard, form]) {
    assert.equal(isValidOpenUI(source), true);
    const html = renderToStaticMarkup(createElement(Renderer, { response: source, library: openuiLibrary, publishObservability: false }));
    assert.match(html, source === form ? /Enter a name/ : /System overview/);
  }
});

test("generated form actions produce a reviewable draft, not a tool action", () => {
  const event = {
    type: BuiltinActionType.ContinueConversation,
    params: {},
    humanFriendlyMessage: "Review settings",
    formName: "settings",
    formState: { settings: { name: { value: "Node A", componentType: "Input" }, enabled: { value: true, componentType: "Switch" } } },
  };
  assert.equal(openUIActionDraft(event), "Form response: Review settings\nname: Node A\nenabled: true");
  assert.equal(openUIActionDraft({ ...event, type: BuiltinActionType.OpenUrl }), null);
  const source = `root = Form("settings", buttons, [field])
$boundName = ""
field = FormControl("Name", Input("name", "Enter", "text", {}, $boundName))
buttons = Buttons([Button("Review", @ToAssistant("Review settings"), "primary")])`;
  assert.equal(openUIActionDraft({ ...event, formState: {} }, source, { $boundName: "Node B" }),
    "Form response: Review settings\nname: Node B");
});

test("invalid or incomplete programs fall back rather than rendering", () => {
  assert.equal(isValidOpenUI('root = Unknown("test")'), false);
  assert.equal(isValidOpenUI('root = Visual("test", "bars"'), false);
  assert.equal(isValidOpenUI("ordinary Markdown"), false);
  assert.equal(isValidOpenUI('root = Visual("test", "bars", ["A"], ["1", "2"])'), false);
  assert.equal(isValidOpenUI('root = Visual("test", "bars", [], [])'), false);
  assert.equal(isValidOpenUI('root = Visual("test", "bars", ["A"], ["1"])\nother = Query("tool", {})'), false);
  assert.equal(isValidOpenUI('root = Stack([PieChart(["A", "B"], [1], "pie")])'), false);
  assert.equal(isValidOpenUI('root = Stack([LineChart(["A", "B"], [Series("x", [1])])])'), false);
  assert.equal(isValidOpenUI('root = Stack([Image("https://example.com/image.png", "image")])'), false);
  assert.equal(isValidOpenUI('root = Stack([TextContent("x")])\ndata = Query("tool", {})'), false);
});
