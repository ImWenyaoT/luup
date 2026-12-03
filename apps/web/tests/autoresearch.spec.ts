import { expect, test } from "@playwright/test";

test("打开聊天模板，选择建议并连续追问", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "从哪里开始？" })).toBeVisible();
  await page.getByRole("button", { name: "编程", exact: true }).click();
  await page.getByRole("heading", { name: "读懂一段代码" }).click();
  const input = page.getByRole("textbox", { name: "消息" });
  await expect(input).toContainText("请用一个例子");
  await input.press("Enter");
  await expect(page.getByText(/本地预览已收到第 1 条消息/)).toBeVisible();
  await input.fill("接着讲");
  await input.press("Enter");
  await expect(page.getByText(/本地预览已收到第 2 条消息/)).toBeVisible();
});

test("旧书签打开相同的聊天首页", async ({ page }) => {
  await page.goto("/autoresearch");
  await expect(page.getByRole("textbox", { name: "消息" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "从哪里开始？" })).toBeVisible();
});

test("对话标签隔离草稿和消息，命令面板可以切回对话", async ({ page }) => {
  await page.goto("/");
  const input = page.getByRole("textbox", { name: "消息" });
  await input.fill("稍后继续");
  await page.getByRole("button", { name: "新建对话", exact: true }).click();
  await expect(input).toHaveText("");
  await input.fill("第二个话题");
  await input.press("Enter");
  await expect(page.getByText(/本地预览已收到第 1 条消息/)).toBeVisible();
  await page.getByRole("tab", { name: "新对话", exact: true }).click();
  await expect(input).toHaveText("稍后继续");
  await page.getByRole("button", { name: "搜索对话和命令", exact: true }).click();
  const palette = page.getByRole("dialog", { name: "搜索对话和命令" });
  await palette.getByText("第二个话题", { exact: true }).click();
  await expect(page.getByText(/本地预览已收到第 1 条消息/)).toBeVisible();
});

test("从自然语言研究请求选择问题并看到研究结果", async ({ page }) => {
  await page.goto("/");
  const input = page.getByRole("textbox", { name: "消息" });
  await input.fill("帮我研究一下");
  await input.press("Enter");
  await page.getByRole("button", { name: "Zero-DCE 训练需要成对的参考图像吗？" }).click();
  await expect(page.getByText(/本次没有获取外部证据/)).toBeVisible();
  await page.getByRole("button", { name: "研究过程" }).click();
  await expect(page.getByText(/独立审查完成/)).toBeVisible();
});
