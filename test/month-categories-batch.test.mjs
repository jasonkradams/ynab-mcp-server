// Synthetic fixtures for update_month_categories: one preview, one month read, one write per category.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createMcpHarness, assertToolOk } from "./support/mcp-harness.mjs";

process.env.YNAB_RATE_LIMIT_PER_HOUR = "0";

const month = "2026-10-01";
const category = (fake, id) => fake.budget().month_categories[month].find((row) => row.id === id);

test("batch preview reads the month once and the approved write sets every category", async (t) => {
  const harness = await createMcpHarness(); t.after(() => harness.close());
  const input = { month, categories: [{ categoryId: "fake-food", budgeted: 90 }, { categoryId: "fake-travel", budgeted: 30 }] };

  const before = harness.fake.requests.length;
  const { data, previewToken } = await harness.preview("update_month_categories", input);
  const previewReads = harness.fake.requests.slice(before);
  assert.equal(previewReads.length, 1, JSON.stringify(previewReads));
  assert.equal(previewReads[0].path.endsWith(`/months/${month}`), true);
  assert.equal(data.plan.intents.length, 2);
  assert.equal(harness.fake.writes().length, 0);

  const result = assertToolOk(await harness.call("update_month_categories", { ...input, previewToken, confirmed: true }));
  assert.equal(result.updated_count, 2);
  assert.equal(harness.fake.writes().length, 2);
  assert.equal(category(harness.fake, "fake-food").budgeted, 90000);
  assert.equal(category(harness.fake, "fake-travel").budgeted, 30000);
});

test("batch stops at a failed category, names what was applied, and attempts nothing after it", async (t) => {
  const harness = await createMcpHarness(); t.after(() => harness.close());
  harness.fake.injectFault({ method: "PATCH", path: `/months/${month}/categories/fake-travel`, status: 400 });
  const result = await harness.write("update_month_categories", { month, categories: [
    { categoryId: "fake-food", budgeted: 90 }, { categoryId: "fake-travel", budgeted: 30 }, { categoryId: "fake-income", budgeted: 5 },
  ] });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Stopped at category fake-travel.*Applied before it \(1 of 3\): Food \(fake-food\)/s);
  assert.equal(category(harness.fake, "fake-food").budgeted, 90000);
  assert.equal(category(harness.fake, "fake-income").budgeted, 0);
});

test("batch preview rejects duplicate and unknown categories before any write", async (t) => {
  const harness = await createMcpHarness(); t.after(() => harness.close());
  const dup = await harness.call("preview_write_tool", { tool_name: "update_month_categories", input: { month, categories: [{ categoryId: "fake-food", budgeted: 1 }, { categoryId: "fake-food", budgeted: 2 }] } });
  assert.match(dup.content[0].text, /Duplicate category IDs/);
  const unknown = await harness.call("preview_write_tool", { tool_name: "update_month_categories", input: { month, categories: [{ categoryId: "fake-missing", budgeted: 1 }] } });
  assert.match(unknown.content[0].text, /not found/);
  assert.equal(harness.fake.writes().length, 0);
});
