# @luup/desktop

Luup Autoresearch 的 Electron 壳（ADR-0014）。窗口加载与浏览器相同的 Next Web。Luup API 在本机私有端口启动 Eve，并在退出时关闭它。

## 开发

开发机需要 Node（版本见 `.nvmrc`）和 pnpm。在仓库根安装依赖：

```sh
pnpm install
```

启动桌面开发窗口时，Electron 会拉起 TypeScript API 和 Next.js，默认使用确定性预览。

```sh
pnpm run dev:desktop
```

若 API/Web 已在跑，可关掉自动拉起：

```sh
LUUP_DESKTOP_MANAGE_SERVICES=0 pnpm run dev:desktop
```

Live 模型：

```sh
LUUP_RUNTIME=live pnpm run dev:desktop
```

默认入口：`http://127.0.0.1:3000/`。

## 安全

- `contextIsolation` + 无 `nodeIntegration`
- preload 仅暴露 `window.luupDesktop`（版本 / entry / apiOrigin / openExternal）
- 外链与新窗口走系统浏览器

## 打包

仓库根的 `pnpm build:desktop` 将 Eve 的 Nitro 服务、Luup API 和静态前端一起打入安装包。桌面版将研究数据库和 Eve 工作流存放在应用用户数据目录的 `runtime/` 下。
