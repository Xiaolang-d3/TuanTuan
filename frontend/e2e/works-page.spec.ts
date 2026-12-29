import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { deflateSync } from "node:zlib";
import type { WorkItem } from "../src/features/product/worksApi";
import { expect, seedFirstRunDone, test } from "./test-fixtures";

const origin = process.env.WORKS_E2E_ORIGIN || "http://127.0.0.1:4173";

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const head = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head, data])), 0);
  return Buffer.concat([len, head, Buffer.from(data), crc]);
}

function solidPng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const rowSize = 1 + width * 3;
  const raw = Buffer.alloc(rowSize * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * rowSize;
    raw[rowStart] = 0;
    for (let x = 0; x < width; x++) {
      const px = rowStart + 1 + x * 3;
      raw[px] = rgb[0];
      raw[px + 1] = rgb[1];
      raw[px + 2] = rgb[2];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

const art = process.env.WORKS_E2E_ART;

test.beforeEach(async ({ page }, testInfo) => {
  const now = new Date().toISOString();
  const earlierThisWeek = new Date(Date.now() - 2 * 86_400_000).toISOString();
  const pngA = solidPng(96, 128, [64, 92, 168]);
  const pngB = solidPng(96, 128, [202, 114, 82]);
  const pngC = solidPng(128, 96, [52, 128, 106]);
  const slidePng1 = solidPng(160, 90, [34, 52, 94]);
  const slidePng2 = solidPng(160, 90, [78, 56, 112]);

  let works: WorkItem[] = [
    {
      key: "image_work:stack-1",
      cover_key: "image_work:stack-1",
      kind: "image",
      origin: "archived",
      title: "秋日建筑主视觉",
      filename: "arch-v2.png",
      summary: "暖金色光影现代主义建筑摄影",
      model_name: "Imagen 4",
      requested_size: "3:4",
      width: 900,
      height: 1200,
      size_bytes: 204800,
      created_at: now,
      conversation_id: 11,
      task_id: "task-stack-2",
      thumbnail_path: "/image-studio/works/stack-1/thumbnail",
      download_path: "/image-studio/works/stack-1/file",
      starred: true,
      trashed_at: null,
      project_ref: { kind: "image_work", source_id: "stack-1" },
      projects: [{ id: "proj-1", name: "品牌视觉升级" }],
      versions: [
        {
          key: "image_asset:v1",
          asset_id: "v1",
          task_id: "task-stack-1",
          label: "v1 原图",
          prompt: "冷调极简建筑结构",
          model_name: "Imagen 4",
          requested_size: "3:4",
          width: 900,
          height: 1200,
          size_bytes: 184320,
          created_at: earlierThisWeek,
          thumbnail_path: "/chat-assets/v1/thumbnail",
          file_path: "/chat-assets/v1/file",
        },
        {
          key: "image_work:stack-1",
          asset_id: "v2",
          task_id: "task-stack-2",
          label: "v2 精修",
          prompt: "暖金色光影现代主义建筑摄影",
          model_name: "Imagen 4",
          requested_size: "3:4",
          width: 900,
          height: 1200,
          size_bytes: 204800,
          created_at: now,
          thumbnail_path: "/image-studio/works/stack-1/thumbnail",
          file_path: "/image-studio/works/stack-1/file",
        },
      ],
      slides: [],
    },
    {
      key: "image_asset:solo-1",
      kind: "image",
      origin: "generated",
      title: "森林材质研究.png",
      filename: "forest.png",
      summary: "清晨薄雾中的苔藓与深绿松林",
      model_name: "Imagen 4",
      requested_size: "4:3",
      width: 1200,
      height: 900,
      size_bytes: 156000,
      created_at: earlierThisWeek,
      conversation_id: 12,
      task_id: "task-solo-1",
      thumbnail_path: "/chat-assets/solo-1/thumbnail",
      download_path: "/chat-assets/solo-1/file",
      starred: false,
      trashed_at: null,
      project_ref: { kind: "image", source_id: "task-solo-1" },
      projects: [],
      versions: [
        {
          key: "image_asset:solo-1",
          asset_id: "solo-1",
          task_id: "task-solo-1",
          label: "v1 原图",
          prompt: "清晨薄雾中的苔藓与深绿松林",
          model_name: "Imagen 4",
          requested_size: "4:3",
          width: 1200,
          height: 900,
          size_bytes: 156000,
          created_at: earlierThisWeek,
          thumbnail_path: "/chat-assets/solo-1/thumbnail",
          file_path: "/chat-assets/solo-1/file",
        },
      ],
      slides: [],
    },
    {
      key: "final_work:ppt-1",
      kind: "presentation",
      origin: "archived",
      title: "季度品牌汇报.pptx",
      filename: "季度品牌汇报.pptx",
      summary: "Q4 品牌形象迭代与传播路径",
      model_name: "",
      requested_size: "",
      width: null,
      height: null,
      size_bytes: 3_145_728,
      created_at: now,
      conversation_id: 18,
      task_id: null,
      thumbnail_path: "/artifacts/s1/versions/1/file",
      download_path: "/works/final/ppt-1/file",
      starred: false,
      trashed_at: null,
      project_ref: { kind: "final_work", source_id: "ppt-1" },
      projects: [{ id: "proj-1", name: "品牌视觉升级" }],
      versions: [],
      slides: [
        { index: 1, label: "第 1 页", preview_path: "/artifacts/s1/versions/1/file" },
        { index: 2, label: "第 2 页", preview_path: "/artifacts/s2/versions/1/file" },
      ],
    },
  ];

  await page.addInitScript(() => sessionStorage.setItem("tuantuan-auth-token", "works-e2e-token"));
  await seedFirstRunDone(page, "e2e@local.test");
  works.push({
    ...works[1], key: "video:1", kind: "video", title: "山间视频", filename: "mountain.webm",
    duration_sec: 6, versions: [], project_ref: null, download_path: null,
  });
  // 本地同宽截图可提供独立作品数据，常规回归不依赖外部文件。
  const visual = art && testInfo.title.startsWith("作品区截图") ? resolve(art, "scratch") : undefined;
  if (visual) works = JSON.parse(await readFile(resolve(visual, "works.json"), "utf8"));

  await page.route(`${origin}/**`, async route => {
    const request = route.request();
    if (!["fetch", "xhr"].includes(request.resourceType())) return route.continue();
    const url = new URL(request.url());
    const path = decodeURIComponent(url.pathname.replace(/^\/api(?=\/)/, ""));

    if (path === "/auth/me") return route.fulfill({ json: { user: { id: 1, email: "e2e@local.test", display_name: "测试用户", has_avatar: false } } });
    if (path === "/system/database-status") return route.fulfill({ json: { status: "ready" } });
    if (path === "/agent/kernels") return route.fulfill({ json: { default_kernel: "tuantuan", choices: [] } });
    if (path === "/channels/weixin") return route.fulfill({ json: { connected: false, enabled: false, error: "" } });
    if (path === "/conversations" || path === "/chat/messages") return route.fulfill({ json: [] });
    if (path === "/agent/runs/current") return route.fulfill({ json: { run: null } });
    if (path === "/agent/capabilities") return route.fulfill({ json: { configured: true, tools: [] } });
    if (path === "/attachments/config") return route.fulfill({ json: { storage: "local", vision_enabled: false, checks: [] } });
    if (path === "/projects") return route.fulfill({ json: { items: [{ id: "proj-1", name: "品牌视觉升级", status: "active" }] } });

    if (path === "/works") {
      const kind = url.searchParams.get("kind");
      const query = url.searchParams.get("q") ?? "";
      const trashed = url.searchParams.get("trashed") === "true";
      const starred = url.searchParams.get("starred") === "true";
      const filtered = works.filter(w =>
        (kind === "all" || w.kind === kind) && w.title.includes(query) &&
        (trashed ? Boolean(w.trashed_at) : !w.trashed_at) &&
        (!starred || w.starred)
      );
      return route.fulfill({
        json: {
          items: url.searchParams.get("sort") === "oldest" ? filtered.reverse() : filtered,
          total: filtered.length,
          has_more: false,
          counts: {
            image: works.filter(w => w.kind === "image" && !w.trashed_at).length,
            presentation: works.filter(w => w.kind === "presentation" && !w.trashed_at).length,
            video: works.filter(w => w.kind === "video" && !w.trashed_at).length,
            trash: works.filter(w => Boolean(w.trashed_at)).length,
          },
        },
      });
    }

    if (visual && /^\/sample\/\d+\.(jpeg|webp)$/.test(path)) {
      return route.fulfill({ path: resolve(visual, path.slice(8)) });
    }
    if (path === "/works/batch/trash" && request.method() === "POST") {
      const body = request.postDataJSON() as { keys: string[]; trashed: boolean };
      const stamp = body.trashed ? now : null;
      works = works.map(w => (body.keys.includes(w.key) ? { ...w, trashed_at: stamp } : w));
      return route.fulfill({ json: { updated: body.keys } });
    }

    if (path === "/image-studio/works/stack-1/thumbnail" || path === "/image-studio/works/stack-1/file") {
      return route.fulfill({ contentType: "image/png", body: pngB });
    }
    if (path === "/chat-assets/v1/thumbnail" || path === "/chat-assets/v1/file") {
      return route.fulfill({ contentType: "image/png", body: pngA });
    }
    if (path === "/chat-assets/solo-1/thumbnail" || path === "/chat-assets/solo-1/file") {
      return route.fulfill({ contentType: "image/png", body: pngC });
    }
    if (path === "/artifacts/s1/versions/1/file") {
      return route.fulfill({ contentType: "image/png", body: slidePng1 });
    }
    if (path === "/artifacts/s2/versions/1/file") {
      return route.fulfill({ contentType: "image/png", body: slidePng2 });
    }
    if (path === "/works/item/final_work:ppt-1/pdf") {
      return route.fulfill({ contentType: "application/pdf", body: Buffer.from("%PDF-1.4\n%%EOF\n") });
    }

    return route.fulfill({ status: 404, json: { detail: `Unhandled fixture path: ${path}` } });
  });

});

test("作品工具栏在手机上保持单行并保留触控操作", async ({ page }) => {
  await page.goto(`${origin}/#/works`);
  const bar = page.locator(".works-bar");
  await expect(bar.getByRole("group", { name: "作品类型" })).toBeVisible();
  for (const width of [375, 320, 390, 600, 768]) {
    await page.setViewportSize({ width, height: 812 });
    await expect(bar.getByRole("button", { name: "作品菜单" })).toBeVisible();
    const bounds = await bar.evaluate(el => ({ width: el.offsetWidth, height: el.offsetHeight, overflow: el.scrollWidth - el.clientWidth }));
    expect(bounds.height, `${width}px 工具栏高度`).toBe(bounds.width >= 600 ? 58 : 48);
    for (const tab of await bar.getByRole("group", { name: "作品类型" }).getByRole("button").all()) {
      expect(await tab.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    }
    expect(bounds.overflow).toBeLessThanOrEqual(1);
    for (const name of ["搜索作品", "作品菜单", "切换到网格"]) {
      const button = bar.getByRole("button", { name: new RegExp(`^${name}`) });
      await expect(button).toBeVisible();
      expect(await button.evaluate(el => Math.min(el.offsetWidth, el.offsetHeight))).toBeGreaterThanOrEqual(44);
    }
  }
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(bar.getByRole("group", { name: "作品类型" }).getByRole("button")).toHaveText(["全部", "图片", "PPT", "视频"]);
  await bar.getByRole("button", { name: "视频", exact: true }).click();
  await expect(page.getByRole("button", { name: "打开 山间视频" })).toBeVisible();
  await expect(page.getByRole("button", { name: /^打开 / })).toHaveCount(1);
  await bar.getByRole("button", { name: "全部", exact: true }).click();
  await expect(page.getByRole("button", { name: /^打开 / })).toHaveCount(4);
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await page.screenshot({ path: resolve("..", "tmp", "works-e2e", "mobile-dark-375.png"), animations: "disabled" });
  await bar.getByRole("button", { name: "搜索作品" }).click();
  await expect(bar.getByRole("searchbox")).toBeFocused();
  await expect(bar.getByRole("group", { name: "作品类型" })).toBeHidden();
  expect(await bar.evaluate(el => el.offsetHeight)).toBeLessThanOrEqual(52);
  await bar.getByRole("searchbox").fill("森林");
  await expect(page.getByRole("button", { name: /^打开 / })).toHaveCount(1);
  await expect(page.getByRole("button", { name: "打开 森林材质研究.png" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(bar.getByRole("button", { name: "搜索作品" })).toBeFocused();
  await bar.getByRole("button", { name: "作品菜单" }).click();
  const panel = page.getByRole("dialog", { name: "我的作品" });
  for (const name of ["只看收藏", "批量选择", "回收站", "刷新作品", "显示方式"]) {
    await expect(panel.getByRole("button", { name })).toBeVisible();
  }
  await panel.getByRole("button", { name: "筛选与排序" }).click();
  const filters = page.getByRole("dialog", { name: "筛选与排序" });
  await filters.getByRole("button", { name: "最早优先" }).click();
  await filters.getByRole("button", { name: /查看.*件作品/ }).click();
  await expect(page.getByRole("button", { name: /^打开 / }).first()).toHaveAccessibleName("打开 山间视频");
  await page.getByRole("button", { name: "选择", exact: true }).click();
  await expect(panel).toBeHidden();
  await expect(page.getByRole("region", { name: "批量操作" })).toBeVisible();
});

test.describe("touch works controls", () => {
  test.use({ hasTouch: true });

  for (const width of [375, 960]) {
    test(`select and preview works at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 812 });
      await page.goto(`${origin}/#/works`);
      const section = page.getByRole("region", { name: "我的作品" });
      const card = section.getByRole("button", { name: "打开 秋日建筑主视觉" });
      await card.evaluate(el => {
        const { x, y } = el.getBoundingClientRect();
        for (const [type, dx] of [["pointerdown", 160], ["pointermove", 100], ["pointerup", 60]] as const) {
          el.dispatchEvent(new PointerEvent(type, {
            bubbles: true, pointerType: "touch", pointerId: 1, clientX: x + dx, clientY: y + 30,
          }));
        }
      });
      const quick = section.locator(".works-quick");
      for (const name of ["取消收藏", "下载", "删除"]) await expect(quick.getByRole("button", { name })).toBeVisible();
      await expect(page.getByRole("dialog", { name: "作品详情" })).toBeHidden();
      await quick.getByRole("button", { name: "关闭快捷操作" }).tap();
      await expect(quick).toBeHidden();
      await section.getByRole("button", { name: "选择", exact: true }).tap();
      const select = section.getByRole("button", { name: "选择 秋日建筑主视觉" });
      await expect(select).toBeVisible();
      expect(await select.evaluate(el => Math.min(el.offsetWidth, el.offsetHeight))).toBeGreaterThanOrEqual(44);
      await select.tap();
      const dock = section.getByRole("region", { name: "批量操作" });
      await expect(section).toContainText("已选 1");
      await expect(dock).toBeInViewport({ ratio: 1 });
      await section.getByRole("button", { name: "完成", exact: true }).tap();
      await section.getByRole("button", { name: "打开 秋日建筑主视觉" }).tap();
      const dialog = page.getByRole("dialog", { name: "作品详情" });
      await expect(dialog).toBeVisible();
      expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      await dialog.getByRole("button", { name: "下一件作品" }).tap();
      await expect(dialog.getByRole("heading", { name: "森林材质研究.png" })).toBeVisible();
    });
  }
});

test("works gallery timeline, context menu, lightbox compare/fullscreen, batch trash, and mobile layout", async ({ page }) => {
  const output = resolve("..", "tmp", "works-e2e");
  await mkdir(output, { recursive: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${origin}/#/works`);

  const section = page.getByRole("region", { name: "我的作品" });
  const today = section.getByRole("region", { name: "今天" });
  await expect(today.getByRole("button", { name: "选择", exact: true })).toBeVisible();
  await expect(section.locator(".works-timeline-group")).toHaveCount(2);
  await expect(section.getByRole("button", { name: "打开 秋日建筑主视觉" })).toBeVisible();
  await section.getByRole("button", { name: "作品菜单" }).click();
  await page.getByRole("button", { name: "刷新作品" }).click();
  await expect(section.getByRole("button", { name: "更多操作", exact: true })).toBeHidden();
  await expect(section.locator(".studio-card img").first()).toBeVisible();
  await expect.poll(() => section.locator(".studio-card img").first().evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  await page.screenshot({ path: resolve(output, "desktop-light.png"), animations: "disabled" });

  // Right-click context menu opens Lightbox, compare slider, and multi-step zoom.
  await section.getByRole("button", { name: "打开 秋日建筑主视觉" }).locator("..").click({ button: "right" });
  const menu = page.getByRole("menu", { name: "作品操作菜单" });
  await expect(menu).toBeVisible();
  await menu.getByRole("menuitem", { name: "打开详情" }).click();

  const dialog = page.getByRole("dialog", { name: "作品详情" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "更多操作" }).click();
  await dialog.getByRole("button", { name: "与原图对比" }).click();
  await expect(dialog.getByRole("slider", { name: "拖动对比修改前后" })).toBeVisible();
  await expect.poll(() => dialog.locator(".work-compare-box").evaluate(el => el.clientHeight)).toBeGreaterThan(300);
  await page.screenshot({ path: resolve(output, "lightbox-compare.png"), animations: "disabled" });
  await dialog.getByRole("button", { name: "退出对比" }).click();
  await dialog.getByRole("button", { name: "更多操作" }).click();
  await dialog.getByRole("button", { name: "放大检视" }).click();
  await expect(dialog.getByRole("button", { name: /放大 150%/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  // Presentation tab -> slide viewer & fullscreen presentation Escape guard.
  await section.getByRole("button", { name: "PPT", exact: true }).click();
  await section.getByRole("button", { name: "打开 季度品牌汇报.pptx" }).click();
  const pptDialog = page.getByRole("dialog", { name: "作品详情" });
  await pptDialog.getByRole("button", { name: "更多操作" }).click();
  await pptDialog.getByRole("button", { name: "选择预览封面" }).click();
  const picker = page.getByRole("dialog", { name: "选择预览封面" });
  await picker.getByRole("button", { name: "第 2 页" }).click();
  await expect(picker).toBeHidden();
  await pptDialog.getByRole("button", { name: "全屏放映" }).click();
  await expect(pptDialog.locator(".work-lightbox-stage.is-fullscreen-slide")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(pptDialog).toBeVisible();
  await expect(pptDialog.locator(".work-lightbox-stage.is-fullscreen-slide")).toHaveCount(0);
  await page.keyboard.press("Escape");

  // Batch select -> trash -> undo toast restores card.
  await section.getByRole("group", { name: "作品类型" }).getByRole("button", { name: /^图片/ }).click();
  await section.getByRole("button", { name: "选择", exact: true }).click();
  await section.getByRole("button", { name: "打开 森林材质研究.png" }).click();
  const trash = section.getByRole("button", { name: "移入回收站" });
  const confirm = page.getByRole("alertdialog", { name: "删除这件作品？" });
  await trash.click();
  await confirm.getByRole("button", { name: "取消" }).click();
  await expect(section.getByRole("button", { name: "取消选择 森林材质研究.png" })).toBeVisible();
  await trash.click();
  await confirm.getByRole("button", { name: "确认删除" }).click();
  await expect(section.getByRole("button", { name: "打开 森林材质研究.png" })).toHaveCount(0);
  await section.getByRole("button", { name: "撤销" }).click();
  await expect(section.getByRole("button", { name: "打开 森林材质研究.png" })).toBeVisible();
  await expect(section.getByRole("region", { name: "批量操作" })).toBeHidden();

  // Switch to dark theme via real sidebar toggle and verify surfaces + lightbox + context menu.
  await page.getByRole("button", { name: "当前浅色，点击切换到深色" }).click();
  await expect.poll(() => page.evaluate(() => document.documentElement.getAttribute("data-theme"))).toBe("dark");
  await expect(section.locator(".studio-card img").first()).toBeVisible();
  await page.screenshot({ path: resolve(output, "desktop-dark.png"), animations: "disabled" });

  await section.getByRole("button", { name: "打开 秋日建筑主视觉" }).locator("..").click({ button: "right" });
  const darkMenu = page.getByRole("menu", { name: "作品操作菜单" });
  await expect(darkMenu).toBeVisible();
  expect(await darkMenu.evaluate(el => getComputedStyle(el).boxShadow)).not.toBe("none");
  await darkMenu.getByRole("menuitem", { name: "打开详情" }).click();

  const darkDialog = page.getByRole("dialog", { name: "作品详情" });
  await expect(darkDialog).toBeVisible();
  const darkSurface = await darkDialog.evaluate(el => {
    const cs = getComputedStyle(el);
    return { bg: cs.backgroundColor, color: cs.color };
  });
  expect(darkSurface.bg).not.toBe("rgb(255, 255, 255)");
  expect(darkSurface.color).toBe("rgb(245, 245, 245)");
  await page.screenshot({ path: resolve(output, "lightbox-dark.png"), animations: "disabled" });
  await page.keyboard.press("Escape");
  await expect(darkDialog).toBeHidden();

  // Switch back to light theme and inspect mobile 390px layout without horizontal overflow.
  await page.getByRole("button", { name: "当前深色，点击切换到浅色" }).click();
  await expect.poll(() => page.evaluate(() => document.documentElement.getAttribute("data-theme"))).toBe("light");
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(section.getByRole("button", { name: "作品菜单" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({ path: resolve(output, "mobile-390.png"), animations: "disabled" });
});

test("切换列表与网格，调整封面并从居中缩略图切换详情", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${origin}/#/works`);
  const open = page.getByRole("button", { name: "打开 秋日建筑主视觉" });
  const preview = open.locator(".work-preview");
  await page.getByRole("group", { name: "作品类型" }).getByRole("button", { name: "图片" }).click();
  const view = async (name: string) => {
    await page.getByRole("button", { name: "作品菜单" }).click();
    await page.getByRole("button", { name: "显示方式" }).click();
    await page.getByRole("dialog", { name: "显示方式" }).getByRole("button", { name }).click();
  };
  await expect(preview).toBeVisible();
  const comfortable = await preview.evaluate(el => el.clientWidth);
  await view("紧凑列表");
  await expect.poll(() => preview.evaluate(el => el.clientWidth)).toBeLessThan(comfortable);
  for (const mode of ["双列网格", "三列网格", "纯图浏览", "瀑布流"]) {
    await view(mode);
    await expect(preview).toBeVisible();
    await expect.poll(() => preview.evaluate(el => el.clientHeight)).toBeGreaterThan(40);
    await expect(open.locator("strong")).toBeVisible({ visible: mode === "双列网格" || mode === "三列网格" });
  }
  await view("舒适列表");
  await open.click({ button: "right" });
  await page.getByRole("menuitem", { name: "设置封面" }).click();
  await page.getByRole("button", { name: "完整显示" }).click();
  await expect(page.getByRole("dialog", { name: "选择预览封面" })).toBeHidden();
  await expect(preview).toHaveAttribute("data-focus", "contain");
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 812 });
    await expect(preview).toBeVisible();
    expect(await preview.evaluate(el => el.clientWidth)).toBeGreaterThanOrEqual(60);
    expect(await open.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  }
  await open.click();
  const dialog = page.getByRole("dialog", { name: "作品详情" });
  const strip = dialog.getByRole("group", { name: "作品缩略图" });
  await strip.getByRole("button").nth(1).click();
  await expect(strip.getByRole("button").nth(1)).toHaveAttribute("aria-current", "true");
  await expect.poll(() => strip.evaluate(el => {
    const active = el.querySelector('[aria-current="true"]')!.getBoundingClientRect();
    const box = el.getBoundingClientRect();
    return Math.abs(active.x + active.width / 2 - box.x - box.width / 2);
  })).toBeLessThan(1);
  await dialog.getByRole("button", { name: "作品信息" }).click();
  await expect(dialog.getByRole("region", { name: "作品信息" })).toBeVisible();
  await dialog.getByRole("button", { name: "关闭面板" }).click();
  await strip.getByRole("button").first().click();
  await dialog.getByRole("button", { name: "更多操作" }).click();
  await dialog.getByRole("button", { name: "移入回收站" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "取消" }).click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "关闭面板" }).click();
  await dialog.getByRole("button", { name: "继续创作" }).click();
  await dialog.getByRole("button", { name: "创作历史" }).click();
  await expect(dialog.getByRole("group", { name: "编辑版本谱系" }).getByRole("button")).toHaveCount(2);
});

if (art) {
  for (const width of [1280, 390]) {
    test(`作品区截图 ${width}px`, async ({ page }) => {
      const height = 800;
      await page.setViewportSize({ width, height });
      await page.goto(`${origin}/#/works`);
      const section = page.locator(".works-upgraded");
      const open = section.getByRole("button", { name: "打开 沙漠驼队" });
      await expect(open).toBeVisible();
      // 仅为侧栏和顶栏预留空间，按作品容器实际尺寸裁切。
      const bounds = await section.evaluate(el => ({ width: el.offsetWidth, height: el.offsetHeight }));
      await page.setViewportSize({ width: 2 * width - bounds.width, height: 2 * height - bounds.height });
      const shot = async (name: string, gallery = false) => {
        await page.mouse.move(0, 0);
        // 屏外作品按需加载，只等待可见预览完成解码。
        if (gallery) await expect.poll(() => section.locator(".work-preview").evaluateAll(nodes =>
          nodes.filter(el => el.getBoundingClientRect().top < innerHeight && !el.querySelector("img")?.naturalWidth).length
        )).toBe(0);
        await page.evaluate(async () => {
          await document.fonts.ready;
          await Promise.allSettled(document.getAnimations()
            .filter(animation => animation.effect?.getTiming().iterations !== Infinity)
            .map(animation => animation.finished));
          await Promise.all([...document.images].filter(img => img.getBoundingClientRect().width && img.src).map(img => img.decode()));
        });
        const path = resolve(art, `actual-${width}-${name}.png`);

        if (gallery) return section.screenshot({ path, animations: "disabled" });
        return page.screenshot({ path, animations: "disabled" });
      };
      await expect(section.locator(".work-preview")).toHaveCount(10);
      await shot("list", true);
      await section.getByRole("button", { name: "切换到网格" }).click();
      await expect(section.locator(".works-gallery.is-grid").first()).toBeVisible();
      await shot("grid", true);
      await page.setViewportSize({ width, height });
      await open.click();
      const dialog = page.getByRole("dialog", { name: "作品详情" });
      await expect(dialog.locator(".work-stage-image img")).toBeVisible();
      await shot("detail");
      await dialog.getByRole("button", { name: "更多操作" }).click();
      await dialog.getByRole("button", { name: "选择预览封面" }).click();
      const picker = page.getByRole("dialog", { name: "选择预览封面" });
      await expect(picker.locator("img")).toHaveCount(4);
      await shot("cover");
      const box = (await picker.boundingBox())!;
      expect(box.x + box.width / 2).toBeCloseTo(width / 2, 0);
      if (width === 390) expect(box.y + box.height).toBeCloseTo(height, 0);
      await picker.getByRole("button", { name: "推荐取景" }).click();
      await dialog.getByRole("button", { name: "继续创作" }).click();
      await dialog.getByRole("button", { name: "创作历史" }).click();
      await expect(dialog.getByRole("group", { name: "编辑版本谱系" }).getByRole("button")).toHaveCount(4);
      await shot("studio");
    });
  }
}
