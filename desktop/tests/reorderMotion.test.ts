import { expect, test } from "bun:test";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// Native pointer capture and computed animation positions require a real layout engine.
test.skipIf(!process.env.AMBRA_TEST_PLAYWRIGHT)("reordering tracks follows the pointer on the next frame and survives quick drops", async () => {
  const bundle = await Bun.build({
    entrypoints: [join(import.meta.dir, "fixtures/reorder.tsx")],
    target: "browser", minify: true,
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
  });
  expect(bundle.success, String(bundle.logs)).toBe(true);
  const runner = `
    import { chromium } from ${JSON.stringify(pathToFileURL(process.env.AMBRA_TEST_PLAYWRIGHT!).href)};
    import assert from "node:assert/strict";
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(3000);
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.setContent('<style>body{margin:0;--drag-card-rgb:40 40 40}.row{height:64px;display:flex;align-items:center}.trackName{width:320px}[data-carried]{opacity:0}</style><main></main>');
      let source = "";
      for await (const chunk of process.stdin) source += chunk;
      await page.addScriptTag({content:source});
      await page.locator('main .row').first().waitFor();
      const ghost = page.locator('body > .row');
      await page.mouse.move(220,96);
      await page.mouse.down();
      await page.mouse.move(240,96);
      await ghost.waitFor();
      await page.waitForFunction(() => document.querySelector('body > .row').offsetWidth < 400);
      await page.waitForTimeout(600);
      for (const y of [120, 142, 164, 139, 105, 160]) {
        await page.mouse.move(240,y);
        const center = await ghost.evaluate(el => new Promise(resolve => requestAnimationFrame(() => {
          const box = el.getBoundingClientRect();
          resolve(box.top + box.height/2);
        })));
        assert.ok(Math.abs(center - y) < 1, 'card center ' + center + ' for pointer ' + y);
      }
      await page.mouse.up();
      await ghost.waitFor({state:'detached'});
      assert.deepEqual(await page.locator('main .row').allTextContents(), ['A','C','B','D','E']);
      await page.mouse.move(200,160);
      await page.mouse.down();
      await page.mouse.move(200,96);
      await page.mouse.up();
      await ghost.waitFor({state:'detached'});
      assert.deepEqual(await page.locator('main .row').allTextContents(), ['A','B','C','D','E']);
      await page.mouse.move(200,96);
      await page.mouse.down();
      await page.mouse.move(200,165);
      await ghost.waitFor();
      await page.keyboard.press('Escape');
      await page.mouse.up();
      await ghost.waitFor({state:'detached'});
      assert.deepEqual(await page.locator('main .row').allTextContents(), ['A','B','C','D','E']);
      assert.equal(await page.locator('[data-carried]').count(), 0);
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  `;
  const child = Bun.spawn([process.env.AMBRA_TEST_NODE ?? "node", "--input-type=module", "-e", runner], {
    stdin: bundle.outputs[0], stderr: "pipe",
  });
  const diagnostics = await new Response(child.stderr).text();
  expect(await child.exited, diagnostics).toBe(0);
}, 15000);
