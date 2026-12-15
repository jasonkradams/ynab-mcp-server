// Synthetic fixtures for update_categories (one preview, one category read, one write per category)
// and for the rate limiter failing fast instead of hanging.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createMcpHarness, assertToolOk } from "./support/mcp-harness.mjs";

const { createYnabRateLimiter } = await import("../index.js");

const category = (fake, id) => fake.budget().categories.find((row) => row.id === id);
const addGroup = (fake) => fake.budget().category_groups.push({ id: "fake-fun", name: "Fun", hidden: false, deleted: false });

test("batch preview reads categories once and the approved write moves and renames each one", async (t) => {
  const harness = await createMcpHarness(); t.after(() => harness.close());
  addGroup(harness.fake);
  const input = { categories: [{ categoryId: "fake-travel", categoryGroupId: "fake-fun" }, { categoryId: "fake-food", name: "Groceries" }] };

  const before = harness.fake.requests.length;
  const { data, previewToken } = await harness.preview("update_categories", input);
  const previewReads = harness.fake.requests.slice(before);
  assert.equal(previewReads.length, 1, JSON.stringify(previewReads));
  assert.equal(data.plan.intents.length, 2);
  assert.deepEqual(data.plan.before.groups.map((g) => g.id), ["fake-fun"]);
  assert.equal(harness.fake.writes().length, 0);

  const result = assertToolOk(await harness.call("update_categories", { ...input, previewToken, confirmed: true }));
  assert.equal(result.updated_count, 2);
  assert.equal(category(harness.fake, "fake-travel").category_group_id, "fake-fun");
  assert.equal(category(harness.fake, "fake-food").name, "Groceries");
});

test("a change to an unrelated category does not make the batch preview stale", async (t) => {
  const harness = await createMcpHarness(); t.after(() => harness.close());
  addGroup(harness.fake);
  const input = { categories: [{ categoryId: "fake-travel", categoryGroupId: "fake-fun" }] };
  const { previewToken } = await harness.preview("update_categories", input);
  category(harness.fake, "fake-food").balance = 1;
  assertToolOk(await harness.call("update_categories", { ...input, previewToken, confirmed: true }));
  assert.equal(category(harness.fake, "fake-travel").category_group_id, "fake-fun");
});

test("batch stops at a failed category and names what was applied", async (t) => {
  const harness = await createMcpHarness(); t.after(() => harness.close());
  harness.fake.injectFault({ method: "PATCH", path: "/categories/fake-travel", status: 400 });
  const result = await harness.write("update_categories", { categories: [
    { categoryId: "fake-food", name: "Groceries" }, { categoryId: "fake-travel", name: "Trips" }, { categoryId: "fake-income", name: "Inflow" },
  ] });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Stopped at category fake-travel.*Applied before it \(1 of 3\): Groceries \(fake-food\)/s);
  assert.equal(category(harness.fake, "fake-income").name, "Ingresos: por asignar");
});

test("batch preview rejects duplicates, empty updates, and unknown categories or groups before any write", async (t) => {
  const harness = await createMcpHarness(); t.after(() => harness.close());
  const preview = (categories) => harness.call("preview_write_tool", { tool_name: "update_categories", input: { categories } });
  assert.match((await preview([{ categoryId: "fake-food", name: "a" }, { categoryId: "fake-food", name: "b" }])).content[0].text, /Duplicate category IDs/);
  assert.match((await preview([{ categoryId: "fake-food" }])).content[0].text, /at least one of/);
  assert.match((await preview([{ categoryId: "fake-missing", name: "a" }])).content[0].text, /Category fake-missing was not found/);
  assert.match((await preview([{ categoryId: "fake-food", categoryGroupId: "fake-missing" }])).content[0].text, /Category group fake-missing was not found/);
  assert.equal(harness.fake.writes().length, 0);
});

test("rate limiter fails at once with the next free slot instead of waiting past the max wait", async (t) => {
  const saved = { per: process.env.YNAB_RATE_LIMIT_PER_HOUR, wait: process.env.YNAB_RATE_LIMIT_MAX_WAIT_MS };
  t.after(() => { process.env.YNAB_RATE_LIMIT_PER_HOUR = saved.per; process.env.YNAB_RATE_LIMIT_MAX_WAIT_MS = saved.wait ?? ""; });
  process.env.YNAB_RATE_LIMIT_PER_HOUR = "1";
  process.env.YNAB_RATE_LIMIT_MAX_WAIT_MS = "0";
  const limit = createYnabRateLimiter();
  await limit();
  const started = Date.now();
  await assert.rejects(limit(), /rate limit: 1 requests were sent in the last hour.*about 60 min/);
  assert.ok(Date.now() - started < 1000);
});
