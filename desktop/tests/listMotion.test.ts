import { expect, test } from "bun:test";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// Web Animations and row positions require a real layout engine.
test.skipIf(!process.env.AMBRA_TEST_PLAYWRIGHT)("rows close up, lift away and drop in when a list is edited, and stay still when it is rearranged", async () => {
  const bundle = await Bun.build({
    entrypoints: [join(import.meta.dir, "fixtures/listMotion.tsx")],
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
      await page.setContent('<style>body{margin:0}.row{height:64px}</style><main></main>');
      let source = "";
      for await (const chunk of process.stdin) source += chunk;
      await page.addScriptTag({content:source});
      await page.locator('.row').first().waitFor();
      // Where every row stands, and what moves it, just after an edit is drawn.
      const edit = (ids, arrangement = "") => page.evaluate(async ([ids, arrangement]) => {
        window.setList({ ids, arrangement });
        const drawn = () => [...document.querySelectorAll('.row')].filter(row => row.dataset.trackId).map(row => row.textContent).join() === ids.join();
        while (!drawn()) await new Promise(resolve => setTimeout(resolve));
        for (const animation of document.getAnimations()) { animation.pause(); animation.currentTime = 0; }
        const rows = Object.fromEntries([...document.querySelectorAll('.row')].map(row => [row.textContent, {
          top: Math.round(row.getBoundingClientRect().top), moving: row.getAnimations().length, ghost: !row.dataset.trackId,
        }]));
        for (const animation of document.getAnimations()) animation.play();
        return rows;
      }, [ids, arrangement]);
      const still = () => page.waitForFunction(() => document.getAnimations().length === 0);

      const removed = await edit(['A','C','D','E']);
      assert.deepEqual(removed.B, { top: 64, moving: 1, ghost: true });
      assert.equal(removed.A.moving, 0);
      assert.deepEqual([removed.C.top, removed.D.top, removed.E.top], [128, 192, 256], 'rows start from where they were');
      await still();
      assert.equal(await page.locator('.row').count(), 4, 'the lifted copy is gone');

      const added = await edit(['A','C','X','D','E']);
      assert.equal(added.X.moving, 2, 'the new row drops in and rebounds');
      assert.equal(added.A.moving, 1, 'rows above feel the ripple');
      assert.equal(added.D.moving, 2, 'rows below make room and feel the ripple');
      assert.equal(added.D.top, 128);
      await still();

      const several = await edit(['A','C','X','Y','Z','D','E']);
      assert.equal(several.A.moving, 0, 'several at once do not ripple');
      await still();

      for (const [ids, arrangement] of [[['E','D','C','A'], 'title'], [['E'], null], [['E','D','C','A'], 'title']])
        for (const row of Object.values(await edit(ids, arrangement))) assert.equal(row.moving, 0, 'sorting and filtering stay still');
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  `;
  const child = Bun.spawn([process.env.AMBRA_TEST_NODE ?? "node", "--input-type=module", "-e", runner], { stdin: bundle.outputs[0], stderr: "pipe" });
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect(code, stderr).toBe(0);
}, 30_000);
