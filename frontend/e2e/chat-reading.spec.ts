import { readFile } from "node:fs/promises";
import { strFromU8, unzipSync } from "fflate";
import { expect, seedFirstRunDone, test, type Page } from "./test-fixtures";

const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");

for (const width of [1280, 390]) {
  async function prepare(page: Page, baseURL?: string) {
    await page.setViewportSize({ width, height: 800 });
    await page.emulateMedia({ colorScheme: width === 390 ? "dark" : "light", reducedMotion: "reduce" });
    const email = "reading@local.test";
    await seedFirstRunDone(page, email);
    if (width === 390) await page.addInitScript(account => localStorage.setItem("tuantuan-home-theme:" + account, "dark"), email);
    const time = "2026-10-17T00:00:00Z";
    const agent = {
      status: "done", events: [], rounds: 1, provider: "test", platform: "test",
      answer_context: { input_tokens: 900, context_limit: 1000, history_count: 2, memory_ids: [7] }
    };
    const responses: Record<string, unknown> = {
      "/auth/me": { session_id: "reading-fixture", expires_at: 2100000000, user: { id: 1, email, display_name: "测试读者", has_avatar: false } },
      "/system/database-status": { status: "ready", schema_version: 31, required_schema_version: 31 },
      "/conversations": [{ id: 1, title: "阅读测试", status: "active", summary: "", message_count: 4, task_status: "active", updated_at: time }],
      "/chat/messages": [
        { id: 1, role: "user", content: "规划行程", created_at: time },
        { id: 2, role: "assistant", content: "第一天步行游览。\n\n".repeat(24), created_at: time },
        { id: 3, role: "user", content: "补充预算", created_at: time },
        { id: 4, role: "assistant", created_at: time, payload: { agent },
          content: '## 行程预算\n\n人均五百元。\n\n| 项目 | 预算 |\n| --- | --- |\n| 住宿 | 300 元 |\n\n~~~choices\n{"title":"接下来可以","items":["拆分交通费","列出住宿预算"]}\n~~~' }
      ],
      "/memory": { enabled: true, items: [{ id: 7, summary: "喜欢步行" }, { id: 8, summary: "无关记忆" }] },
      "/agent/runs/current": { run: null },
      "/presentations": { jobs: [], next_cursor: null },
      "/document-reviews": { jobs: [] },
      "/agent/capabilities": { configured: true, active_model_name: "example-model", tools: [], web_research: { enabled: false } },
      "/attachments/config": { storage: "local", vision_enabled: false, checks: [] }
    };
    await page.route(baseURL + "/**", route => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/" || path.startsWith("/assets/") || /\.[a-z0-9]+$/i.test(path)) return route.continue();
      return path in responses ? route.fulfill({ json: responses[path] }) : route.fulfill({ status: 404, json: {} });
    });
    return { responses, agent, time };
  }

  test("首条短消息等待回复时占满阅读列 " + width, async ({ page, baseURL }) => {
    const { responses } = await prepare(page, baseURL);
    responses["/chat/messages"] = [];
    // 保持请求待处理，测量首条回复出现前的布局。
    await page.route(baseURL + "/ag-ui", () => {});
    await page.goto("/#/chat/1");
    const input = page.getByLabel("输入消息", { exact: true });
    await input.fill("规划行程");
    await input.press("Enter");
    await expect(page.locator(".message.user")).toBeVisible();
    await expect(page.locator(".message.assistant")).toBeVisible();
    const thread = page.locator(".chat-thread");
    const available = await thread.evaluate(node => {
      const style = getComputedStyle(node);
      return node.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    });
    const column = await thread.locator(".chat-thread-content").evaluate(node => node.clientWidth);
    expect(column).toBeCloseTo(Math.min(available, 800), 0);
    const user = (await thread.locator(".message.user").boundingBox())!;
    const assistant = (await thread.locator(".message.assistant").boundingBox())!;
    expect(user.x + user.width - assistant.x).toBeCloseTo(column, 0);
  });

  test("长对话按需排版、刷新定位和查找 " + width, async ({ page, baseURL }) => {
    const { responses, time } = await prepare(page, baseURL);
    responses["/chat/messages"] = Array.from({ length: 60 }, (_, index) => ({
      id: index + 1, created_at: time, role: index % 2 ? "assistant" : "user",
      content: index % 2 ? "## 景点编号 " + (index + 1) + "\n\n" + "预留一小时散步。\n\n".repeat(9) + "~~~js\nlet price = 10;\n~~~" : "规划第 " + index + " 天"
    }));
    await page.goto("/#/chat/1");
    const thread = page.locator(".chat-thread");
    for (let count = 24; count <= 60; count += 12) {
      await thread.locator(".load-history-button").click();
      await expect(thread.locator(".chat-thread-content")).toHaveAttribute("data-message-count", String(count));
      if (count === 24) await expect(thread.locator(".message")).toHaveCount(count);
      if (count > 24) await expect.poll(() => thread.locator(".message").count()).toBeLessThan(30);
    }
    await expect.poll(() => thread.locator(".history-text").count()).toBeGreaterThan(0);
    const target = thread.locator('[data-message-id="15"]');
    await page.keyboard.press("Control+f");
    await page.getByLabel("在当前对话中查找").fill("规划第 14 天");
    await expect(target).toBeInViewport();
    await page.keyboard.press("Escape");
    await expect(target).toBeInViewport();
    await expect(thread.locator('[data-message-id="16"] .chat-code-block')).toHaveCount(1);
    await page.reload();
    await expect(thread.locator(".chat-thread-content")).toHaveAttribute("data-message-count", "60");
    await expect.poll(() => thread.locator(".message").count()).toBeLessThan(30);
    await expect(target).toBeInViewport();
    await page.keyboard.press("Control+f");
    await page.getByLabel("在当前对话中查找").fill("景点编号 52");
    await expect(thread.locator('[data-message-id="52"]')).toBeInViewport();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "回到最新", exact: true }).click();
    await expect(thread.locator('[data-message-id="60"]')).toBeInViewport();
  });

  test("跨页命令、编辑选区和清除恢复记录 " + width, async ({ page, baseURL }) => {
    const { responses } = await prepare(page, baseURL);
    responses["/library/sources"] = [{ id: 1, title: "沿湖路线.pdf" }];
    responses["/extensions"] = {
      extensions: [
        { kind: "skill", id: "travel", name: "行程助手", enabled: true },
        { kind: "skill", id: "disabled", name: "未启用技能", enabled: false }
      ], connections: [], execution: { available: true, reason: "" }
    };
    await page.goto("/#/chat/1");
    const input = page.getByLabel("输入消息", { exact: true });
    await input.fill("保留这个草稿");
    const search = page.getByRole("button", { name: "全局搜索", exact: true });
    await expect(search).toHaveCount(1);
    await expect(page.getByRole("button", { name: "快捷命令", exact: true })).toHaveCount(0);
    await search.click();
    const dialog = page.getByRole("dialog", { name: "全局搜索" });
    await expect(dialog.getByRole("region", { name: "当前对话" })).toBeVisible();
    await expect(dialog.getByRole("region", { name: "快捷操作" })).toBeVisible();
    const keyword = dialog.getByRole("textbox", { name: "关键词" });
    await expect(keyword).toBeFocused();
    await keyword.fill("打开对话笔记");
    await keyword.press("Enter");
    const note = page.locator("aside.desk textarea");
    await note.fill("西湖散步路线");
    await note.press("Home");
    await note.press("ArrowRight");
    await page.keyboard.press("Control+k");
    await keyword.fill("打开我的作品");
    await keyword.press("ArrowDown");
    await expect(page.getByRole("button", { name: /打开我的作品/ })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/#\/works/);
    await page.reload();
    await expect(page.getByLabel("全局搜索").first()).toBeVisible();
    await page.keyboard.press("Control+k");
    await expect(keyword).toBeFocused();
    const type = page.getByLabel("搜索类型");
    await type.selectOption("skill");
    await expect(page.getByRole("button", { name: /行程助手/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /未启用技能/ })).toHaveCount(0);
    await type.selectOption("");
    await keyword.fill("沿湖");
    await expect(page.getByRole("button", { name: /沿湖路线.pdf/ })).toBeVisible();
    await expect(page.getByText("部分内容暂时无法搜索。")).toBeVisible();
    await keyword.fill("");
    await page.getByRole("button", { name: /阅读测试 继续/ }).click();
    await expect(note).toHaveValue("西湖散步路线");
    await expect.poll(() => note.evaluate((el: HTMLTextAreaElement) => el.selectionStart)).toBe(1);
    await page.getByLabel("返回对话").click();
    await expect(input).toHaveValue("保留这个草稿");
    await page.keyboard.press("Control+k");
    await keyword.fill("清除工作状态恢复记录");
    await keyword.press("Enter");
    await expect(keyword).toHaveCount(0);
    await page.reload();
    await expect(page.locator("aside.desk")).toHaveCount(0);
    await expect(input).toHaveValue("保留这个草稿");
  });

  test("聊天阅读、追问与导航 " + width, async ({ page, baseURL }) => {
    const { agent, responses, time } = await prepare(page, baseURL);
    const branch = { id: 2, title: "阅读测试 · 分支", status: "active", message_count: 0, updated_at: time };
    await page.route(baseURL + "/conversations/1/fork", route => {
      expect(route.request().postDataJSON().before_message_id).toBe(3);
      responses["/conversations"] = [...responses["/conversations"] as object[], branch];
      return route.fulfill({ json: branch });
    });
    await page.route(baseURL + "/ag-ui", route => {
      const { threadId, runId } = route.request().postDataJSON();
      const userMessage = { id: 5, role: "user", content: "补充预算", created_at: time };
      const assistantMessage = { id: 6, role: "assistant", content: "新预算方案", payload: { agent }, created_at: time };
      const events = [
        { type: "RUN_STARTED", threadId, runId },
        { type: "STATE_SNAPSHOT", snapshot: { tuantuan: { status: "done", userMessage, assistantMessage } } },
        { type: "RUN_FINISHED", threadId, runId }
      ];
      return route.fulfill({ contentType: "text/event-stream", body: events.map(item => "data: " + JSON.stringify(item) + "\n\n").join("") });
    });
    await page.goto("/#/chat/1");
    const followUp = page.getByRole("button", { name: "拆分交通费" });
    await expect(followUp).toBeVisible();
    expect(await followUp.evaluate(node => node.clientWidth < node.parentElement!.clientWidth)).toBe(true);
    if (width === 1280) await expect(page.getByLabel("打开对话导航")).toBeHidden();
    await page.locator(".chat-table-wrap").hover();
    const expand = page.getByRole("button", { name: "全屏查看" });
    await expand.click();
    await page.getByRole("dialog", { name: "表格预览" }).getByLabel("排序：预算").click();
    await page.keyboard.press("Escape");
    await expect(expand).toBeFocused();
    const input = page.getByLabel("输入消息", { exact: true });
    await input.fill("@规划");
    await page.locator(".reference-menu button").first().click();
    await expect(input).toHaveValue("> 规划行程\n\n");
    await page.getByLabel("展开编辑器").click();
    await expect(page.locator(".chat-composer")).toHaveAttribute("data-expanded", "true");
    await page.getByLabel("收起编辑器").click();
    await input.fill("");
    await expect.poll(() => input.evaluate(node => node.clientHeight)).toBeLessThan(100);
    await followUp.click();
    await expect(page.getByLabel("输入消息", { exact: true })).toHaveValue("拆分交通费");
    await expect(page.locator("html")).toHaveAttribute("data-theme", width === 390 ? "dark" : "light");
    await page.getByLabel("查看回答上下文").click();
    await expect(page.getByRole("progressbar", { name: "上下文占用" })).toHaveAttribute("value", "90");
    await page.getByText("相关记忆 · 1 条").click();
    await expect(page.getByText("喜欢步行")).toBeVisible();
    await expect(page.getByText("无关记忆")).toHaveCount(0);
    await page.getByText("暂停此条").click();
    await expect(page.getByText("恢复使用")).toBeVisible();
    await page.getByRole("tab", { name: "管理", exact: true }).click();
    await page.getByRole("button", { name: "固定", exact: true }).first().click();
    await expect(page.getByRole("button", { name: "已固定" })).toBeVisible();
    await page.getByLabel("压缩历史", { exact: true }).check();
    await page.getByLabel("暂停注入记忆和个人规则").check();
    await expect(page.getByLabel("已调整上下文")).toHaveCount(1);
    await page.getByText("恢复默认", { exact: true }).click();
    await expect(page.getByLabel("已调整上下文")).toHaveCount(0);
    await page.keyboard.press("Escape");
    const thread = page.locator(".chat-thread");
    const before = await thread.evaluate(el => el.scrollTop);
    await page.getByLabel("沉浸阅读", { exact: true }).last().click();
    const reader = page.getByRole("dialog", { name: "沉浸阅读" });
    await expect(reader.getByText("行程预算")).toBeVisible();
    await expect(reader.getByRole("cell")).toHaveCount(2);
    await expect(reader.getByRole("cell").first()).toHaveCSS("font-size", "18px");
    await reader.getByLabel("增大字号").click();
    await expect(reader.getByRole("cell").first()).toHaveCSS("font-size", "20px");
    await expect(reader.getByRole("columnheader").first()).toHaveCSS("font-size", "20px");
    await expect(reader.locator(".message-markdown")).toHaveCSS("font-size", "20px");
    await reader.getByLabel("文章大纲").click();
    await expect(reader.getByRole("button", { name: "行程预算" })).toBeVisible();
    await reader.getByLabel("阅读设置").click();
    await reader.getByLabel("纸张").selectOption("warm");
    await expect(reader).toHaveAttribute("data-paper", "warm");
    await reader.getByLabel("收起阅读面板").click();
    await reader.getByText("人均五百元。").evaluate(node => window.getSelection()!.selectAllChildren(node));
    await reader.getByRole("article").dispatchEvent("mouseup");
    await reader.getByText("收藏选中").click();
    await expect(reader.locator(".reader-panel")).toContainText("人均五百元。");
    await page.keyboard.press("Escape");
    await expect(reader).toBeHidden();
    await expect.poll(() => thread.evaluate(el => el.scrollTop)).toBe(before);
    if (width === 390) await page.getByLabel("打开对话导航").click();
    if (width === 1280) {
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await page.locator(".chat-outline-tick").first().hover();
      await expect(page.locator(".turn-preview")).toHaveText("规划行程");
      await page.emulateMedia({ reducedMotion: "reduce" });
    }
    const firstTurn = page.getByRole("button", { name: "规划行程", exact: true });
    expect(await firstTurn.evaluate(node => getComputedStyle(node, "::after").width)).toBe("7px");
    const menu = width === 390 ? page.getByRole("dialog", { name: "对话导航" }) : page.getByRole("navigation", { name: "对话导航" });
    await menu.getByLabel("收藏：规划行程", { exact: true }).click();
    await menu.getByLabel("对话历程分组").selectOption("star");
    await expect(menu.getByRole("button", { name: "补充预算", exact: true })).toHaveCount(0);
    await firstTurn.click();
    if (width === 1280) {
      await page.mouse.move(2, 2);
      await expect(page.locator(".message.user").first()).toBeFocused();
      await expect(page.locator(".chat-outline-panel")).toHaveCSS("opacity", "0");
    }
    await expect.poll(() => thread.evaluate(el => el.scrollTop)).toBeLessThan(before);
    await expect(page.getByRole("dialog", { name: "对话导航" })).toBeHidden();
    await page.getByRole("button", { name: "回到原处" }).click();
    await expect.poll(() => thread.evaluate(el => el.scrollTop)).toBe(before);
    const openLong = page.getByLabel("沉浸阅读", { exact: true }).first();
    await page.locator(".message.assistant .message-footer-tools").first().hover();
    await openLong.click();
    await expect(reader).toHaveAttribute("data-paper", "warm");
    await expect(reader.getByRole("article")).toHaveCSS("font-size", "20px");
    await reader.getByLabel("阅读设置").click();
    await reader.getByText("恢复默认排版").click();
    await expect(reader).toHaveAttribute("data-paper", "auto");
    await reader.getByLabel("收起阅读面板").click();
    const article = reader.getByRole("article");
    await article.evaluate(el => { el.scrollTop = 320; });
    await expect.poll(() => article.evaluate(el => el.scrollTop)).toBe(320);
    await page.keyboard.press("Escape");
    await expect(reader).toBeHidden();
    await openLong.focus();
    await openLong.press("Enter");
    await expect.poll(() => article.evaluate(el => el.scrollTop)).toBe(320);
    await page.keyboard.press("Escape");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.locator(".message.assistant .message-footer-tools").last().hover();
    await page.getByLabel("重新生成回答").last().click();
    await expect(page.getByText("新预算方案")).toBeVisible();
    await page.getByRole("button", { name: "对比", exact: true }).click();
    const versions = page.getByRole("dialog", { name: "回答版本" });
    await expect(versions).toContainText("人均五百元");
    await expect(versions).toContainText("新预算方案");
    await expect(versions.getByText("当前", { exact: true })).toBeVisible();
    const colors = await versions.locator(".message-markdown").first().evaluate(node =>
      [getComputedStyle(node).color, getComputedStyle(node.closest('[role="dialog"]')!).color]);
    expect(colors[0]).toBe(colors[1]);
    await versions.getByText("在此版本继续").first().click();
    await expect(page.getByText("人均五百元。")).toBeVisible();
  });

  test("输入框流光、快捷调回与拖放 " + width, async ({ page, baseURL }) => {
    await prepare(page, baseURL);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.goto("/#/chat/1");
    const input = page.getByLabel("输入消息", { exact: true });
    const form = page.locator(".creation-entry-form");
    const glow = () => form.evaluate(el => {
      const css = getComputedStyle(el, "::before");
      return [css.animationName, css.animationDuration];
    });
    await expect(page.getByRole("button", { name: "重命名对话：阅读测试" })).toBeVisible();
    const header = page.getByLabel("对话操作栏");
    expect(await header.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await expect(page.getByRole("group", { name: "技能与外部工具" })).toHaveCount(0);
    await input.fill("/");
    const slashMenu = page.getByRole("listbox", { name: "快捷指令" });
    await expect(slashMenu.getByRole("option", { name: /行程助手/ })).toBeVisible();
    await expect(slashMenu.getByRole("option", { name: /未启用技能/ })).toHaveCount(0);
    await input.fill("");
    await input.press("ArrowUp");
    await expect(input).toHaveValue("补充预算");
    expect(await glow()).toEqual(["creation-border-glow", "6s"]);
    await input.fill("第一行\n第二行\n第三行\n第四行\n第五行");
    await expect.poll(() => input.evaluate(el => el.clientHeight)).toBeGreaterThan(100);
    await input.fill("");
    await expect.poll(() => input.evaluate(el => el.clientHeight)).toBeLessThan(100);
    const dataTransfer = await page.evaluateHandle(() => {
      const payload = new DataTransfer();
      payload.items.add(new File(["内容"], "笔记.txt", { type: "text/plain" }));
      return payload;
    });
    await input.dispatchEvent("dragenter", { dataTransfer });
    await expect(page.getByText("松开添加图片或文档")).toBeVisible();
    const bounds = (await form.boundingBox())!;
    const hint = (await form.getByText("松开添加图片或文档").boundingBox())!;
    expect(hint.y + hint.height).toBeLessThanOrEqual(bounds.y + bounds.height);
    await input.dispatchEvent("dragleave", { relatedTarget: await form.elementHandle() });
    await expect(page.getByText("松开添加图片或文档")).toBeVisible();
    await form.dispatchEvent("dragleave");
    await expect(page.getByText("松开添加图片或文档")).toBeHidden();
    await page.emulateMedia({ reducedMotion: "reduce" });
    // 全局减少动效样式会指定 .01ms 时长，验证伪元素没有运行流光。
    await expect.poll(async () => (await glow())[0]).toBe("none");
    expect(await form.evaluate(el => el.getAnimations({ subtree: true }).some(
      animation => animation instanceof CSSAnimation && animation.animationName === "creation-border-glow"
    ))).toBe(false);
  });

  test("AI 选段修改、逐段接受和审阅历史 " + width, async ({ page, baseURL }) => {
    const { agent, time } = await prepare(page, baseURL);
    await page.route(baseURL + "/ag-ui", route => {
      const { threadId, runId, messages } = route.request().postDataJSON();
      const content = messages.at(-1).content;
      expect(content).toContain("原句甲\n\n原句乙");
      expect(content).not.toContain("不发送");
      const userMessage = { id: 5, role: "user", content, created_at: time };
      const assistantMessage = { id: 6, role: "assistant", content: "新句甲\n\n新句乙", payload: { agent }, created_at: time };
      const events = [
        { type: "RUN_STARTED", threadId, runId },
        { type: "STATE_SNAPSHOT", snapshot: { tuantuan: { status: "done", userMessage, assistantMessage } } },
        { type: "RUN_FINISHED", threadId, runId }
      ];
      return route.fulfill({ contentType: "text/event-stream", body: events.map(event => "data: " + JSON.stringify(event) + "\n\n").join("") });
    });
    await page.goto("/#/chat/1");
    await page.getByRole("button", { name: "对话工作台" }).click();
    const desk = page.locator("aside.desk");
    const button = (name: string) => desk.getByRole("button", { name, exact: true });
    const original = "# 不发送\n\n原句甲\n\n原句甲\n\n原句乙\n\n保留末段";
    const source = desk.getByRole("textbox", { name: "工作台正文" });
    await source.fill(original);
    await desk.getByRole("tab", { name: "富文本" }).click();
    const rich = desk.getByRole("textbox", { name: "富文本正文" });
    await rich.getByText("原句甲").last().click();
    await page.keyboard.press("Home");
    await page.keyboard.press("Shift+ArrowDown");
    await page.keyboard.press("Shift+End");
    await button("润色").click();
    await expect(button("接受")).toHaveCount(2);
    await expect(desk.locator("del").first()).toContainText("原");
    await expect(desk.locator("ins").first()).toContainText("新");
    await button("接受").first().click();
    await button("拒绝").last().click();
    await expect(rich.getByText("新句甲")).toBeVisible();
    await expect(rich.getByText("原句乙")).toBeVisible();
    await button("撤销审阅").click();
    await expect(button("接受")).toHaveCount(2);
    await button("重做审阅").click();
    await desk.getByRole("tab", { name: "源码" }).click();
    await expect(source).toHaveValue("# 不发送\n\n原句甲\n\n新句甲\n\n原句乙\n\n保留末段");
    await source.press("Control+z");
    await button("应用").click();
    await expect(source).toHaveValue("# 不发送\n\n原句甲\n\n新句甲\n\n新句乙\n\n保留末段");
    await expect(button("重做审阅")).toBeDisabled();
  });

  test("多标签、富文本与章节导航 " + width, async ({ page, baseURL }) => {
    await prepare(page, baseURL);
    await page.goto("/#/chat/1");
    await page.getByRole("button", { name: "对话工作台" }).click();
    const desk = page.locator("aside.desk");
    const source = desk.getByRole("textbox", { name: "工作台正文" });
    const tabs = desk.getByRole("tablist", { name: "打开的内容" });
    const button = (name: string) => desk.getByRole("button", { name, exact: true });
    const mode = (name: string) => desk.getByRole("tab", { name, exact: true });
    const body = "# 预算\n\n西湖游船\n\n## 费用\n\n- 交通\n- 住宿\n\n~~~js\n# 忽略\n~~~\n\n## 费用\n\n| 项目 | 金额 |\n| --- | --- |\n| 餐饮 | 200 |";
    await source.fill(body);
    await button("文档大纲").click();
    const outline = desk.getByRole("navigation", { name: "章节导航" });
    await expect(outline.getByRole("button", { name: "费用" })).toHaveCount(2);
    await expect(outline).not.toContainText("忽略");
    await outline.getByRole("button", { name: "费用" }).last().click();
    expect(await source.evaluate(el => (el as HTMLTextAreaElement).selectionStart)).toBe(body.lastIndexOf("## 费用"));
    if (await outline.isVisible()) await button("收起大纲").click();
    await mode("富文本").click();
    const rich = desk.getByRole("textbox", { name: "富文本正文" });
    await expect(rich.getByRole("heading", { name: "预算" })).toBeVisible();
    await expect(rich.getByRole("table")).toContainText("餐饮");
    await rich.getByText("西湖游船").click();
    await page.keyboard.press("Home");
    await page.keyboard.press("Shift+End");
    await button("加粗").click();
    await expect(rich.locator("strong")).toHaveText("西湖游船");
    await button("撤销").click();
    await expect(rich.locator("strong")).toHaveCount(0);
    await button("重做").click();
    await expect(rich.locator("strong")).toHaveText("西湖游船");
    await button("打开内容").click();
    await button("对话笔记").click();
    await source.fill("独立笔记");
    await expect(tabs.getByRole("tab")).toHaveCount(2);
    await tabs.getByRole("tab").first().click();
    await expect(rich.locator("strong")).toHaveText("西湖游船");
    await button("文档大纲").click();
    await outline.getByRole("button", { name: "费用" }).last().click();
    await expect(rich.getByRole("heading", { name: "费用" }).last()).toBeInViewport();
    if (await outline.isVisible()) await button("收起大纲").click();
    await mode("源码").click();
    await expect(source).toHaveValue(/\*\*西湖游船\*\*/);
    await expect(source).toHaveValue(/餐饮/);
    await button("打开内容").click();
    await button("对话笔记").click();
    await expect(tabs.getByRole("tab")).toHaveCount(2);
    await expect(source).toHaveValue("独立笔记");
    await tabs.getByRole("tab").last().press("Delete");
    await expect(tabs.getByRole("tab")).toHaveCount(1);
    await expect(source).toHaveValue(/西湖游船/);
    await button("打开内容").click();
    await button("对话笔记").click();
    await expect(source).toHaveValue("独立笔记");
    await expect(desk).toBeVisible();
    expect(await desk.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  });

  test("工作台分屏、草稿与导出 " + width, async ({ page, baseURL }) => {
    await prepare(page, baseURL);
    await page.goto("/#/chat/1");
    const input = page.getByLabel("输入消息", { exact: true });
    const desk = page.locator("aside.desk");
    const openDesk = page.getByRole("button", { name: "对话工作台" });
    await openDesk.click();
    const editor = desk.getByLabel("工作台正文");
    await expect(editor).toHaveValue(/人均五百元/);
    await expect(editor).not.toHaveValue(/choices/);
    if (width === 1280) {
      const splitter = desk.getByRole("separator");
      await splitter.press("ArrowLeft");
      await expect(splitter).toHaveAttribute("aria-valuenow", "51");
      const box = (await splitter.boundingBox())!;
      await page.mouse.move(box.x + 5, box.y + 150);
      await page.mouse.down();
      await page.mouse.move(box.x - 36, box.y + 150);
      await page.mouse.up();
      expect(Number(await splitter.getAttribute("aria-valuenow"))).toBeGreaterThan(51);
      await expect(page.locator(".creation-entry-form")).toBeVisible();
      await desk.getByLabel("全屏工作台").click();
      await expect(input).toBeHidden();
      await page.keyboard.press("Escape");
      await expect(input).toBeVisible();
    }
    if (width === 390) {
      await expect(input).toBeHidden();
      await expect(desk.getByRole("separator")).toHaveCount(0);
    }
    await editor.fill("## 旅行笔记\n\n第一版");
    await editor.press("Control+s");
    await editor.fill("第二版");
    await desk.getByLabel("版本记录").click();
    await desk.getByRole("button", { name: /第一版/ }).click();
    await desk.getByRole("tab", { name: "预览" }).click();
    await expect(desk.getByRole("heading", { name: "旅行笔记" })).toBeVisible();
    await desk.getByLabel("返回对话").click();
    await expect(openDesk).toBeFocused();
    await page.reload();
    await openDesk.click();
    await expect(desk.getByRole("heading", { name: "旅行笔记" })).toBeVisible();
    await desk.getByRole("tab", { name: "源码" }).click();
    await expect(editor).toHaveValue("## 旅行笔记\n\n第一版");
    await desk.getByLabel("返回对话").click();
    await page.locator(".chat-main .chat-table-wrap").hover();
    await page.getByLabel("编辑表格").click();
    await desk.getByLabel("第 2 行第 2 列").fill("260 元");
    const download = page.waitForEvent("download");
    await desk.getByRole("button", { name: "导出副本" }).click();
    expect((await download).suggestedFilename()).toBe("表格.csv");
    await desk.getByLabel("返回对话").click();
    await expect(page.locator(".chat-main table")).toContainText("300 元");
  });

  test("工作台代码预览与生成图片 " + width, async ({ page, baseURL }) => {
    const { agent, responses, time } = await prepare(page, baseURL);
    const asset = { id: "drawing", kind: "image", origin: "generated", original_filename: "示例.png", parse_status: "parsed", width: 2, height: 2 };
    responses["/chat/messages"] = [
      { id: 1, role: "user", content: "整理成果", created_at: time },
      { id: 2, role: "assistant", content: "~~~html\n<h1>浏览路线</h1>\n~~~", created_at: time },
      { id: 3, role: "user", content: "生成图片", created_at: time },
      { id: 4, role: "assistant", content: "生成成功", payload: { agent: { ...agent, assets: [asset] } }, created_at: time }
    ];
    await page.route("**/chat-assets/drawing/file", route => route.fulfill({ body: image, contentType: "image/png" }));
    await page.goto("/#/chat/1");
    const desk = page.locator("aside.desk");
    const editor = desk.getByLabel("工作台正文");
    await page.locator(".chat-code-block").hover();
    await page.getByLabel("分屏编辑代码").click();
    await editor.fill("<h2>修改后的路线</h2>");
    await desk.getByRole("tab", { name: "预览" }).click();
    await expect(desk.frameLocator("iframe").getByRole("heading")).toHaveText("修改后的路线");
    await desk.getByLabel("返回对话").click();
    await page.locator(".message.assistant .message-footer-tools").last().hover();
    await page.getByLabel("分屏查看图片 1").click();
    await expect(desk.getByAltText("正在编辑的图片")).toBeVisible();
    await desk.getByLabel("返回对话").click();
  });

  test("多文件联动、脚本隔离与项目恢复 " + width, async ({ page, baseURL }) => {
    const { responses, time } = await prepare(page, baseURL);
    responses["/chat/messages"] = [
      { id: 1, role: "user", content: "制作网页", created_at: time },
      { id: 2, role: "assistant", content: '~~~html\n<link rel="stylesheet" href="./site.css"><h1>原始标题</h1><script src="app.js"></script>\n~~~', created_at: time }
    ];
    await page.goto("/#/chat/1");
    const desk = page.locator("aside.desk");
    const open = async () => {
      await page.locator(".chat-code-block").hover();
      await page.getByLabel("分屏编辑代码").click();
    };
    await open();
    const button = (name: string) => desk.getByRole("button", { name, exact: true });
    const editor = desk.getByRole("textbox", { name: "工作台正文" });
    const add = async (name: string, source: string) => {
      await button("新建文件").click();
      await desk.getByLabel("文件名").fill(name);
      await desk.getByLabel("文件名").press("Enter");
      await editor.click();
      await page.keyboard.insertText(source);
    };
    await desk.getByRole("tab", { name: "联动" }).click();
    await add("site.css", "h1 {color: red}");
    const heading = desk.frameLocator("iframe:visible").getByRole("heading");
    await expect(heading).toHaveCSS("color", "rgb(255, 0, 0)");
    await add("app.js", 'document.querySelector("h1").textContent="已运行";\nthrow Error("演示错误")');
    await expect(heading).toHaveText("原始标题");
    await button("运行 JS").click();
    await expect(heading).toHaveText("已运行");
    await expect(desk.locator("iframe:visible")).toHaveAttribute("sandbox", "allow-scripts");
    await desk.getByRole("button", { name: /app.js:2/ }).click();
    await expect(desk.getByRole("textbox", { name: "修改要求" })).toHaveValue(/演示错误/);
    await button("停止 JS").click();
    await expect(heading).toHaveText("原始标题");
    await button("重命名文件").click();
    await desk.getByLabel("文件名").fill("site.css");
    await button("确定").click();
    await expect(desk.getByText("文件名已存在")).toBeVisible();
    await desk.getByLabel("文件名").fill("main.js");
    await button("确定").click();
    const download = page.waitForEvent("download");
    await button("下载项目 ZIP").click();
    const archive = await download;
    expect(archive.suggestedFilename()).toBe("项目.zip");
    const files = unzipSync(await readFile(await archive.path()));
    expect(strFromU8(files["main.js"])).toContain("演示错误");
    expect(strFromU8(files["site.css"])).toContain("color: red");
    await page.reload();
    await expect(button("main.js")).toHaveAttribute("aria-pressed", "true");
    await expect(editor).toContainText("演示错误");
    await button("删除文件").click();
    await button("确认删除").click();
    await expect(button("main.js")).toHaveCount(0);
    await expect(button("删除文件")).toBeDisabled();
  });

  test("命令面板、多选引用、密度与标签恢复 " + width, async ({ page, baseURL }) => {
    await prepare(page, baseURL);
    await page.goto("/#/chat/1");
    const input = page.getByLabel("输入消息", { exact: true });
    await input.fill("原草稿");
    await page.keyboard.press("Control+k");
    const dialog = page.locator(".chat-commands");
    await dialog.getByText(/多选消息/).click();
    await dialog.getByText("补充预算").click();
    await dialog.getByText("规划行程").click();
    await dialog.getByText("引用到输入框").click();
    await expect(input).toHaveValue(/原草稿[\s\S]*规划行程[\s\S]*补充预算/);
    await page.keyboard.press("Control+k");
    await dialog.getByText("切换为紧凑布局").click();
    await expect(page.locator(".chat-workspace.is-page")).toHaveAttribute("data-spacing", "compact");
    await page.getByRole("button", { name: "对话工作台" }).click();
    const desk = page.locator("aside.desk");
    await desk.getByLabel("打开内容", { exact: true }).click();
    await desk.getByRole("button", { name: "对话笔记", exact: true }).click();
    await desk.getByRole("textbox", { name: "工作台正文" }).fill("已保存的笔记");
    const tabs = desk.getByRole("tablist", { name: "打开的内容" });
    await tabs.getByRole("tab").last().press("Alt+ArrowLeft");
    await expect(tabs.getByRole("tab").first()).toHaveText("对话笔记");
    await desk.getByLabel("固定标签 对话笔记").click();
    await expect(desk.getByLabel("关闭标签 对话笔记")).toHaveCount(0);
    await desk.getByLabel("固定标签 对话笔记").click();
    await desk.getByLabel("关闭标签 对话笔记").click();
    const search = page.getByRole("button", { name: "全局搜索", exact: true });
    await expect(search).toHaveCount(1);
    await search.click();
    await dialog.getByText(/恢复关闭的标签/).click();
    await expect(desk.getByRole("textbox", { name: "工作台正文" })).toHaveValue("已保存的笔记");
    await desk.getByLabel("返回对话").click();
    await page.keyboard.press("Control+f");
    await page.getByLabel("在当前对话中查找").fill("游览");
    await expect.poll(() => page.evaluate(() => CSS.highlights.get("tuantuan-search")?.size)).toBe(24);
  });

  test("项目目录、元素选取和沙箱控制台 " + width, async ({ page, baseURL }) => {
    const { responses, time } = await prepare(page, baseURL);
    responses["/chat/messages"] = [
      { id: 1, role: "user", content: "网页", created_at: time },
      { id: 2, role: "assistant", content: '~~~html filename=index.html\n<main>\n<h1 id="title">主页</h1>\n</main>\n<script src="lib/site.js"></script>\n~~~', created_at: time }
    ];
    await page.goto("/#/chat/1");
    await page.locator(".chat-code-block").hover();
    await page.getByLabel("分屏编辑代码").click();
    const desk = page.locator("aside.desk");
    const button = (name: string) => desk.getByRole("button", { name, exact: true });
    await button("项目文件树").click();
    await button("新建文件夹").click();
    await desk.getByLabel("文件夹名").fill("lib");
    await desk.getByLabel("文件夹名").press("Enter");
    await button("重命名目录 lib").click();
    await desk.getByLabel("文件夹名").fill("demo");
    await desk.getByLabel("文件夹名").press("Enter");
    await button("删除空目录 demo").click();
    await button("确认删除").click();
    await button("项目文件树").click();
    await button("新建文件夹").click();
    await desk.getByLabel("文件夹名").fill("lib");
    await desk.getByLabel("文件夹名").press("Enter");
    await button("在 lib/ 新建文件").click();
    await expect(desk.getByLabel("文件名")).toHaveValue("lib/");
    await desk.getByLabel("文件名").fill("lib/site.js");
    await desk.getByLabel("文件名").press("Enter");
    await desk.getByRole("textbox", { name: "工作台正文" }).click();
    await page.keyboard.insertText('console.warn("已载入项目");');
    await desk.getByRole("tab", { name: "联动" }).click();
    const divider = desk.getByRole("separator", { name: "调整代码预览比例" });
    await expect(divider).toHaveCSS("height", "7px");
    await divider.press("ArrowUp");
    await expect(divider).toHaveAttribute("aria-valuenow", "46");
    await button("运行 JS").click();
    await button("控制台").click();
    await expect(desk.locator(".studio-console")).toContainText("已载入项目");
    await button("清空控制台").click();
    await expect(desk.locator(".studio-console")).toContainText("暂无输出");
    await button("控制台").click();
    await button("选取页面元素").click();
    await desk.frameLocator("iframe:visible").getByRole("heading").click();
    await expect(desk.getByRole("textbox", { name: "修改要求" })).toHaveValue(/h1#title/);
    await expect(button("index.html")).toHaveAttribute("aria-pressed", "true");
    await expect(desk.locator("iframe:visible")).toHaveAttribute("sandbox", "");
    await expect(desk.getByRole("textbox", { name: "工作台正文" })).toContainText("主页");
  });

  test("工作台幻灯片逐页追问 " + width, async ({ page, baseURL }) => {
    const { responses } = await prepare(page, baseURL);
    const input = page.getByLabel("输入消息", { exact: true });
    responses["/presentations"] = { jobs: [{ id: "demo", conversation_id: 1, status: "succeeded", revision: 1, topic: "周末行程", page_count: 2,
      stage: "delivery_ready", confirmation_required: false, generation_available: true, cancel_requested: false }], next_cursor: null };
    responses["/jobs/demo/artifacts"] = { artifacts: ["P01.png", "P02.png", "weekend.pptx"].map((filename, i) =>
      ({ id: "a" + i, version: 1, filename, size: image.length, media_type: i === 2 ? "application/octet-stream" : "image/png" })) };
    await page.route("**/artifacts/*/versions/1/file", route => route.fulfill({ body: image, contentType: "image/png" }));
    await page.goto("/#/chat/1");
    const desk = page.locator("aside.desk");
    await page.getByRole("button", { name: "分屏查看", exact: true }).click();
    await desk.getByLabel("下一页").click();
    await expect(desk.getByAltText("第 2 页预览")).toBeVisible();
    await desk.getByText("针对本页追问").click();
    await expect(input).toHaveValue(/第 2 页/);
  });
}
